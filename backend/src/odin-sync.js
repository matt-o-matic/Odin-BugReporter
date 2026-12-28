import { randomUUID } from "node:crypto";

// Keeps each report created after this feature shipped in step with an Odin ticket.
// Bug Reporter pushes local changes, then adopts fields that only Odin changed.
// `synced` holds the last state both systems agreed on, which tells the two apart;
// `synced.remote` holds the Odin values last seen, which may differ when Odin's
// workflow could not reach a status Bug Reporter chose.
const FIELDS = ["status", "priority", "assigneeId", "title"];
const SHARED = ["status", "priority", "assigneeId"];
const POLL_INTERVAL = 60000;
const flat = (text) => String(text ?? "").replace(/\s+/g, " ").trim();
// The types Odin's ticket file route accepts (integrations/odin/backend/bug-reporter.tickets.js).
// Other files, such as workbooks and presentations, stay in Bug Reporter.
const ODIN_FILE_TYPES = new Set(["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/tiff", "image/avif", "image/heic"]);

export function createOdinSync({ store, adapter, attachments, origin, clock = Date.now, enabled = false, titleFor }) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS odin_tickets (
    report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,
    state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1, synced TEXT, actor TEXT,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, error TEXT
  );
  CREATE INDEX IF NOT EXISTS odin_tickets_due ON odin_tickets(state,next_attempt);
  CREATE TABLE IF NOT EXISTS odin_comments (report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, comment_id TEXT UNIQUE, odin_id TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS odin_files (attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE);`);
  const tickets = adapter.tickets;
  let running, stopped = false, lastPoll = 0;

  // Called when a report is created: every new report gets a ticket.
  function enqueue(reportId, actorId = null) {
    db.prepare(`INSERT INTO odin_tickets(report_id,state,actor) VALUES(?,'pending',?)
      ON CONFLICT(report_id) DO UPDATE SET state=CASE WHEN state='failed' THEN 'failed' ELSE 'pending' END,
      generation=generation+1, next_attempt=CASE WHEN state='failed' THEN next_attempt ELSE 0 END, actor=coalesce(excluded.actor,actor)`).run(reportId, actorId);
  }
  // Called after an edit: only reports that already sync are queued, so older reports are never backfilled.
  function touch(reportId, actorId = null) {
    db.prepare(`UPDATE odin_tickets SET state=CASE WHEN state='failed' THEN 'failed' ELSE 'pending' END,
      generation=generation+1, next_attempt=CASE WHEN state='failed' THEN next_attempt ELSE 0 END, actor=coalesce(?,actor) WHERE report_id=?`).run(actorId, reportId);
  }
  function read(reportId) {
    if (!enabled || !tickets) return null;
    const row = db.prepare("SELECT state,error,synced FROM odin_tickets WHERE report_id=?").get(reportId);
    if (!row) return null;
    const report = db.prepare("SELECT project FROM reports WHERE id=?").get(reportId), synced = row.synced ? JSON.parse(row.synced) : null;
    return {
      state: row.state === "synced" ? "synced" : row.state === "failed" ? "failed" : "pending",
      error: row.error,
      notice: synced?.blocked ? `Odin's ticket workflow cannot move this ticket to ${synced.blocked} from its current status, so the Odin ticket keeps its own status.` : null,
      url: synced ? tickets.url?.(report.project) ?? null : null,
    };
  }
  // Odin's ticket workflow has no Reopened status, so a reopened report is New there.
  const local = (row, description) => ({ status: row.status === "Reopened" ? "New" : row.status, priority: row.priority, assigneeId: row.assignee ?? null, title: titleFor(row.id, description) });

  async function sync(link) {
    const row = db.prepare("SELECT * FROM reports WHERE id=?").get(link.report_id);
    if (!row || row.cleanup_status === "deleting") return;
    const data = JSON.parse(row.data), before = local(row, data.description), synced = link.synced ? JSON.parse(link.synced) : null;
    const seen = synced?.remote ?? synced;
    const fields = Object.fromEntries(FIELDS.filter((field) => !synced || before[field] !== synced[field]).map((field) => [field, before[field]]));
    const ticket = await tickets.put(row.project, row.id, {
      title: before.title,
      description: data.description,
      reportUrl: `${origin}/?projectId=${encodeURIComponent(row.project)}&reportId=${encodeURIComponent(row.id)}`,
      reporter: data.reporter,
      ...(link.actor ? { actorId: link.actor } : {}),
      fields,
    });
    const uploader = data.reporter.kind === "internal" ? data.reporter.id : null;
    for (const file of db.prepare("SELECT a.* FROM attachments a LEFT JOIN odin_files f ON f.attachment_id=a.id WHERE a.report_id=? AND a.addition_id IS NULL AND f.attachment_id IS NULL ORDER BY a.position").all(row.id)) {
      if (!ODIN_FILE_TYPES.has(file.media_type)) continue;
      await tickets.file(row.project, row.id, { name: `bug-reporter-${file.position + 1}-${file.name}`, mediaType: file.media_type, bytes: attachments.read(file.id), uploaderId: uploader });
      db.prepare("INSERT OR IGNORE INTO odin_files(attachment_id) VALUES(?)").run(file.id);
    }
    let remote = await tickets.comments(row.project, row.id);
    const linkedOdin = new Set(db.prepare("SELECT odin_id FROM odin_comments WHERE report_id=? AND odin_id IS NOT NULL").all(row.id).map((r) => r.odin_id));
    const unsent = db.prepare("SELECT c.id,c.data FROM comments c LEFT JOIN odin_comments o ON o.comment_id=c.id WHERE c.report_id=? AND o.comment_id IS NULL ORDER BY c.rowid").all(row.id);
    for (const comment of unsent) {
      const value = JSON.parse(comment.data);
      // A lost response leaves the comment in Odin already; link it instead of posting twice.
      const match = value.authorId && remote.find((item) => !linkedOdin.has(item.id) && item.authorId === value.authorId && flat(item.body) === flat(value.body));
      let odinId = match?.id ?? null;
      if (value.authorId && !match) {
        try {
          odinId = (await tickets.comment(row.project, row.id, { authorId: value.authorId, body: value.body })).id;
        } catch (error) {
          // An author who left the Odin project cannot post; keep the comment here and continue.
          if (error.status !== 409) throw error;
        }
      }
      db.prepare("INSERT OR IGNORE INTO odin_comments(report_id,comment_id,odin_id) VALUES(?,?,?)").run(row.id, comment.id, odinId);
      if (odinId) linkedOdin.add(odinId);
    }
    if (unsent.length) remote = await tickets.comments(row.project, row.id);
    store.transaction(() => {
      for (const item of remote) {
        if (linkedOdin.has(item.id) || !item.body) continue;
        const id = randomUUID();
        db.prepare("INSERT INTO comments VALUES(?,?,?)").run(id, row.id, JSON.stringify({ id, authorName: item.authorName || "Odin user", authorId: item.authorId, body: item.body, createdAt: item.createdAt || new Date(clock()).toISOString(), source: "odin" }));
        db.prepare("INSERT INTO odin_comments(report_id,comment_id,odin_id) VALUES(?,?,?)").run(row.id, id, item.id);
      }
      const current = db.prepare("SELECT * FROM reports WHERE id=?").get(row.id);
      const now = local(current, data.description), odin = { status: ticket.status ?? seen?.status ?? now.status, priority: ticket.priority, assigneeId: ticket.assigneeId };
      // Adopt only what Odin changed while this report kept its earlier value.
      const adopt = {};
      for (const field of SHARED)
        if (seen && !(field in fields) && odin[field] !== seen[field] && now[field] === before[field] && odin[field] !== now[field]) adopt[field] = odin[field];
      if (Object.keys(adopt).length && current.cleanup_status !== "deleting") {
        const status = adopt.status ?? current.status;
        db.prepare("UPDATE reports SET status=?,priority=?,assignee=?,closed=?,version=version+1,cleanup_status='pending' WHERE id=?").run(
          status, adopt.priority ?? current.priority, "assigneeId" in adopt ? adopt.assigneeId : current.assignee,
          status === "Closed" ? (current.status === "Closed" ? current.closed : clock()) : null, row.id);
      }
      // A status Odin's workflow could not reach stays agreed at Bug Reporter's value, so it is not re-sent or reverted.
      const status = adopt.status ?? now.status;
      const blocked = ticket.statusBlocked ? before.status : synced?.blocked === status && odin.status !== status ? synced.blocked : null;
      const agreed = { ...odin, ...adopt, ...(blocked ? { status } : {}), title: before.title };
      // A change made here during the request stays pending; the next pass sends it.
      const pending = db.prepare("SELECT generation FROM odin_tickets WHERE report_id=?").get(row.id)?.generation !== link.generation;
      db.prepare("UPDATE odin_tickets SET state=?,synced=?,actor=CASE WHEN ? THEN actor ELSE NULL END,attempts=0,next_attempt=0,error=NULL WHERE report_id=?").run(
        pending ? "pending" : "synced", JSON.stringify({ ...agreed, remote: odin, blocked, version: ticket.version, comments: remote.length }), pending ? 1 : 0, row.id);
    });
  }

  const SYNCED = "SELECT o.report_id AS id,o.synced,r.project,r.status,r.priority,r.assignee,json_extract(r.data,'$.description') AS description FROM odin_tickets o JOIN reports r ON r.id=o.report_id WHERE o.state='synced' AND r.cleanup_status!='deleting'";
  // Finds local edits made without an explicit touch, then asks Odin what changed there.
  async function poll() {
    const links = db.prepare(SYNCED).all();
    for (const link of links) {
      const synced = JSON.parse(link.synced), now = local(link, link.description);
      if (FIELDS.some((field) => now[field] !== synced[field])) touch(link.id);
    }
    for (const row of db.prepare("SELECT DISTINCT c.report_id FROM comments c JOIN odin_tickets o ON o.report_id=c.report_id LEFT JOIN odin_comments l ON l.comment_id=c.id WHERE o.state='synced' AND l.comment_id IS NULL").all()) touch(row.report_id);
    if (clock() - lastPoll < POLL_INTERVAL) return;
    lastPoll = clock();
    const byProject = new Map();
    for (const link of links) byProject.set(link.project, [...(byProject.get(link.project) ?? []), link]);
    for (const [project, projectLinks] of byProject)
      for (let index = 0; index < projectLinks.length; index += 200) {
        const batch = projectLinks.slice(index, index + 200);
        let remote;
        try {
          remote = new Map((await tickets.list(project, batch.map((link) => link.id))).map((ticket) => [ticket.ticketId, ticket]));
        } catch {
          // One unreachable project must not stop polling for the others.
          break;
        }
        for (const link of batch) {
          const synced = JSON.parse(link.synced), ticket = remote.get(link.id);
          if (ticket && (ticket.version !== synced.version || ticket.comments !== synced.comments)) touch(link.id);
        }
      }
  }

  async function work() {
    await poll().catch(() => {});
    for (let count = 0; count < 20 && !stopped; count++) {
      const link = db.prepare("SELECT o.* FROM odin_tickets o JOIN reports r ON r.id=o.report_id WHERE o.state IN ('pending','failed') AND o.next_attempt<=? AND r.cleanup_status!='deleting' ORDER BY o.next_attempt LIMIT 1").get(clock());
      if (!link) break;
      try {
        await sync(link);
      } catch (error) {
        const attempts = link.attempts + 1;
        db.prepare("UPDATE odin_tickets SET state=?,attempts=?,next_attempt=?,error=? WHERE report_id=?").run(
          attempts >= 3 ? "failed" : "pending", attempts, clock() + Math.min(3600000, 30000 * 2 ** (attempts - 1)),
          error.status === 409 ? String(error.message).slice(0, 300) : "Odin could not be updated.", link.report_id);
      }
    }
  }
  return {
    enqueue, touch, read,
    run() {
      if (!enabled || !tickets || stopped) return Promise.resolve();
      if (!running) running = work().finally(() => { running = undefined; });
      return running;
    },
    async stop() { stopped = true; await running; },
  };
}
