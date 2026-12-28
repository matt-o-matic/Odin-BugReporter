import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.js';
import { createReportUpdates } from '../src/report-updates.js';
import { createFaultlineResolution, generateFixMessage } from '../src/faultline-resolution.js';

const config = { endpoint: 'https://example.test/responses', apiKey: 'synthetic' };
const output = message => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ message }) }] }] });
test('fix messages reject invalid, refused, incomplete and oversized model output', async () => {
  for (const response of [output(''), output('x'.repeat(3001)), Response.json({ status: 'incomplete' }), Response.json({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }), new Response('x'.repeat(65537))])
    await assert.rejects(generateFixMessage('Import fails', { pullRequest: { url: 'https://github.com/acme/site/pull/1' } }, config, async () => response));
});

test('merge tracking survives restart, preserves closed/reopened reports, retries atomically and cannot resurrect deleted evidence', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'reporter-sync-'));
  let store = openStore(directory), queue, now = 0, modelCalls = 0, model;
  let source = { organizationId: 'org_a', sourceId: 'odin_a', token: 'old' };
  const evidence = id => ({ reportId: id, incidentId: 'inc_'+id, merged: true, mergeId: 'https://github.com/acme/site/pull/1', pullRequest: { url: 'https://github.com/acme/site/pull/1' }, fixSummary: 'Fix import.' });
  const mail = [];
  const start = () => {
    store.db.exec('CREATE TABLE IF NOT EXISTS faultline_reports(report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,incident_id TEXT,url TEXT)');
    const updates = createReportUpdates({ store, mailer: { async send(message) { mail.push(message); } }, clock: () => now, origin: 'http://localhost' });
    queue = createFaultlineResolution({ store, connection: () => source, call: async (value, suffix) => {
      assert.equal(value.token, source.token);
      return suffix ? evidence(suffix.split('/')[2]) : {};
    }, verifySource() {}, reportUpdates: updates, metadataQueue: { read: () => ({}) }, config, fetchImpl: async () => { modelCalls++; return model ? model() : output('The import fix has been merged.'); }, clock: () => now });
    return updates;
  };
  let updates = start();
  t.after(async () => { await queue.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const seed = (id, status = 'In progress') => {
    store.db.prepare(`INSERT INTO reports(id,project,reporter_id,reporter_kind,client_id,created,version,status,priority,data) VALUES(?,'project-a','tester','collaborator',?,0,1,?,'Normal',?)`).run(id, id, status, JSON.stringify({ description: 'Import fails.' }));
    store.db.prepare('INSERT INTO faultline_reports VALUES(?,?,?)').run(id, 'inc_'+id, 'https://faultline.example/incidents/inc_'+id);
    queue.enqueue(id, source);
  };
  seed('atomic'); seed('manual', 'Closed');
  store.db.exec("CREATE TRIGGER break_mail BEFORE INSERT ON report_updates BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  await queue.run();
  assert.equal(store.db.prepare("SELECT status FROM reports WHERE id='atomic'").get().status, 'In progress');
  assert.equal(store.db.prepare("SELECT completed FROM faultline_sync WHERE report_id='atomic'").get().completed, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM report_updates').get().n, 0);
  store.db.exec('DROP TRIGGER break_mail');
  await queue.stop(); store.close(); store = openStore(directory); updates = start();
  now += 3600000; source.token = 'rotated';
  await queue.run();
  assert.equal(modelCalls, 1, 'retry reuses the saved Luna message');
  await queue.stop(); store.close(); store = openStore(directory); updates = start();
  await queue.run(); await updates.run(); await updates.run();
  assert.equal(store.db.prepare("SELECT status FROM reports WHERE id='atomic'").get().status, 'Closed');
  assert.equal(mail.length, 1, 'restart and token rotation retain closure tracking');
  store.db.exec("UPDATE reports SET status='New',closed=NULL WHERE id IN ('atomic','manual')");
  now += 3600000; await queue.run();
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE status='New'").get().n, 2, 'closed bugs reopened later stay open');
  seed('wrongsource'); source = { ...source, sourceId: 'odin_replacement' };
  const before = modelCalls; await queue.run(); assert.equal(modelCalls, before, 'replacement source cannot resolve an old receipt');
  assert.equal(store.db.prepare("SELECT status FROM reports WHERE id='wrongsource'").get().status, 'In progress');
  seed('deleted');
  let release, entered;
  const pending = new Promise(resolve => { entered = resolve; });
  model = () => { entered(); return new Promise(resolve => { release = () => resolve(output('Fixed.')); }); };
  const work = queue.run(); await pending;
  store.db.prepare("DELETE FROM reports WHERE id='deleted'").run(); release(); await work;
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM report_updates WHERE report_id='deleted'").get().n, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM faultline_sync WHERE report_id='deleted'").get().n, 0);
});
