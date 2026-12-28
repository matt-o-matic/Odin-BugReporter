import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ATTACHMENT_COUNT, ATTACHMENT_LIMIT } from "./attachments.js";
import { evidenceImages } from "./content-reports.js";

// FaultLine takes a description of up to 20,000 characters. The original description keeps at
// least ORIGINAL_ROOM of it; the history fills the rest.
const DESCRIPTION_LIMIT = 20000;
const ORIGINAL_ROOM = 8000;
// Converted documents travel as text in the evidence, kept well under FaultLine's 80 MiB request.
const DOCUMENT_TEXT_LIMIT = 4 * 1024 * 1024;
const SHORTENED = " [Shortened. The full text is in the evidence.]";
const LABELS = { reopening: "Reopening", "reporter-addition": "Reporter addition", "team-update": "Team update", "internal-comment": "Internal comment" };
const iso = (value) => new Date(value).toISOString();

function clip(text, room) {
  if (text.length <= room) return text;
  const kept = text.slice(0, Math.max(0, room - SHORTENED.length));
  return (/[\uD800-\uDBFF]$/u.test(kept) ? kept.slice(0, -1) : kept) + SHORTENED;
}
const heading = (entry) => [LABELS[entry.kind] + (entry.number ? ` ${entry.number}` : ""), entry.at, entry.author && `by ${entry.author}`,
  entry.source === "email" && "by email reply", entry.previousStatus && `was ${entry.previousStatus}`,
  entry.files.length && `${entry.files.length} ${entry.files.length === 1 ? "file" : "files"}`].filter(Boolean).join(", ");
const body = (entry) => [entry.status && `Status: ${entry.status}`, entry.text].filter(Boolean).join("\n") || "(No text.)";

// The incident description: the history after the original report, newest first, then the
// original description. Entries that do not fit are counted; all of them are in the evidence.
export function describe(intro, entries, original) {
  const originalPart = `Original report:\n${original}`;
  const room = DESCRIPTION_LIMIT - intro.length - 4;
  const budget = room - Math.min(originalPart.length, ORIGINAL_ROOM);
  let history = "", shown = 0;
  for (const entry of [...entries].reverse()) {
    const block = `${history ? "\n\n" : ""}### ${heading(entry)}\n${body(entry)}`, left = budget - history.length - 80;
    if (block.length > left) {
      if (left > 400) { history += clip(block, left); shown++; }
      break;
    }
    history += block;
    shown++;
  }
  const rest = entries.length - shown;
  if (!entries.length) history = "Nothing was added after the original report.";
  else if (rest) history += `\n\n[${rest} earlier ${rest === 1 ? "entry is" : "entries are"} in the evidence's history.]`;
  return [intro, history, clip(originalPart, room - history.length)].join("\n\n");
}

