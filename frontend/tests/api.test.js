import test from 'node:test';
import assert from 'node:assert/strict';
import { connectParameters, emailQuery, reportQuery, request } from '../src/api.js';
test('handoff rejects incomplete, malformed and non-origin destinations', () => {
  const params = new URLSearchParams({ projectId: 'p', siteId: 's', nonce: 'n', origin: 'https://host.test' });
  assert.equal(connectParameters(params.toString()).origin, 'https://host.test');
  for (const origin of ['javascript:alert(1)', 'https://host.test/path', 'https://host.test/', 'https://user@host.test']) { params.set('origin', origin); assert.equal(connectParameters(params.toString()), null); }
  assert.equal(connectParameters('origin=https://host.test'), null);
});
test('report filters encode user input and bound pagination', () => {
  const q = new URLSearchParams(reportQuery({ search: 'x&status=Closed', status: 'New', sort: 'oldest' }, 25));
  assert.equal(q.get('search'), 'x&status=Closed'); assert.equal(q.get('status'), 'New'); assert.equal(q.get('offset'), '25'); assert.equal(q.get('limit'), '25');
});
test('email log query encodes search, column sorting and pagination', () => {
  const q = new URLSearchParams(emailQuery({ search: '  casey+reports@example.test  ', sort: 'recipient', direction: 'ascending', type: ['collaborator-key', 'report-update'], delivery: ['queued', 'failed'], from: '2026-09-01', to: '2026-09-20' }, 50));
  assert.equal(q.get('search'), 'casey+reports@example.test');
  assert.equal(q.get('sort'), 'recipient');
  assert.equal(q.get('direction'), 'ascending');
  assert.equal(q.get('limit'), '25');
  assert.equal(q.get('offset'), '50');
  assert.deepEqual(q.getAll('type'), ['collaborator-key', 'report-update']);
  assert.deepEqual(q.getAll('delivery'), ['queued', 'failed']);
  assert.equal(new Date(q.get('from')).getHours(), 0);
  assert.equal(new Date(q.get('to')).getHours(), 23);
  assert.equal(Date.parse(q.get('to')) - Date.parse(q.get('from')), 20 * 86400000 - 1);
});
test('requests retain same-origin credentials and attach csrf only as a header', async () => {
  const original = global.fetch;
  try { global.fetch = async (path, options) => { assert.equal(path, '/api/test'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.headers['X-CSRF-Token'], 'csrf'); assert.equal(options.body, '{"body":"value"}'); return new Response(JSON.stringify({ ok: true })); }; assert.deepEqual(await request('/api/test', { method: 'POST', csrfToken: 'csrf', body: { body: 'value' } }), { ok: true }); }
  finally { global.fetch = original; }
});
test('through date includes the full selected local calendar day', () => {
  const q = new URLSearchParams(reportQuery({ from: '2026-09-17', to: '2026-09-17' }));
  assert.equal(Date.parse(q.get('to')) - Date.parse(q.get('from')), 86400000 - 1);
  assert.equal(new Date(q.get('to')).getHours(), 23);
});
test('conflicts preserve API status and useful server message', async () => {
  const original = global.fetch;
  try { global.fetch = async () => new Response(JSON.stringify({ error: { code: 'VERSION_CONFLICT', message: 'Report changed.' } }), { status: 409 }); await assert.rejects(request('/api/test'), error => error.status === 409 && error.code === 'VERSION_CONFLICT' && error.message === 'Report changed.'); }
  finally { global.fetch = original; }
});
