import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../src/store.js";
import { createAttachmentStore, parseAttachments } from "../src/attachments.js";

test("a failed staging write leaves no partial or temporary attachment files", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-attachments-"));
  const store = openStore(directory);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const attachments = createAttachmentStore({ store });
  const files = parseAttachments([
    { name: "one.pdf", data: Buffer.from("%PDF-1.4 one").toString("base64") },
    { name: "two.pdf", data: Buffer.from("%PDF-1.4 two").toString("base64") },
  ]);
  // A directory at the second file's final path makes its rename fail after the write.
  mkdirSync(attachments.path(files[1].id));
  assert.throws(() => attachments.stage(files));
  rmSync(attachments.path(files[1].id), { recursive: true });
  attachments.discard(files);
  assert.deepEqual(readdirSync(join(directory, "attachments")), []);
});
