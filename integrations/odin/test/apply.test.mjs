import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('all repository anchors are checked before the companion changes any file', t => {
  const target = mkdtempSync(join(tmpdir(), 'bugreporter-apply-check-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const files = new Map([
    ['backend/src/modules/platform/platform.routes.js', "import express, { Router } from 'express';\nfunction route() {\n  const router = Router();\n  router.post('/oauth/authorize'"],
    ['frontend/src/router/index.js', "import IntegrationAdminView from '../views/IntegrationAdminView.vue';\nconst routes = ["],
    ['frontend/src/lib/api/client.js', '    async getIntegrationWorkspace('],
    ['backend/src/modules/platform/platform.repository.js', '// Unsupported repository shape; do not modify other files.'],
  ]);
  for (const [path, value] of files) { const file = join(target, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value); }
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../apply.mjs', import.meta.url)), target], { encoding: 'utf8' });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /repository anchors are missing/);
  for (const [path, value] of files) assert.equal(readFileSync(join(target, path), 'utf8'), value);
});
