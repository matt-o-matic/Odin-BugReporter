import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4334', directory = mkdtempSync(join(tmpdir(), 'reporter-conversation-'));
const evidence = resolve('output/conversation-browser'); mkdirSync(evidence, { recursive: true });
// Each step happens a minute after the last, so the thread has one true order.
let now = Date.now();
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} }, clock: () => now });
const server = service.app.listen(4334, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
async function api(identityId) {
  const context = await browser.newContext();
  await context.request.post(origin + '/api/dev/login', { data: { identityId } });
  const csrf = (await (await context.request.get(origin + '/api/session')).json()).csrfToken;
  const call = async (path, data, method = 'POST') => {
    now += 60000;
    const response = await context.request.fetch(origin + path, { method, data, headers: { 'X-CSRF-Token': csrf } });
    assert.ok(response.ok(), `${method} ${path} ${response.status()}`);
    return response.json();
  };
  return { context, call };
}
const project = '/api/projects/project-a';
const member = await api('member-a'), tester = await api('collaborator-a');
const { report } = await tester.call(project + '/dashboard-reports', { clientReportId: 'conversation', description: 'Export button does nothing (synthetic)' });
const path = `${project}/reports/${report.id}`, version = async () => (await member.call(path, undefined, 'GET')).report.version;
await member.call(path + '/updates', { requestId: randomUUID(), version: await version(), comment: 'Which browser are you using?' });
await tester.call(path + '/additions', { requestId: randomUUID(), text: 'Chrome 141 on Windows.', attachments: [{ name: 'steps.pdf', data: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') }] });
await member.call(path + '/updates', { requestId: randomUUID(), version: await version(), comment: 'Thanks, we reproduced it.' });
await member.call(path, { version: await version(), status: 'Resolved', customerComment: 'Fixed in 2.4.' }, 'PATCH');
await tester.call(path + '/reopen', { requestId: randomUUID(), version: await version(), reason: 'Still happens in Edge.' });
await member.call(path + '/comments', { body: 'Edge blocks the download prompt.' });
await member.call(path + '/comments', { body: 'Alex is taking this one.' });
const publicOrder = ['We received your bug report. Use the link below to follow its progress.', 'Which browser are you using?', 'Chrome 141 on Windows.', 'Thanks, we reproduced it.', 'Fixed in 2.4.', 'Still happens in Edge.'];
const texts = page => page.locator('.thread .public-comment').allInnerTexts();
const internalTexts = page => page.locator('.thread article p').allInnerTexts();
const notes = ['Alex is taking this one.', 'Edge blocks the download prompt.'];
try {
  for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['portrait', { width: 390, height: 844 }]]) {
    const context = await browser.newContext({ viewport });
    await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
    const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${origin}/?projectId=project-a&reportId=${report.id}`);
    const comments = page.getByRole('region', { name: 'Comments' });
    await comments.getByRole('button', { name: 'Public · 6' }).waitFor();
    assert.equal(await comments.getByRole('button', { name: 'Public · 6' }).getAttribute('aria-pressed'), 'true');
    // Both sides of the conversation share one list, oldest first by default.
    assert.deepEqual(await texts(page), publicOrder);
    assert.deepEqual(await page.locator('.thread article strong').allInnerTexts(), ['Bug Reporter', 'Alex Morgan', 'Casey Lee', 'Alex Morgan', 'Alex Morgan', 'Casey Lee']);
    await page.locator('.thread article.addition').getByRole('link', { name: 'Download steps.pdf' }).waitFor();
    assert.equal(await page.getByRole('group', { name: 'Report evidence' }).getByRole('button', { name: /Internal/ }).count(), 0, 'internal comments left the evidence tabs');
    assert.equal(await overflow(page), false, label + ' public thread overflows');
    await page.screenshot({ path: join(evidence, `public-oldest-${label}.png`), fullPage: true });

    await comments.getByRole('button', { name: 'Newest first' }).click();
    assert.deepEqual(await texts(page), [...publicOrder].reverse());
    await page.reload();
    await comments.getByRole('button', { name: 'Public · 6' }).waitFor();
    assert.equal(await comments.getByRole('button', { name: 'Newest first' }).getAttribute('aria-pressed'), 'true', 'order survives reload');
    assert.deepEqual(await texts(page), [...publicOrder].reverse());

    await comments.getByRole('button', { name: `Internal · ${notes.length}` }).click();
    assert.match(page.url(), /comments=internal/);
    assert.deepEqual(await internalTexts(page), notes);
    // Newest first puts the form above the newest comment.
    assert.ok(await page.locator('.thread form').evaluate(form => form.nextElementSibling?.matches('article')));
    await page.getByLabel('Add an internal comment').fill(`Synthetic ${label} note.`);
    await page.getByRole('button', { name: 'Add comment', exact: true }).click();
    notes.unshift(`Synthetic ${label} note.`);
    await comments.getByRole('button', { name: `Internal · ${notes.length}` }).waitFor();
    assert.equal((await internalTexts(page))[0], `Synthetic ${label} note.`);
    assert.equal(await overflow(page), false, label + ' internal thread overflows');
    await page.screenshot({ path: join(evidence, `internal-newest-${label}.png`), fullPage: true });
    await comments.getByRole('button', { name: 'Oldest first' }).click();
    assert.equal((await internalTexts(page)).at(-1), `Synthetic ${label} note.`);
    assert.ok(await page.locator('.thread form').evaluate(form => form.previousElementSibling?.matches('article')));
    await page.reload();
    await comments.getByRole('button', { name: `Internal · ${notes.length}` }).waitFor();
    assert.equal(await comments.getByRole('button', { name: /^Internal/ }).getAttribute('aria-pressed'), 'true', 'tab survives reload');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Links saved before the move open the internal comments.
  const legacy = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await legacy.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const old = await legacy.newPage();
  await old.goto(`${origin}/?projectId=project-a&reportId=${report.id}&evidence=comments`);
  await old.getByLabel('Add an internal comment').waitFor();
  assert.equal(await old.getByRole('button', { name: 'Screenshot' }).getAttribute('aria-pressed'), 'true');
  await legacy.close();

  for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['portrait', { width: 390, height: 844 }]]) {
    const context = await browser.newContext({ viewport });
    await context.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
    const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${origin}/?projectId=project-a&reportId=${report.id}&comments=internal`);
    const comments = page.getByRole('region', { name: 'Comments' });
    await comments.getByRole('button', { name: 'Oldest first' }).waitFor();
    // Reporters see the same thread with no tabs and no internal comments.
    assert.equal(await page.getByRole('group', { name: 'Comment audience' }).count(), 0);
    assert.deepEqual(await texts(page), publicOrder);
    assert.equal(await page.getByText('Edge blocks the download prompt.').count(), 0);
    assert.equal(await page.getByText('The reporter sees these comments.').count(), 0);
    assert.equal(await page.locator('.thread').getByText(/Email (sent|queued|failed)/).count(), 0);
    await comments.getByRole('button', { name: 'Newest first' }).click();
    assert.deepEqual(await texts(page), [...publicOrder].reverse());
    assert.equal(await overflow(page), false, label + ' reporter thread overflows');
    await page.screenshot({ path: join(evidence, `reporter-newest-${label}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('PASS: one public thread for both sides in time order, order toggle and persistence, internal tab with comment form, legacy links, reporter view, desktop and portrait. Synthetic data only.');
} finally {
  await browser.close(); server.close(); service.close();
  rmSync(directory, { recursive: true, force: true });
}
