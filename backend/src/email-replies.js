import { ATTACHMENT_COUNT, parseAttachments } from "./attachments.js";

// Reporters and subscribers can answer the emails Odin sends for Bug Reporter. Odin receives
// each reply, checks that it came from the person the email went to, and holds it until this
// poller collects it. A reply becomes information that person added to the report, the same as
// Add information in the inbox. The outcome is recorded here before Odin is told, so a lost
// acknowledgement repeats the same answer instead of deciding again.
const PAGE = 10,
  PAGES = 10,
  // Odin answers 404 until it offers replies for a project; ask again after this long.
  UNAVAILABLE_DELAY = 15 * 60000,
  KEEP_OUTCOMES = 30 * 86400000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Addition errors that mean the reply can never be added, and the reason Odin is given.
const REJECTED = { ADDITION_LIMIT: "addition_limit", CLEANUP_STARTED: "report_deleted", ADDITION_CONFLICT: "invalid" };
const TEXT_LIMIT = 10000;
// Odin passes on at most 10 MiB of files from one reply (REPLY_FILE_BYTES in Odin's
// bug-reporter.replies.js), so replies keep that limit while the inbox takes more.
const REPLY_FILE_LIMIT = 10 * 1024 * 1024;

// Keeps each file Bug Reporter accepts, within its count and size limits, and counts the rest.
function acceptedFiles(list) {
  const files = [];
  let total = 0,
    skipped = 0;
  for (const item of list) {
    try {
      const [file] = parseAttachments([item]);
      if (files.length >= ATTACHMENT_COUNT || total + file.size >= REPLY_FILE_LIMIT) throw new Error("Over the limit.");
      files.push(file);
      total += file.size;
    } catch {
      skipped++;
    }
  }
  return { files, skipped };
}

function replyText(text, skipped) {
  const body = text.trim();
  if (!skipped) return body.slice(0, TEXT_LIMIT);
  const note = `(${skipped} attached ${skipped === 1 ? "file was" : "files were"} not added. Only PDF, Word, Excel (.xlsx), PowerPoint (.pptx), and image files under 10 MB in total are accepted.)`;
  return [body.slice(0, TEXT_LIMIT - note.length - 2).trim(), note].filter(Boolean).join("\n\n");
}

export function createEmailReplies({ store, adapter, projects, addInformation, audience, clock = Date.now, enabled = false }) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS email_replies (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, report_id TEXT,
    outcome TEXT NOT NULL, reason TEXT, decided INTEGER NOT NULL, settled INTEGER
  );`);
  const replies = adapter.replies;
  const unavailable = new Map();
  let running,
    stopped = false;

  function decide(project, reply) {
    const rejected = (reason, reportId = null) => ({ outcome: "rejected", reason, reportId });
    if (
      typeof reply.reportId !== "string" ||
      !["collaborator", "internal"].includes(reply.reporterKind) ||
      typeof reply.reporterId !== "string" ||
      (reply.text !== undefined && typeof reply.text !== "string") ||
      (reply.attachments !== undefined && !Array.isArray(reply.attachments))
    )
      return rejected("invalid");
    const row = db.prepare("SELECT * FROM reports WHERE id=? AND project=?").get(reply.reportId, project);
    // Stored before the outcome was recorded, for example by a run that stopped part way.
    if (row && db.prepare("SELECT 1 FROM report_additions WHERE id=? AND report_id=?").get(reply.id.toLowerCase(), row.id))
      return { outcome: "added", reportId: row.id };
    if (!row || row.cleanup_status === "deleting") return rejected("report_deleted", row?.id);
    // The email went to the reporter or a subscriber. Someone no longer subscribed cannot add to the report.
    const sender = { id: reply.reporterId, kind: reply.reporterKind },
      subscriber = audience.isReporter(row, sender) ? null : audience.subscriber(row.id, sender);
    if (!audience.isReporter(row, sender) && !subscriber) return rejected("reporter_mismatch", row.id);
    const { files, skipped } = acceptedFiles(reply.attachments ?? []);
    const text = replyText(reply.text ?? "", skipped);
    if (!text && !files.length) return rejected("invalid", row.id);
    const received = Date.parse(reply.receivedAt);
    try {
      addInformation(row, {
        requestId: reply.id.toLowerCase(),
        text,
        files,
        author: subscriber
          ? { id: subscriber.id, kind: subscriber.kind, name: subscriber.name || "Subscriber" }
          : { id: row.reporter_id, kind: row.reporter_kind, name: JSON.parse(row.data).reporter?.name || "Reporter" },
        source: "email",
        created: Number.isFinite(received) && received <= clock() ? received : clock(),
      });
    } catch (error) {
      if (!REJECTED[error.code]) throw error;
      return rejected(REJECTED[error.code], row.id);
    }
    return { outcome: "added", reportId: row.id };
  }

  // Decides a reply once, then tells Odin. Returns false when the reply was left for the next pass.
  async function handle(project, reply) {
    if (typeof reply?.id !== "string" || !UUID.test(reply.id)) return false;
    const id = reply.id.toLowerCase(),
      saved = () => db.prepare("SELECT outcome,reason FROM email_replies WHERE id=?").get(id);
    if (!saved()) {
      const decision = decide(project, reply);
      db.prepare("INSERT OR IGNORE INTO email_replies(id,project,report_id,outcome,reason,decided) VALUES(?,?,?,?,?,?)").run(
        id, project, decision.reportId, decision.outcome, decision.reason ?? null, clock());
    }
    const { outcome, reason } = saved();
    try {
      await replies.settle(project, id, outcome === "added" ? { outcome } : { outcome, reason });
    } catch (error) {
      // 404: Odin no longer holds the reply. 409: Odin already has an outcome for it.
      if (error.status !== 404 && error.status !== 409) return false;
    }
    db.prepare("UPDATE email_replies SET settled=? WHERE id=?").run(clock(), id);
    return true;
  }

  async function work() {
    // Odin drops unsettled replies after 30 days, so an outcome it never heard is kept twice that long.
    db.prepare("DELETE FROM email_replies WHERE settled < ? OR (settled IS NULL AND decided < ?)").run(clock() - KEEP_OUTCOMES, clock() - 2 * KEEP_OUTCOMES);
    for (const project of projects.list()) {
      if (stopped) break;
      if ((unavailable.get(project.id) ?? 0) > clock()) continue;
      try {
        for (let page = 0; page < PAGES && !stopped; page++) {
          const list = await replies.list(project.id, PAGE);
          let settled = 0;
          for (const reply of list) {
            try {
              if (await handle(project.id, reply)) settled++;
            } catch {
              // An unexpected failure leaves this reply for the next pass without holding up the rest.
            }
          }
          // Settled replies leave Odin's list, so only a full page that settled completely can have more behind it.
          if (list.length < PAGE || settled < list.length) break;
        }
      } catch (error) {
        if (error.status === 404) unavailable.set(project.id, clock() + UNAVAILABLE_DELAY);
        // Any other failure skips this project until the next pass.
      }
    }
  }

  return {
    run() {
      if (!enabled || !replies || stopped) return Promise.resolve();
      if (!running) running = work().finally(() => { running = undefined; });
      return running;
    },
    async stop() {
      stopped = true;
      await running;
    },
  };
}
