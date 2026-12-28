import { randomUUID } from 'node:crypto';

// Odin's update email accepts New, Triaged, In progress, Resolved, and Closed. A reopened report is
// being worked on again, so its email says In progress.
const emailStatus = status => (status === 'Reopened' ? 'In progress' : status);
const NOTICES = new Set(['addition', 'reopening']);
// Team updates to the reporter. Each also goes to the report's subscribers.
const TEAM = new Set(['manual', 'status']);
// A subscriber's copy of a team update is stored as `copy`, so the conversation, message counts,
// and activity read the team update once. Its email goes out as the original type (`sentAs`).
const COPY = 'copy';

export function createReportUpdates({ store, mailer, clock, origin, emailLog, audience }) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS report_updates (
    id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    created INTEGER NOT NULL, data TEXT NOT NULL, payload TEXT NOT NULL,
    delivery TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt INTEGER NOT NULL DEFAULT 0, retry_version INTEGER NOT NULL DEFAULT 0
  )`);
  let running, again = false;
  // Most updates email the reporter. An `addition` or `reopening` tells the assignee, the given
  // `recipient`, that the reporter added information or reopened the bug; `authorName` is the
  // reporter and `fileCount` the files they added. A team update also queues a copy for each
  // subscriber, the `recipient` of that copy, in the caller's transaction.
  function enqueue(row, status, comment, authorName, title, { id = randomUUID(), updateType = 'status', recipient = null, fileCount = 0, copyOf = null } = {}) {
    const created = clock(), notice = NOTICES.has(updateType);
    const data = { id, status, priority: row.priority, updateType: copyOf ? COPY : updateType, reportVersion: row.version, comment, authorName, createdAt: new Date(created).toISOString(),
      ...(recipient ? { recipient } : {}), ...(copyOf ? { copyOf, sentAs: updateType } : {}) };
    // Odin's live interface has no receipt type. A receipt goes out as a manual update with the
    // report's own status and priority, so it needs no Odin change; the inbox still labels it a receipt.
    const payload = { kind: 'report-update', projectId: row.project, notificationId: id,
      reporterId: recipient ? recipient.id : row.reporter_id, reporterKind: recipient ? recipient.kind : row.reporter_kind, reportId: row.id,
      reportUrl: `${origin}/?${new URLSearchParams({ projectId: row.project, reportId: row.id })}`,
      title: String(title).replace(/[\r\n]+/g, ' ').trim().slice(0, 300) || 'Bug report', status: emailStatus(status), priority: row.priority,
      updateType: updateType === 'submitted' ? 'manual' : updateType, comment, ...(notice ? { authorName, fileCount } : {}) };
    db.prepare('INSERT INTO report_updates(id,report_id,created,data,payload) VALUES(?,?,?,?,?)')
      .run(id, row.id, created, JSON.stringify(data), store.seal(payload));
    emailLog?.recordReportUpdate({ id, row, payload, created, recipient });
    if (!copyOf && TEAM.has(updateType) && audience)
      for (const person of audience.subscribers(row.id))
        enqueue(row, status, comment, authorName, title, { updateType, recipient: person, copyOf: id });
  }
  // A report's updates from the team. Notices to the assignee are not part of the conversation;
  // they appear in the email log. Internal members also see where each subscriber's copy stands.
  function read(id, internal) {
    const rows = db.prepare('SELECT * FROM report_updates WHERE report_id=? ORDER BY created,rowid').all(id)
      .map(row => ({ ...JSON.parse(row.data), ...(internal ? { delivery: row.delivery } : {}) }));
    const copies = rows.filter(update => update.updateType === COPY);
    return rows.filter(update => !NOTICES.has(update.updateType) && update.updateType !== COPY).map(update => {
      const own = copies.filter(copy => copy.copyOf === update.id);
      return internal && own.length
        ? { ...update, copies: own.map(copy => ({ id: copy.id, recipient: { kind: copy.recipient.kind, id: copy.recipient.id, name: copy.recipient.name ?? null }, delivery: copy.delivery })) }
        : update;
    });
  }
  async function drain() {
    for (const row of db.prepare("SELECT * FROM report_updates WHERE delivery='queued' AND next_attempt<=? ORDER BY created LIMIT 50").all(clock())) {
      try {
        if (!mailer) throw new Error('Mail unavailable');
        // Updates queued before the status was mapped are mapped as they are sent.
        const sealed = store.unseal(row.payload), payload = { ...sealed, status: emailStatus(sealed.status), retryVersion: row.retry_version };
        let result = mailer.status ? await mailer.status(payload) : null;
        if (!result || result.status === 'failed' && row.retry_version > result.retryVersion) result = await mailer.send({ ...payload, retryVersion: result ? result.retryVersion + 1 : 0 });
        const status = result?.status || (!mailer.status ? 'sent' : null);
        if (!['queued', 'sent', 'failed'].includes(status)) throw new Error('Invalid mail response');
        store.transaction(() => {
          db.prepare('UPDATE report_updates SET delivery=?,attempts=0,next_attempt=?,retry_version=? WHERE id=?').run(status, clock() + 30000, result?.retryVersion ?? 0, row.id);
          emailLog?.setDelivery(row.id, status);
        });
      } catch {
        const attempts = row.attempts + 1;
        const delivery = attempts >= 8 ? 'failed' : 'queued';
        store.transaction(() => {
          db.prepare('UPDATE report_updates SET delivery=?,attempts=?,next_attempt=? WHERE id=?')
            .run(delivery, attempts, clock() + Math.min(3600000, 30000 * 2 ** (attempts - 1)), row.id);
          emailLog?.setDelivery(row.id, delivery);
        });
      }
    }
  }
  // A request during a pass gets another pass, so an update queued mid-drain is not left for the timer.
  function run() {
    if (running) { again = true; return running; }
    return running = (async () => { do { again = false; await drain(); } while (again); })().finally(() => { running = null; });
  }
  function retry(reportId, id) {
    return store.transaction(() => {
      const changes = db.prepare("UPDATE report_updates SET delivery='queued',attempts=0,next_attempt=0,retry_version=retry_version+1 WHERE report_id=? AND id=? AND delivery='failed'").run(reportId, id).changes;
      if (changes) emailLog?.setDelivery(id, 'queued');
      return changes;
    });
  }
  return { enqueue, read, run, retry };
}
