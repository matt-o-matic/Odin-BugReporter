import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const MiB = 1024 * 1024;
// Combined original bytes of one submission must stay strictly below this limit. FaultLine
// accepts the same limit, so a report's files reach it unchanged.
export const ATTACHMENT_LIMIT = 25 * MiB;
export const ATTACHMENT_COUNT = 20;

const isobmff = (brands) => (bytes) =>
  bytes.length >= 12 &&
  bytes.toString("ascii", 4, 8) === "ftyp" &&
  brands.includes(bytes.toString("ascii", 8, 12));
const starts = (...signature) => (bytes) =>
  bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value);
const compound = starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
// An Office Open XML package with the given folder, or a password-protected one, which Office
// stores as an encrypted package inside a compound file. Macro-enabled variants are not accepted.
const office = (folder) => (b) =>
  (starts(0x50, 0x4b, 0x03, 0x04)(b) && b.includes("[Content_Types].xml") && b.includes(folder)) ||
  (compound(b) && b.includes(Buffer.from("EncryptedPackage", "utf16le")));

export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

// Media type comes from the file signature. The extension must agree with it.
const kinds = [
  { type: "application/pdf", extensions: ["pdf"], match: (b) => b.toString("ascii", 0, 5) === "%PDF-" },
  { type: "application/msword", extensions: ["doc"], match: compound },
  { type: DOCX, extensions: ["docx"], match: office("word/") },
  { type: XLSX, extensions: ["xlsx"], match: office("xl/") },
  { type: PPTX, extensions: ["pptx"], match: office("ppt/") },
  { type: "image/png", extensions: ["png"], match: starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), preview: true },
  { type: "image/jpeg", extensions: ["jpg", "jpeg", "jfif"], match: starts(0xff, 0xd8, 0xff), preview: true },
  { type: "image/gif", extensions: ["gif"], match: (b) => ["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6)), preview: true },
  { type: "image/webp", extensions: ["webp"], match: (b) => b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP", preview: true },
  { type: "image/bmp", extensions: ["bmp"], match: (b) => b.toString("ascii", 0, 2) === "BM", preview: true },
  { type: "image/tiff", extensions: ["tif", "tiff"], match: (b) => starts(0x49, 0x49, 0x2a, 0x00)(b) || starts(0x4d, 0x4d, 0x00, 0x2a)(b) },
  { type: "image/avif", extensions: ["avif"], match: isobmff(["avif", "avis"]), preview: true },
  { type: "image/heic", extensions: ["heic", "heif"], match: isobmff(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]) },
];

export const ACCEPTED_EXTENSIONS = kinds.flatMap((kind) => kind.extensions.map((extension) => "." + extension));

// The image kind of some bytes, by signature alone, or null. Used for images found inside documents.
export const identifyImage = (bytes) => kinds.find((kind) => kind.type.startsWith("image/") && kind.match(bytes)) ?? null;

const invalid = (message) => Object.assign(new Error(message), { status: 400, code: "INVALID_ATTACHMENT" });

export function safeName(value) {
  const name = String(value)
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "")
    .trim()
    .slice(-200);
  return name && !/^\.+$/.test(name) ? name : null;
}

// Validates attachment objects from a request body. Returns decoded files; writes nothing.
export function parseAttachments(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > ATTACHMENT_COUNT)
    throw invalid(`Attach up to ${ATTACHMENT_COUNT} files.`);
  let total = 0;
  const files = value.map((item) => {
    const name = item && typeof item.name === "string" && item.name.length <= 1000 ? safeName(item.name) : null;
    if (!name || typeof item.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.data))
      throw invalid("An attachment is missing its name or contents.");
    const bytes = Buffer.from(item.data, "base64");
    total += bytes.length;
    if (!bytes.length || total >= ATTACHMENT_LIMIT)
      throw invalid(`Attachments must be smaller than ${ATTACHMENT_LIMIT / MiB} MB combined.`);
    const extension = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    // Office packages share a signature, so the extension picks the kind to check.
    const kind = kinds.find((candidate) => candidate.extensions.includes(extension) && candidate.match(bytes));
    if (!kind)
      throw invalid(`${name} is not a supported PDF, Word, Excel (.xlsx), PowerPoint (.pptx), or image file.`);
    return {
      id: randomUUID(),
      name,
      mediaType: kind.type,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      preview: !!kind.preview,
      bytes,
    };
  });
  return files;
}

