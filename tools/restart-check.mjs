import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const { request } = createRequire(new URL('../widget/package.json', import.meta.url))('playwright');
const result = JSON.parse(await readFile('output/playwright/odin-native/result.json', 'utf8'));
const api = await request.newContext({ storageState: '.local/odin-integration/tester-browser.json' });
const internal = await request.newContext({ storageState: '.local/odin-integration/internal-browser.json' });
const service = 'http://127.0.0.1:4331';
let checks = 0;
function check(value, label) { assert.ok(value, label); checks++; console.log(`PASS ${label}`); }
try {
  const session = await api.get(service + '/api/session');
  check(session.ok() && (await session.json()).identity.kind === 'collaborator', 'collaborator remembered access survives reporter restart');
  const team = await internal.get(service + '/api/session');
  check(team.ok() && (await team.json()).identity.kind === 'internal', 'Odin delegated identity and encrypted grant survive reporter restart');
  const detail = await api.get(`${service}/api/projects/project-a/reports/${result.id}`);
  check(detail.ok(), 'submitted native report survives restart');
  const report = (await detail.json()).report;
  check(report.logs.some(entry => JSON.stringify(entry).includes('api_key=synthetic-visible-value')), 'persisted diagnostic value survives restart');
  check(report.annotations.some(mark => mark.type === 'text'), 'editable annotation data survives restart');
  const image = await api.get(service + report.imageUrl);
  const digest = value => createHash('sha256').update(value).digest('hex');
  check(image.ok() && digest(await image.body()) === digest(await readFile('output/playwright/odin-native/annotated.png')), 'authenticated PNG bytes match before and after restart');
  await writeFile('output/playwright/odin-native/restart.json', JSON.stringify({ checks, reportId: result.id, serviceRestarted: true }, null, 2));
} finally { await api.dispose(); await internal.dispose(); }
