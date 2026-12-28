import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFaultlineResolution } from './faultline-resolution.js';
import { buildReopenedReport } from './reopened-incident.js';
import { evidenceImages } from './content-reports.js';

export function registerFaultline({
  app,
  authenticate,
  projectAccess,
  reportAccess,
  store,
  attachments,
  documents,
  adapter,
  origin,
  faultlineOrigin = "https://faultline.example.test",
  fetchImpl = fetch,
  clock = Date.now, reportUpdates, metadataQueue, metadataConfig, metadataFetch, odinSync,
}) {
  const server = new URL(faultlineOrigin);
  if (
    server.username ||
    server.password ||
    (server.protocol !== "https:" &&
      !(
        process.env.NODE_ENV !== "production" &&
        server.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(server.hostname)
      ))
  )
    throw new Error("FaultLine requires an HTTPS server origin.");
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS faultline_connections (project TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS faultline_reports (report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE, incident_id TEXT NOT NULL, url TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS faultline_promotions (
      report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,
      source TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS faultline_incidents (
      faultline_id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, created INTEGER NOT NULL, data TEXT NOT NULL
    );`);
  // A reopened report sent again as a new incident links to that incident under a FaultLine report ID
  // of its own; faultline_incidents keeps each incident it replaced. Null means the report's own ID.
  if (!db.prepare('PRAGMA table_info(faultline_reports)').all().some((column) => column.name === 'faultline_id'))
    db.exec('ALTER TABLE faultline_reports ADD COLUMN faultline_id TEXT');
  const failure = (status, message) =>
    Object.assign(new Error(message), { status, code: "FAULTLINE_ERROR" });
  function connection(project) {
    const row = db
      .prepare("SELECT data FROM faultline_connections WHERE project=?")
      .get(project);
    return row ? store.unseal(row.data) : null;
  }
  async function call(config, suffix = "", body, signal) {
    const url = new URL(
      `/api/ingestion/odin/${encodeURIComponent(config.organizationId)}/${encodeURIComponent(config.sourceId)}${suffix}`,
      faultlineOrigin,
    );
    let response;
    try {
      response = await fetchImpl(url, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: `Bearer ${config.token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      });
    } catch {
      throw failure(
        502,
        "FaultLine could not be reached. You can retry safely.",
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw failure(
        502,
        response.status === 401
          ? "FaultLine rejected the connection key. Update the project connection."
          : response.status === 403
            ? "FaultLine rejected the project mapping. Check the Odin source settings."
            : "FaultLine did not accept the report. Check the source settings and retry.",
      );
    }
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > 131072) throw failure(502, 'FaultLine returned an oversized response.');
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally { await reader.cancel().catch(() => {}); }
  }
  const reference = (projectId) => {
    const value = adapter.projectReference?.(projectId);
    if (!value) throw failure(409, "This project has no Odin mapping.");
    return value;
  };
  function verifySource(source, projectId) {
    const mapped = reference(projectId);
    if (
      source.odinProjectId !== mapped.odinProjectId ||
      source.odinTenantId !== mapped.odinTenantId ||
      source.reporterOrigin !== origin
    )
      throw failure(
        409,
        "The FaultLine source must match this Odin project and reporting website.",
      );
  }
  const resolution = createFaultlineResolution({ store, connection, call, verifySource, reportUpdates, metadataQueue, config: metadataConfig, fetchImpl: metadataFetch, clock, faultlineId: reportId => faultlineId(reportId) });
  const link = reportId => {
    const value = db.prepare('SELECT incident_id AS incidentId,url FROM faultline_reports WHERE report_id=?').get(reportId);
    if (!value) return null;
    const earlier = db.prepare('SELECT created,data FROM faultline_incidents WHERE report_id=? ORDER BY created,rowid').all(reportId)
      .map(item => ({ ...JSON.parse(item.data).previous, replacedAt: new Date(item.created).toISOString() }));
    return { ...value, ...(earlier.length ? { earlierIncidents: earlier } : {}), choices: choices(reportId), ...resolution.read(reportId) };
  };
  const faultlineId = reportId => db.prepare('SELECT faultline_id FROM faultline_reports WHERE report_id=?').get(reportId)?.faultline_id || reportId;
  // A reopening carried by a new incident, instead of going to the earlier one, names the new
  // incident's FaultLine report ID.
  if (!db.prepare('PRAGMA table_info(faultline_reopenings)').all().some((column) => column.name === 'new_incident'))
    db.exec('ALTER TABLE faultline_reopenings ADD COLUMN new_incident TEXT');
  // When a member's choice or the report's first send took the reopening to FaultLine. Earlier
  // releases sent reopenings to the incident automatically and leave this null.
  if (!db.prepare('PRAGMA table_info(faultline_reopenings)').all().some((column) => column.name === 'chosen')) {
    db.exec('ALTER TABLE faultline_reopenings ADD COLUMN chosen INTEGER');
    // Reopenings a new incident already carries were chosen.
    db.exec('UPDATE faultline_reopenings SET chosen=delivered WHERE new_incident IS NOT NULL');
  }
  // Reopening a linked report sends nothing to FaultLine. While the report is open, an internal member
  // chooses to reopen its incident with the waiting reopenings or to send it as a new incident; the
  // latest reopening then counts as chosen. A reopening an earlier release sent automatically was never
  // chosen, so its report can still go to a new incident.
  function choices(reportId) {
    const report = db.prepare('SELECT status FROM reports WHERE id=?').get(reportId);
    if (!report || ['Resolved', 'Closed'].includes(report.status) || !db.prepare('SELECT 1 FROM faultline_reports WHERE report_id=?').get(reportId))
      return { reopenIncident: false, newIncident: false };
    const waiting = db.prepare(`SELECT 1 FROM report_reopenings e
      WHERE e.report_id=? AND NOT EXISTS (SELECT 1 FROM faultline_reopenings o WHERE o.reopening_id=e.id)`).get(reportId);
    const latest = db.prepare(`SELECT o.chosen FROM report_reopenings e LEFT JOIN faultline_reopenings o ON o.reopening_id=e.id
      WHERE e.report_id=? ORDER BY e.created DESC,e.rowid DESC LIMIT 1`).get(reportId);
    return { reopenIncident: !!waiting, newIncident: !!latest && latest.chosen === null };
  }
  const NO_CHOICE = 'This report has no reopening waiting for a FaultLine choice.';
  const result = row => ({ ...link(row.id), report: { status: row.status, assigneeId: row.assignee, version: row.version, closedAt: row.closed === null ? null : new Date(row.closed).toISOString() } });
  app.get("/api/projects/:projectId/faultline", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    const config = connection(project.id);
    res.json({
      connected: !!config,
      autoPromote: config?.autoPromote === true,
      repositorySlug: config?.repositorySlug,
      ...reference(project.id),
      reporterOrigin: origin,
    });
  });
  app.put(
    "/api/projects/:projectId/faultline",
    authenticate,
    async (req, res) => {
      const project = projectAccess(req, true),
        config = req.body;
      if (
        !config ||
        typeof config.token !== "string" ||
        !/^[\w-]{40,256}$/.test(config.token) ||
        !/^org_[\w.-]{1,116}$/.test(config.organizationId) ||
        !/^odin_[\w-]{1,80}$/.test(config.sourceId)
      )
        throw failure(
          400,
          "Paste the connection details from FaultLine’s Odin ingestion settings.",
        );
      if (config.origin !== new URL(faultlineOrigin).origin)
        throw failure(
          400,
          "This connection belongs to a different FaultLine server.",
        );
      const saved = {
        organizationId: config.organizationId,
        sourceId: config.sourceId,
        token: config.token,
      };
      const source = await call(saved);
      verifySource(source, project.id);
      saved.repositorySlug = source.repositorySlug;
      saved.autoPromote = connection(project.id)?.autoPromote === true;
      projectAccess(req, true);
      db.prepare(
        "INSERT INTO faultline_connections(project,data) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET data=excluded.data",
      ).run(project.id, store.seal(saved));
      res.json({ connected: true, repositorySlug: source.repositorySlug, autoPromote: saved.autoPromote });
    },
  );
  app.patch('/api/projects/:projectId/faultline', authenticate, (req, res) => {
    const project = projectAccess(req, true), config = connection(project.id);
    if (!req.body || typeof req.body.autoPromote !== 'boolean' || Object.keys(req.body).some(key => key !== 'autoPromote'))
      throw failure(400, 'Choose whether to send new reports automatically.');
    if (!config) throw failure(409, 'Connect this project to FaultLine first.');
    config.autoPromote = req.body.autoPromote;
    db.prepare('UPDATE faultline_connections SET data=? WHERE project=?').run(store.seal(config), project.id);
    res.json({ connected: true, repositorySlug: config.repositorySlug, autoPromote: config.autoPromote });
  });

  const reportUrl = row => `${origin}/?projectId=${encodeURIComponent(row.project)}&reportId=${encodeURIComponent(row.id)}`;
  const inFlight = new Map(), controllers = new Set();
  let stopped = false, running;
  async function send(row, { assigneeId, guard, signal, automatic = false } = {}) {
      if (row.cleanup_status === 'deleting') throw failure(409, 'Deletion has started for this report.');
      const config = connection(row.project);
      if (!config) throw failure(409, 'Connect this project to FaultLine first.');
      const data = JSON.parse(row.data);
      const generated = db.prepare("SELECT result FROM metadata_jobs WHERE report_id=? AND status='ready'").get(row.id);
      // Dashboard-created reports have no capture file. Omit the screenshot flags so
      // FaultLine's Developer only sees image fields that hold images.
      const { screenshot: _screenshot, original: _original, ...details } = data;
      const images = data.screenshot === false ? {} : evidenceImages(data, JSON.parse(
        readFileSync(join(store.directory, "images", row.id + ".json"), "utf8"),
      ));
      const files = attachments.export(row.id).map(({ id: _id, name, ...file }) => ({ filename: name, ...file }));
      const source = await call(config, "", undefined, signal);
      guard?.();
      signal.throwIfAborted();
      verifySource(source, row.project);
      const incident = await call(config, "/reports", {
        ...reference(row.project),
        reportId: row.id,
        description: data.description,
        reportUrl: reportUrl(row),
        capturedAt: data.capturedAt,
        priority: row.priority,
        evidence: { ...details, ...images, ...(files.length ? { attachments: files } : {}), ...(generated ? { metadata: JSON.parse(generated.result) } : {}) },
      }, signal);
      signal.throwIfAborted();
      if (
        typeof incident.incidentId !== "string" ||
        !/^inc_[\w-]{1,156}$/.test(incident.incidentId)
      )
        throw failure(
          502,
          "FaultLine returned an invalid incident response. Retry to recover the link.",
        );
      const url = new URL(
        `/incidents/${encodeURIComponent(incident.incidentId)}`,
        faultlineOrigin,
      ).href;
      store.transaction(() => {
        guard?.();
        const current = db.prepare("SELECT * FROM reports WHERE id=?").get(row.id);
        if (!current) throw failure(404, "Report not found.");
        if (current.cleanup_status === 'deleting') throw failure(409, 'Deletion has started for this report.');
        if (link(row.id)) return;
        const active = connection(row.project);
        if (!active || active.organizationId !== config.organizationId || active.sourceId !== config.sourceId)
          throw failure(409, 'The FaultLine connection changed while sending. Review the destination before sending again.');
        const inserted = db.prepare('INSERT INTO faultline_reports(report_id,incident_id,url) VALUES(?,?,?) ON CONFLICT(report_id) DO NOTHING').run(row.id, incident.incidentId, url);
        if (inserted.changes) {
          // Preserve edits made while FaultLine was receiving the report.
          const mayStart = !automatic || ['New', 'Triaged'].includes(current.status);
          const status = mayStart && current.status === row.status && current.closed === row.closed ? 'In progress' : current.status;
          const assignee = assigneeId !== undefined && current.assignee === row.assignee ? assigneeId : current.assignee;
          db.prepare("UPDATE reports SET status=?,assignee=?,closed=?,version=version+1,cleanup_status='pending' WHERE id=?")
            .run(status, assignee, status === 'In progress' ? null : current.closed, row.id);
          db.prepare('DELETE FROM faultline_promotions WHERE report_id=?').run(row.id);
          resolution.enqueue(row.id, config);
          queueReopenings(row.id);
          odinSync?.touch(row.id, assigneeId);
        }
      });
  }
  // Reopenings made before the report reached FaultLine follow it, oldest first.
  function queueReopenings(reportId) {
    if (!link(reportId)) return false;
    return db.prepare('INSERT OR IGNORE INTO faultline_reopenings(reopening_id,report_id,chosen) SELECT id,report_id,? FROM report_reopenings WHERE report_id=?')
      .run(clock(), reportId).changes > 0;
  }
  function reopeningStatus(reopeningId) {
    const row = db.prepare('SELECT * FROM faultline_reopenings WHERE reopening_id=?').get(reopeningId);
    if (!row) return null;
    if (row.new_incident) return { status: 'new-incident' };
    return row.delivered ? { status: 'added', addedAt: new Date(row.delivered).toISOString() }
      : { status: row.last_error ? 'retrying' : 'pending', error: row.last_error };
  }
  // Adds each reopening's reason and files to the linked incident's evidence.
  async function deliverReopenings() {
    const blocked = new Set();
    const due = db.prepare(`SELECT o.reopening_id,o.attempts,r.id AS report_id,r.project,e.created,e.data FROM faultline_reopenings o
      JOIN report_reopenings e ON e.id=o.reopening_id JOIN reports r ON r.id=o.report_id
      WHERE o.delivered IS NULL AND r.cleanup_status!='deleting' ORDER BY e.created,e.rowid LIMIT 50`).all();
    for (const item of due) {
      if (stopped) break;
      // Earlier reopenings of a report go first, so a waiting one holds back later ones.
      if (blocked.has(item.report_id)) continue;
      blocked.add(item.report_id);
      if (db.prepare('SELECT next_attempt FROM faultline_reopenings WHERE reopening_id=?').get(item.reopening_id).next_attempt > clock()) continue;
      const controller = new AbortController();
      controllers.add(controller);
      try {
        const config = connection(item.project);
        if (!config) throw failure(409, 'Connect this project to FaultLine first.');
        const data = JSON.parse(item.data);
        const files = attachments.export(item.report_id, item.reopening_id).map(({ id: _id, name, ...file }) => ({ filename: name, ...file }));
        verifySource(await call(config, '', undefined, controller.signal), item.project);
        await call(config, `/reports/${encodeURIComponent(faultlineId(item.report_id))}/reopenings`, {
          reopeningId: item.reopening_id,
          reason: data.reason,
          reopenedAt: new Date(item.created).toISOString(),
          ...(data.author?.name ? { reopenedBy: String(data.author.name).slice(0, 240) } : {}),
          evidence: files.length ? { attachments: files } : {},
        }, controller.signal);
        if (stopped) break;
        store.transaction(() => {
          const delivered = db.prepare('UPDATE faultline_reopenings SET delivered=?,last_error=NULL WHERE reopening_id=? AND delivered IS NULL').run(clock(), item.reopening_id);
          const later = db.prepare('SELECT 1 FROM faultline_reopenings WHERE report_id=? AND delivered IS NULL').get(item.report_id);
          if (delivered.changes && !later) resolution.rearm(item.report_id, config);
        });
        blocked.delete(item.report_id);
      } catch (error) {
        if (!stopped) db.prepare('UPDATE faultline_reopenings SET attempts=attempts+1,next_attempt=?,last_error=? WHERE reopening_id=?')
          .run(clock() + Math.min(3600000, 60000 * 2 ** Math.min(item.attempts, 6)),
            error.code === 'FAULTLINE_ERROR' ? error.message : 'Adding the reopening to FaultLine failed. It will retry.', item.reopening_id);
      } finally { controllers.delete(controller); }
    }
  }
  function promote(row, options = {}) {
    if (link(row.id)) return Promise.resolve();
    if (inFlight.has(row.id)) return inFlight.get(row.id);
    if (stopped) return Promise.reject(failure(503, 'FaultLine sending is stopping. Retry shortly.'));
    const controller = new AbortController();
    controllers.add(controller);
    const promise = send(row, { ...options, signal: controller.signal }).finally(() => {
      inFlight.delete(row.id);
      controllers.delete(controller);
    });
    inFlight.set(row.id, promise);
    return promise;
  }
  app.post('/api/projects/:projectId/reports/:id/faultline', authenticate, async (req, res) => {
    const row = reportAccess(req, true);
    await promote(row, { assigneeId: req.auth.identity.id, guard: () => reportAccess(req, true) });
    // Earlier reopenings were queued with the link; add them without waiting for the next pass.
    if (db.prepare('SELECT 1 FROM faultline_reopenings WHERE report_id=? AND delivered IS NULL').get(row.id)) run().catch(() => {});
    res.json(result(reportAccess(req, true)));
  });

  // A reopened report goes to FaultLine again as a new incident, because the incident FaultLine
  // resolved has finished its work. It carries everything the report holds now. Its FaultLine report
  // ID gains a number, so FaultLine opens a separate incident; a retry before the result is recorded
  // reuses the number and gets the same incident back.
  const resending = new Set();
  async function resend(row, requester, guard) {
    const config = connection(row.project), previous = link(row.id);
    if (!config) throw failure(409, 'Connect this project to FaultLine first.');
    if (stopped) throw failure(503, 'FaultLine sending is stopping. Retry shortly.');
    if (resending.has(row.id)) throw failure(409, 'This report is already being sent as a new incident.');
    const reportId = `${row.id}-${db.prepare('SELECT count(*) AS n FROM faultline_incidents WHERE report_id=?').get(row.id).n + 2}`;
    const controller = new AbortController();
    resending.add(row.id);
    controllers.add(controller);
    try {
      const { description, evidence, sent, omitted } = await buildReopenedReport({ db, directory: store.directory, attachments, documents, reportUpdates }, row, { previous, now: clock() });
      verifySource(await call(config, '', undefined, controller.signal), row.project);
      guard();
      const incident = await call(config, '/reports', {
        ...reference(row.project), reportId, description, reportUrl: reportUrl(row), capturedAt: JSON.parse(row.data).capturedAt, priority: row.priority, evidence,
      }, controller.signal);
      controller.signal.throwIfAborted();
      if (typeof incident.incidentId !== 'string' || !/^inc_[\w-]{1,156}$/.test(incident.incidentId) || incident.incidentId === previous.incidentId)
        throw failure(502, 'FaultLine returned an invalid incident response. Retry to recover the link.');
      const url = new URL(`/incidents/${encodeURIComponent(incident.incidentId)}`, faultlineOrigin).href;
      store.transaction(() => {
        guard();
        const current = db.prepare('SELECT * FROM reports WHERE id=?').get(row.id);
        if (!current) throw failure(404, 'Report not found.');
        if (current.cleanup_status === 'deleting') throw failure(409, 'Deletion has started for this report.');
        const active = connection(row.project);
        if (!active || active.organizationId !== config.organizationId || active.sourceId !== config.sourceId)
          throw failure(409, 'The FaultLine connection changed while sending. Review the destination before sending again.');
        const inserted = db.prepare('INSERT INTO faultline_incidents(faultline_id,report_id,created,data) VALUES(?,?,?,?) ON CONFLICT(faultline_id) DO NOTHING')
          .run(reportId, row.id, clock(), JSON.stringify({ previous: { incidentId: previous.incidentId, url: previous.url }, incidentId: incident.incidentId, url,
            requestedBy: { id: requester.id, name: requester.name }, files: { sent, omitted } }));
        if (!inserted.changes) return;
        db.prepare('UPDATE faultline_reports SET incident_id=?,url=?,faultline_id=? WHERE report_id=?').run(incident.incidentId, url, reportId, row.id);
        // The new incident carries the waiting reopenings, so they never go to the earlier one.
        db.prepare('INSERT OR IGNORE INTO faultline_reopenings(reopening_id,report_id,delivered,new_incident) SELECT id,report_id,?,? FROM report_reopenings WHERE report_id=?')
          .run(clock(), reportId, row.id);
        // Every reopening so far is chosen now, including any an earlier release sent to the earlier incident.
        db.prepare('UPDATE faultline_reopenings SET chosen=? WHERE report_id=? AND chosen IS NULL').run(clock(), row.id);
        // Like a first send, the report is assigned to the sender and In progress, unless it was edited meanwhile.
        if (current.version === row.version)
          db.prepare("UPDATE reports SET status='In progress',assignee=?,closed=NULL,version=version+1,cleanup_status='pending' WHERE id=?").run(requester.id, row.id);
        // Merge tracking moves to the new incident.
        resolution.rearm(row.id, config);
        odinSync?.touch(row.id, requester.id);
      });
    } finally {
      resending.delete(row.id);
      controllers.delete(controller);
    }
  }
  // The other choice: the waiting reopenings go to the earlier incident, which reopens in FaultLine.
  app.post('/api/projects/:projectId/reports/:id/faultline/reopenings', authenticate, (req, res) => {
    const identity = req.auth.identity;
    store.transaction(() => {
      const row = reportAccess(req, true);
      if (row.cleanup_status === 'deleting') throw failure(409, 'Deletion has started for this report.');
      if (!choices(row.id).reopenIncident) throw failure(409, NO_CHOICE);
      if (resending.has(row.id)) throw failure(409, 'This report is being sent as a new incident.');
      queueReopenings(row.id);
      // Like a first send, the report is assigned to the member and In progress.
      db.prepare("UPDATE reports SET status='In progress',assignee=?,closed=NULL,version=version+1,cleanup_status='pending' WHERE id=?").run(identity.id, row.id);
      odinSync?.touch(row.id, identity.id);
    });
    run().catch(() => {});
    res.json(result(reportAccess(req, true)));
  });
  app.post('/api/projects/:projectId/reports/:id/faultline/incidents', authenticate, async (req, res) => {
    const row = reportAccess(req, true);
    if (row.cleanup_status === 'deleting') throw failure(409, 'Deletion has started for this report.');
    if (!choices(row.id).newIncident) throw failure(409, NO_CHOICE);
    // A reopening still on its way to the earlier incident would otherwise reach the new one.
    if (db.prepare('SELECT 1 FROM faultline_reopenings WHERE report_id=? AND delivered IS NULL').get(row.id)) {
      run().catch(() => {});
      throw failure(409, 'The latest reopening is still being added to FaultLine. Try again in a minute.');
    }
    await resend(row, req.auth.identity, () => reportAccess(req, true));
    res.json(result(reportAccess(req, true)));
  });

  function enqueue(id) {
    const row = db.prepare('SELECT project FROM reports WHERE id=?').get(id);
    const config = row && connection(row.project);
    if (config?.autoPromote !== true) return;
    db.prepare('INSERT OR IGNORE INTO faultline_promotions(report_id,source) VALUES(?,?)')
      .run(id, JSON.stringify({ organizationId: config.organizationId, sourceId: config.sourceId }));
  }
  function promotionStatus(id) {
    const row = db.prepare('SELECT p.*,r.project FROM faultline_promotions p JOIN reports r ON r.id=p.report_id WHERE p.report_id=?').get(id);
    if (!row) return null;
    const paused = connection(row.project)?.autoPromote !== true;
    return { status: paused ? 'paused' : row.last_error ? 'retrying' : 'pending', attempts: row.attempts,
      nextAttemptAt: new Date(row.next_attempt).toISOString(), error: row.last_error };
  }
  async function work() {
    const projects = db.prepare('SELECT project FROM faultline_connections').all()
      .filter(row => connection(row.project)?.autoPromote === true).map(row => row.project);
    if (!projects.length) { if (!stopped) await deliverReopenings(); if (!stopped) await resolution.run(); return; }
    const jobs = db.prepare(`SELECT r.id,p.source,p.attempts FROM faultline_promotions p JOIN reports r ON r.id=p.report_id
      WHERE p.next_attempt<=? AND r.cleanup_status!='deleting' AND r.project IN (${projects.map(() => '?').join(',')})
      ORDER BY p.next_attempt,r.created LIMIT 20`).all(clock(), ...projects);
    for (const job of jobs) {
      if (stopped) break;
      const current = db.prepare('SELECT * FROM reports WHERE id=?').get(job.id);
      if (!current || current.cleanup_status === 'deleting' || connection(current.project)?.autoPromote !== true) continue;
      const row = { ...current, source: job.source, attempts: job.attempts };
      try {
        const guard = () => {
          const config = connection(row.project), source = JSON.parse(row.source);
          const report = db.prepare('SELECT cleanup_status FROM reports WHERE id=?').get(row.id);
          if (!report || report.cleanup_status === 'deleting') throw failure(409, 'Deletion has started for this report.');
          if (!config?.autoPromote) throw failure(409, 'Automatic sending is paused for this project.');
          if (config.organizationId !== source.organizationId || config.sourceId !== source.sourceId)
            throw failure(409, 'The FaultLine destination changed. Restore the connection or send this report manually.');
        };
        guard();
        await promote(row, { guard, automatic: true });
        db.prepare('DELETE FROM faultline_promotions WHERE report_id=?').run(row.id);
      } catch (error) {
        if (!stopped) db.prepare('UPDATE faultline_promotions SET attempts=attempts+1,next_attempt=?,last_error=? WHERE report_id=?')
          .run(clock() + Math.min(3600000, 60000 * 2 ** Math.min(row.attempts, 6)),
            error.code === 'FAULTLINE_ERROR' ? error.message : 'Automatic sending failed. It will retry.', row.id);
      }
    }
    if (!stopped) await deliverReopenings();
    if (!stopped) await resolution.run();
  }
  function run() { if (stopped) return Promise.resolve(); return running ||= work().finally(() => { running = undefined; }); }
  return { read: link, enqueue, promotionStatus, queueReopenings, reopeningStatus, run,
    async stop() {
      stopped = true;
      for (const controller of controllers) controller.abort();
      await resolution.stop();
      await Promise.allSettled([...inFlight.values()]);
      await running;
    },
  };
}
