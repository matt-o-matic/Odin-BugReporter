import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";

export function openStore(directory, encryptionKey) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  mkdirSync(join(directory, "images"), { recursive: true, mode: 0o700 });
  const keyFile = join(directory, "encryption.key");
  if (!encryptionKey) {
    if (!existsSync(keyFile))
      writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: "wx" });
    encryptionKey = readFileSync(keyFile);
  }
  const key = Buffer.isBuffer(encryptionKey)
    ? encryptionKey
    : Buffer.from(encryptionKey, "base64");
  if (key.length !== 32)
    throw new Error("Storage encryption key must contain 32 bytes.");
  const db = new DatabaseSync(join(directory, "reporter.sqlite"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, identity TEXT NOT NULL, csrf TEXT NOT NULL, last_activity INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS oauth (state TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS handoffs (hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS widget_tokens (hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL REFERENCES sessions(hash), project TEXT NOT NULL, site TEXT NOT NULL, origin TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, project TEXT NOT NULL, reporter_id TEXT NOT NULL, reporter_kind TEXT NOT NULL, client_id TEXT NOT NULL, created INTEGER NOT NULL, closed INTEGER, version INTEGER NOT NULL, status TEXT NOT NULL, priority TEXT NOT NULL, assignee TEXT, cleanup_status TEXT NOT NULL DEFAULT 'pending', data TEXT NOT NULL, UNIQUE(project,reporter_id,reporter_kind,client_id));
    CREATE INDEX IF NOT EXISTS reports_project ON reports(project,created);
    CREATE TABLE IF NOT EXISTS comments (id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS report_reopenings (id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS report_reopenings_report ON report_reopenings(report_id,created);
    CREATE TABLE IF NOT EXISTS report_additions (id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS report_additions_report ON report_additions(report_id,created);
    CREATE TABLE IF NOT EXISTS collaborator_keys (id TEXT PRIMARY KEY, project TEXT NOT NULL, collaborator TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, used INTEGER, revoked INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error TEXT, payload TEXT, created INTEGER NOT NULL);
  `);
  if (
    !db
      .prepare("PRAGMA table_info(sessions)")
      .all()
      .some((column) => column.name === "key_id")
  ) {
    db.exec(
      "ALTER TABLE sessions ADD COLUMN key_id TEXT REFERENCES collaborator_keys(id)",
    );
  }
  db.exec("CREATE INDEX IF NOT EXISTS sessions_key ON sessions(key_id)");
  if (
    !db
      .prepare("PRAGMA table_info(collaborator_keys)")
      .all()
      .some((column) => column.name === "delivery_retry")
  )
    db.exec(
      "ALTER TABLE collaborator_keys ADD COLUMN delivery_retry INTEGER NOT NULL DEFAULT 0",
    );
  db.exec(
    "CREATE INDEX IF NOT EXISTS keys_collaborator ON collaborator_keys(project,collaborator,created)",
  );
  return {
    db,
    directory,
    seal(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([
        cipher.update(JSON.stringify(value)),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
    },
    unseal(value) {
      const bytes = Buffer.from(value, "base64");
      const cipher = createDecipheriv(
        "aes-256-gcm",
        key,
        bytes.subarray(0, 12),
      );
      cipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(
        Buffer.concat([
          cipher.update(bytes.subarray(28)),
          cipher.final(),
        ]).toString(),
      );
    },
    transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      db.close();
    },
  };
}