// A reopened report as a new FaultLine incident, with everything it holds now. FaultLine takes 20
// files under 25 MiB in all, so files added since the bug was last resolved go first, newest first,
// then the original report's files, then the files in between, newest first.
export async function buildReopenedReport({ db, directory, attachments, documents, reportUpdates }, row, { previous, now }) {
  const data = JSON.parse(row.data);
  const { screenshot: _screenshot, original: _original, ...details } = data;
  const images = data.screenshot === false ? {} : evidenceImages(data, JSON.parse(readFileSync(join(directory, "images", row.id + ".json"), "utf8")));
  const generated = db.prepare("SELECT result FROM metadata_jobs WHERE report_id=? AND status='ready'").get(row.id);

  const entries = [], sources = new Map();
  db.prepare("SELECT id,created,data FROM report_reopenings WHERE report_id=? ORDER BY created,rowid").all(row.id).forEach((item, index) => {
    const value = JSON.parse(item.data);
    sources.set(item.id, { from: `reopening ${index + 1}`, created: item.created });
    entries.push({ id: item.id, kind: "reopening", number: index + 1, created: item.created, author: value.author?.name, previousStatus: value.previousStatus, text: value.reason });
  });
  db.prepare("SELECT id,created,data FROM report_additions WHERE report_id=? ORDER BY created,rowid").all(row.id).forEach((item, index) => {
    const value = JSON.parse(item.data);
    sources.set(item.id, { from: `reporter addition ${index + 1}`, created: item.created });
    entries.push({ id: item.id, kind: "reporter-addition", number: index + 1, created: item.created, author: value.author?.name, source: value.source ?? "inbox", text: value.text });
  });
  for (const update of reportUpdates.read(row.id, true).filter((item) => item.updateType !== "submitted"))
    entries.push({ kind: "team-update", created: Date.parse(update.createdAt), author: update.authorName, status: update.status, text: update.comment || "" });
  for (const { data: value } of db.prepare("SELECT data FROM comments WHERE report_id=? ORDER BY rowid").all(row.id)) {
    const comment = JSON.parse(value);
    entries.push({ kind: "internal-comment", created: Date.parse(comment.createdAt), author: comment.authorName, text: comment.body });
  }
  // A stable sort keeps each kind's own order for entries made in the same millisecond.
  entries.sort((a, b) => a.created - b.created);

  const files = db.prepare("SELECT * FROM attachments WHERE report_id=? ORDER BY position").all(row.id).map((file) => {
    const source = sources.get(file.reopening_id ?? file.addition_id);
    return { ...file, from: source?.from ?? "original report", added: source?.created ?? row.created };
  });
  for (const entry of entries) {
    entry.at = iso(entry.created);
    entry.files = entry.id ? files.filter((file) => (file.reopening_id ?? file.addition_id) === entry.id).map((file) => file.name) : [];
  }

  // The bug was last resolved at its latest move to Resolved or Closed before its newest reopening.
  const reopened = entries.filter((entry) => entry.kind === "reopening").at(-1)?.created ?? now;
  const resolved = db.prepare(`SELECT max(created) AS at FROM report_updates WHERE report_id=? AND created<=?
    AND json_extract(data,'$.updateType')='status' AND json_extract(data,'$.status') IN ('Resolved','Closed')`).get(row.id, reopened).at;
  const since = resolved ?? (entries.some((entry) => entry.kind === "reopening") ? reopened : Infinity);
  const newest = (a, b) => b.added - a.added || a.position - b.position;
  const ordered = [
    ...files.filter((file) => file.from !== "original report" && file.added >= since).sort(newest),
    ...files.filter((file) => file.from === "original report"),
    ...files.filter((file) => file.from !== "original report" && file.added < since).sort(newest),
  ];
  // Identical files go once.
  const sent = new Set();
  let total = 0, count = 0;
  for (const file of ordered) {
    if (sent.has(file.sha256) || count >= ATTACHMENT_COUNT || total + file.size >= ATTACHMENT_LIMIT) continue;
    sent.add(file.sha256);
    file.payload = true;
    total += file.size;
    count++;
  }

  // Documents not converted yet are converted now, for up to 20 seconds in all.
  let timer;
  await Promise.race([Promise.all(files.map((file) => documents.convert(file.id))), new Promise((resolve) => { timer = setTimeout(resolve, 20000); })]);
  clearTimeout(timer);
  const converted = [], seen = new Set();
  let textSize = 0;
  for (const file of ordered) {
    const document = documents.markdown(file.id, file.media_type);
    if (!document || seen.has(file.sha256)) continue;
    seen.add(file.sha256);
    const about = { filename: file.name, from: file.from, sha256: file.sha256 };
    if (document.status === "ready" && textSize + document.markdown.length <= DOCUMENT_TEXT_LIMIT) {
      converted.push({ ...about, markdown: document.markdown });
      textSize += document.markdown.length;
    } else converted.push({ ...about, status: document.status === "ready" ? "too large to include" : document.status, ...(document.error ? { note: document.error.message } : {}) });
  }

  const intro = `This bug was reopened in Bug Reporter after FaultLine resolved incident ${previous.incidentId}, so it comes back as a new incident `
    + `with everything it holds as of ${iso(now)}. Newer entries take priority over older ones and over the original report. `
    + "The evidence holds the full history, details of every file, and the text of converted documents.";
  const payload = ordered.filter((file) => file.payload);
  return {
    description: describe(intro, entries, data.description),
    evidence: {
      ...details,
      ...images,
      ...(payload.length ? { attachments: payload.map((file) => ({ filename: file.name, mediaType: file.media_type, size: file.size, sha256: file.sha256, data: attachments.read(file.id).toString("base64") })) } : {}),
      ...(generated ? { metadata: JSON.parse(generated.result) } : {}),
      reopenedFrom: { incidentId: previous.incidentId, url: previous.url },
      history: entries.map(({ id: _id, created: _created, number: _number, ...entry }) => entry),
      files: files.map((file) => ({ filename: file.name, from: file.from, addedAt: iso(file.added), mediaType: file.media_type, size: file.size, sha256: file.sha256, sent: sent.has(file.sha256) })),
      ...(converted.length ? { documents: converted } : {}),
    },
    sent: files.filter((file) => sent.has(file.sha256)).length,
    omitted: files.filter((file) => !sent.has(file.sha256)).length,
  };
}
