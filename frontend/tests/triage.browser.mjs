import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4336', directory = mkdtempSync(join(tmpdir(), 'reporter-triage-'));
const evidence = resolve('output/playwright/triage'); mkdirSync(evidence, { recursive: true });
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} } });
const server = service.app.listen(4336, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const project = origin + '/api/projects/project-a';
// A signed-in API client for one synthetic identity.
async function as(identityId) {
  const context = await browser.newContext();
  await context.request.post(origin + '/api/dev/login', { data: { identityId } });
  const { csrfToken } = await (await context.request.get(origin + '/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token': csrfToken };
  const call = async (method, path, data) => {
    const response = await context.request.fetch(project + path, { method, headers, ...(data ? { data } : {}) });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  return { context, call };
}
const rows = page => page.locator('tbody tr');
const counts = page => rows(page).evaluateAll(list => list.map(row => Number(row.querySelector('td.count-cell').textContent)));
const pageText = page => page.locator('.pagination').innerText();
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
try {
  const reporter = await as('collaborator-a'), teammate = await as('member-b');
  const ids = [];
  for (let i = 0; i < 28; i++) {
    const { report } = await reporter.call('POST', '/dashboard-reports', { clientReportId: 'triage-' + i, description: `SYNTHETIC triage report ${i}: checkout step ${i} fails` });
    ids.push(report.id);
    for (let n = 0; n < i % 5; n++) await teammate.call('POST', `/reports/${report.id}/comments`, { body: `Internal synthetic note ${n} on report ${i}` });
  }
  // One report resolved and reopened by its reporter, one with a team update.
  let { report } = await teammate.call('GET', `/reports/${ids[3]}`);
  await teammate.call('PATCH', `/reports/${ids[3]}`, { version: report.version, status: 'Resolved' });
  await reporter.call('POST', `/reports/${ids[3]}/reopen`, { requestId: crypto.randomUUID(), version: report.version + 1, reason: 'Still fails after the fix.' });
  ({ report } = await teammate.call('GET', `/reports/${ids[5]}`));
  await teammate.call('POST', `/reports/${ids[5]}/updates`, { requestId: crypto.randomUUID(), version: report.version, comment: 'We found the cause; a fix ships tomorrow.' });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + '/?projectId=project-a');
  await page.locator('.report-link').first().waitFor();
  assert.match(await pageText(page), /28 reports · 1–25 · 28 with new activity/);
  assert.equal(await page.locator('tbody tr.attention').count(), 25, 'every unopened report is new');
  assert.equal(await rows(page).first().locator('.badge.attention').innerText(), 'New reopen', 'the reopened report leads');
  assert.equal(await page.getByRole('combobox', { name: 'Sort' }).count(), 0, 'the headers sort the list');
  await page.screenshot({ path: join(evidence, 'inbox-new-activity-light.png') });

  // Opening a report clears its flag; a later reply from the reporter brings it back.
  const target = rows(page).filter({ hasText: 'SYNTHETIC triage report 27:' });
  await target.locator('.report-link').click(); await page.getByRole('heading', { name: 'Description', exact: true }).waitFor();
  await page.goBack(); await page.locator('.report-link').first().waitFor();
  await page.waitForFunction(() => document.querySelector('.pagination')?.textContent.includes('27 with new activity'));
  assert.equal(await target.locator('.badge.attention').count(), 0);
  await reporter.call('POST', `/reports/${ids[27]}/additions`, { requestId: crypto.randomUUID(), text: 'It also fails on **mobile** Safari.' });
  await page.reload(); await page.locator('.report-link').first().waitFor();
  assert.equal(await target.locator('.badge.attention').innerText(), 'New reply');
  assert.match(await target.locator('.latest-message').innerText(), /Casey Lee \(reporter\) It also fails on mobile Safari\./);
  assert.match(await pageText(page), /28 with new activity/);
  await page.screenshot({ path: join(evidence, 'inbox-new-reply-light.png') });

  // Sorting covers every page, not only the loaded one.
  await page.getByRole('button', { name: 'Sort by Messages' }).click();
  await page.waitForURL(/sort=messages/);
  await page.waitForFunction(() => document.querySelector('th[aria-sort=descending]')?.textContent.includes('Messages'));
  const first = await counts(page);
  assert.deepEqual(first, [...first].sort((a, b) => b - a));
  assert.equal(first[0], 4);
  await page.getByRole('button', { name: 'Next', exact: true }).click(); await page.waitForURL(/offset=25/);
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 3);
  const second = await counts(page);
  assert.ok(Math.max(...second) <= Math.min(...first), `page two continues the order: ${first} / ${second}`);
  assert.deepEqual(second, [...second].sort((a, b) => b - a));
  await page.getByRole('button', { name: 'Sort by Messages, currently descending' }).click();
  await page.waitForURL(url => new URL(url).searchParams.get('direction') === 'ascending' && !new URL(url).searchParams.has('offset'));
  await page.waitForFunction(() => document.querySelector('th[aria-sort=ascending]'));
  assert.equal((await counts(page))[0], 0, 'a new sort starts on the first page');
  // Keyboard sorting on Reopens.
  await page.getByRole('button', { name: 'Sort by Reopens' }).focus(); await page.keyboard.press('Enter');
  await page.waitForURL(/sort=reopens/); await page.waitForFunction(() => document.querySelector('th[aria-sort=descending]')?.textContent.includes('Reopens'));
  assert.equal(await rows(page).first().locator('td.count-cell').last().innerText(), '1');
  await page.reload(); await page.waitForFunction(() => document.querySelector('th[aria-sort=descending]')?.textContent.includes('Reopens'));

  // Filters and sorting combine, and the new-activity count follows the filters.
  await page.goto(origin + '/?projectId=project-a&status=Reopened&sort=activity');
  await page.waitForFunction(() => document.querySelectorAll('tbody tr').length === 1);
  assert.match(await pageText(page), /1 reports · 1–1 · 1 with new activity/);
  assert.equal(await page.locator('.multi-filter summary').first().innerText().then(text => text.includes('Reopened')), true);
  await page.goto(origin + '/?projectId=project-a&sort=activity');
  await page.waitForFunction(() => document.querySelector('th[aria-sort=descending]')?.textContent.includes('Last activity'));
  assert.match(await rows(page).first().innerText(), /SYNTHETIC triage report 27:/, 'the newest reply has the latest activity');
  await page.screenshot({ path: join(evidence, 'inbox-sorted-activity-light.png') });

  // Dark mode and portrait phone.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(origin + '/?projectId=project-a'); await page.locator('.report-link').first().waitFor();
  assert.equal(await overflow(page), false);
  await page.screenshot({ path: join(evidence, 'inbox-new-activity-dark.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  assert.equal(await overflow(page), false, 'the table scrolls inside its frame on a phone');
  const small = await page.locator('thead button').evaluateAll(list => list.filter(b => b.getBoundingClientRect().height < 43.5).length);
  assert.equal(small, 0, 'sort buttons keep 44-pixel targets');
  await page.locator('.bulk-toolbar').evaluate(element => element.scrollIntoView());
  await page.screenshot({ path: join(evidence, 'inbox-phone-dark.png') });
  await page.locator('.table-wrap').evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await page.screenshot({ path: join(evidence, 'inbox-phone-dark-scrolled.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.locator('.table-wrap').evaluate(element => { element.scrollLeft = 0; });
  await page.screenshot({ path: join(evidence, 'inbox-phone-light.png') });

  // Reporters see their own activity without internal comments or new-activity flags.
  const mine = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await mine.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
  const own = await mine.newPage(); own.on('pageerror', e => errors.push(e.message));
  await own.goto(origin + '/?projectId=project-a&sort=messages'); await own.getByRole('heading', { name: 'My reports', exact: true }).waitFor();
  await own.locator('.report-link').first().waitFor();
  assert.equal(await own.locator('.badge.attention').count(), 0);
  assert.equal(await own.getByText('(internal)').count(), 0);
  assert.ok((await counts(own)).every(count => count <= 1), 'internal comments are not counted for the reporter');
  await own.screenshot({ path: join(evidence, 'reporter-view-light.png') });
  assert.deepEqual(errors, []);
  console.log(`PASS: new-activity flags and count, clearing on open, a new reporter reply, header sorting across pages and by keyboard, filters with sorting, light and dark at 1440 and 390 pixels, and the reporter's view. Synthetic reports only. Screenshots: ${evidence}`);
} finally { await browser.close(); await new Promise(r => server.close(r)); service.close(); rmSync(directory, { recursive: true, force: true }); }