export function createAttachmentStore({ store }) {
  const { db, directory } = store;
  const folder = join(directory, "attachments");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  db.exec(`CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, position INTEGER NOT NULL, name TEXT NOT NULL, media_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS attachments_report ON attachments(report_id,position);`);
  // Files added when a report is reopened belong to that reopening; original files have none.
  if (!db.prepare("PRAGMA table_info(attachments)").all().some((column) => column.name === "reopening_id"))
    db.exec("ALTER TABLE attachments ADD COLUMN reopening_id TEXT");
  // Files a reporter adds to an open report belong to that addition. They stay in Bug Reporter:
  // export() and Odin ticket synchronization leave them out.
  if (!db.prepare("PRAGMA table_info(attachments)").all().some((column) => column.name === "addition_id"))
    db.exec("ALTER TABLE attachments ADD COLUMN addition_id TEXT");
  const path = (id) => join(folder, id);
  const remove = (id) => {
    try {
      unlinkSync(path(id));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  };
  const json = (row, url) => ({
    id: row.id,
    name: row.name,
    mediaType: row.media_type,
    size: row.size,
    preview: kinds.some((kind) => kind.type === row.media_type && kind.preview),
    url: `${url}/${row.id}`,
    reopeningId: row.reopening_id ?? null,
    additionId: row.addition_id ?? null,
  });
  return {
    path,
    // Files are written before the report transaction commits; discard() removes them on rejection.
    stage(files) {
      for (const file of files) {
        const temp = path(file.id) + ".tmp";
        try {
          writeFileSync(temp, file.bytes, { mode: 0o600, flag: "wx" });
          renameSync(temp, path(file.id));
        } catch (error) {
          // discard() removes only finished files, so a failed write must not leave its partial copy.
          try { unlinkSync(temp); } catch { /* It may never have been created. */ }
          throw error;
        }
      }
    },
    discard(files) {
      for (const file of files) remove(file.id);
    },
    // Call inside the report transaction. Positions continue after the report's existing files.
    insert(reportId, files, reopeningId = null, additionId = null) {
      const start = db.prepare("SELECT coalesce(max(position)+1,0) AS next FROM attachments WHERE report_id=?").get(reportId).next;
      const statement = db.prepare("INSERT INTO attachments(id,report_id,position,name,media_type,size,sha256,reopening_id,addition_id) VALUES(?,?,?,?,?,?,?,?,?)");
      files.forEach((file, index) =>
        statement.run(file.id, reportId, start + index, file.name, file.mediaType, file.size, file.sha256, reopeningId, additionId),
      );
    },
    list(reportId, url) {
      return db
        .prepare("SELECT * FROM attachments WHERE report_id=? ORDER BY position")
        .all(reportId)
        .map((row) => json(row, url));
    },
    get(reportId, id) {
      return db.prepare("SELECT * FROM attachments WHERE report_id=? AND id=?").get(reportId, id);
    },
    read(id) {
      return readFileSync(path(id));
    },
    // Full records, including base64 contents, for forwarding. Without a reopening,
    // only the files submitted with the report are included. Reporter additions never are.
    export(reportId, reopeningId = null) {
      return db
        .prepare("SELECT * FROM attachments WHERE report_id=? AND reopening_id IS ? AND addition_id IS NULL ORDER BY position")
        .all(reportId, reopeningId)
        .map((row) => ({
          id: row.id,
          name: row.name,
          mediaType: row.media_type,
          size: row.size,
          sha256: row.sha256,
          data: readFileSync(path(row.id)).toString("base64"),
        }));
    },
    // Retention: removes files for a report being deleted. Missing files are ignored.
    removeFor(reportId) {
      for (const row of db.prepare("SELECT id FROM attachments WHERE report_id=?").all(reportId)) remove(row.id);
    },
  };
}
