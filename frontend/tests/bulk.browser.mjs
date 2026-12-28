import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4348', directory = mkdtempSync(join(tmpdir(), 'reporter-bulk-'));
const adapter = fixtureAdapter(), incidents = [], mail = [];
const service = createApp({ directory, fixture: true, adapter, origin, frontendDirectory: resolve('frontend/dist'),
  mailer: { async send(message) { mail.push(message); } },
  faultlineFetch: async (url, init) => {
    if (init.method === 'POST') { const body = JSON.parse(init.body); incidents.push(body.reportId); return Response.json({ incidentId: `inc_${body.reportId}` }); }
    if (String(url).endsWith('/resolution')) return Response.json({ merged: false });
    return Response.json({ ...adapter.projectReference('project-a'), reporterOrigin: origin, repositorySlug: 'synthetic/bulk' });
  },
});
const server = service.app.listen(4348, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const session = await (await context.request.get(origin + '/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token': session.csrfToken };
  const api = origin + '/api/projects/project-a';
  assert.equal((await context.request.put(api + '/faultline', { headers, data: { origin: 'https://faultline.example.test', organizationId: 'org_fixture', sourceId: 'odin_fixture', token: 'a'.repeat(43) } })).status(), 200);
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const response = await context.request.post(api + '/dashboard-reports', { headers, data: { clientReportId: `bulk-${i}`, description: `Synthetic bulk bug ${i}: ${'Long report description '.repeat(10)}`, attachments: [] } });
    assert.equal(response.status(), 201); ids.push((await response.json()).report.id);
  }
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const dialog = page.getByRole('dialog');
  await page.goto(origin + '/?projectId=project-a');
  const selectAll = () => page.getByRole('checkbox', { name: 'Select all reports on this page' });
  await selectAll().check();
  await page.getByRole('button', { name: 'Update selected', exact: true }).click();
  await dialog.getByLabel('Priority', { exact: true }).selectOption('High');
  // A real concurrent write makes one selected row stale.
  assert.equal((await context.request.patch(api + '/reports/' + ids[1], { headers, data: { version: 1, priority: 'Low' } })).status(), 200);
  await dialog.getByRole('button', { name: 'Apply updates' }).click();
  await dialog.getByText('2 completed · 1 failed · 0 remaining', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: `Load latest values for ${ids[1]}` }).click();
  await dialog.getByText('Latest values loaded. Review them before retrying.').waitFor();
  await dialog.getByRole('button', { name: 'Retry failed reports' }).click();
  await dialog.getByText('3 completed · 0 failed · 0 remaining', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  assert.equal(await page.locator('tbody input:checked').count(), 0);
  // Closing explicitly reviews one shared customer message and emails each reporter once. A subscriber
  // added in the same edit is added first, so they get the closing email too.
  await selectAll().check(); await page.getByRole('button', { name: 'Update selected', exact: true }).click();
  await dialog.getByText('Loading collaborators…').waitFor({ state: 'detached' });
  await dialog.getByLabel('Add subscribers: None', { exact: true }).click();
  // Pressing on the name moves focus to the dialog. Closing the list then crashed Chrome.
  await dialog.getByText('Jordan Park', { exact: true }).click();
  assert.ok(await dialog.getByRole('checkbox', { name: 'Jordan Park' }).isChecked());
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog[open]').count(), 1, 'Escape closes the picker, not the dialog');
  await dialog.getByLabel('Status', { exact: true }).selectOption('Resolved');
  await dialog.getByLabel('Customer-facing comment').fill('These synthetic bugs are resolved.');
  await dialog.getByRole('button', { name: 'Update and notify reporters' }).click();
  await dialog.getByText('3 completed · 0 failed · 0 remaining', { exact: true }).waitFor();
  assert.equal(await dialog.getByText('Subscribed Jordan Park. Updated; emails queued.', { exact: true }).count(), 3);
  // Each report also sent its reporter a receipt when it was created.
  await service.resumeMail();
  assert.equal(mail.filter(message => message.status === 'Resolved' && message.reporterId === 'member-a').length, 3);
  assert.equal(mail.filter(message => message.status === 'Resolved' && message.reporterId === 'collaborator-b').length, 3);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  // One already linked report is skipped. One temporary failure does not undo a success.
  assert.equal((await context.request.post(api + '/reports/' + ids[0] + '/faultline', { headers, data: {} })).status(), 200);
  await page.reload(); await selectAll().check();
  let failOnce = true;
  await page.route('**/reports/' + ids[1] + '/faultline', async route => {
    if (failOnce) { failOnce = false; await route.fulfill({ status: 503, json: { error: { message: 'Synthetic temporary failure' } } }); }
    else await route.continue();
  });
  await page.getByRole('button', { name: 'Send selected to FaultLine' }).click();
  await dialog.getByText('synthetic/bulk', { exact: true }).waitFor();
  assert.equal(await dialog.getByText('Already linked', { exact: true }).count(), 1);
  await page.keyboard.press('Tab'); assert.ok(await dialog.evaluate(element => element.contains(document.activeElement)));
  mkdirSync('output/playwright/bulk', { recursive: true });
  await page.screenshot({ path: 'output/playwright/bulk/send-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth));
  await page.screenshot({ path: 'output/playwright/bulk/send-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth));
  await page.evaluate(() => { document.documentElement.style.zoom = ''; });
  await dialog.getByRole('button', { name: 'Create separate incidents' }).click();
  await dialog.getByText('1 completed · 1 failed · 0 remaining', { exact: true }).waitFor();
  await dialog.getByText('Synthetic temporary failure').waitFor();
  await dialog.getByRole('button', { name: 'Retry failed reports' }).click();
  await dialog.getByText('2 completed · 0 failed · 0 remaining', { exact: true }).waitFor();
  assert.equal(incidents.length, 3); assert.equal(new Set(incidents).size, 3);
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await selectAll().check(); await page.getByRole('button', { name: 'Apply filters' }).click();
  await page.getByText('0 selected', { exact: true }).waitFor();
  await selectAll().check(); await page.getByRole('link', { name: 'Project settings', exact: true }).click();
  await page.getByRole('button', { name: 'Edit automatic promotion' }).click();
  await dialog.getByText('Each new report creates a separate incident. Existing reports will not be sent when you enable this setting.').waitFor();
  await dialog.getByRole('checkbox', { name: 'Automatically send new reports to FaultLine' }).check();
  await dialog.getByRole('button', { name: 'Save setting' }).click();
  await page.getByText('Automatic promotion saved.', { exact: true }).waitFor();
  await page.reload(); await page.getByText('On for new reports', { exact: true }).waitFor();
  const queued = await context.request.post(api + '/dashboard-reports', { headers, data: { clientReportId: 'bulk-auto', description: 'Synthetic automatically promoted bug', attachments: [] } });
  assert.equal(queued.status(), 201); const queuedId = (await queued.json()).report.id;
  await page.goto(origin + '/?projectId=project-a&reportId=' + queuedId);
  await page.getByText('Automatic send pending', { exact: true }).waitFor();
  await context.request.patch(api + '/faultline', { headers, data: { autoPromote: false } });
  await page.reload(); await page.getByText('Automatic send paused', { exact: true }).waitFor();
  await page.getByRole('link', { name: 'Report inbox', exact: true }).click();
  await page.getByText('0 selected', { exact: true }).waitFor();
  // Exercise the page boundary without sending or updating off-page reports.
  for (let i = 0; i < 22; i++) {
    assert.equal((await context.request.post(api + '/dashboard-reports', { headers, data: { clientReportId: `bulk-page-${i}`, description: `Synthetic page boundary report ${i}`, attachments: [] } })).status(), 201);
  }
  await page.reload(); await selectAll().check();
  assert.equal(await page.locator('tbody input:checked').count(), 25);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.getByText('0 selected', { exact: true }).waitFor();
  assert.equal(await page.locator('tbody input[type=checkbox]').count(), 1);
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await page.getByText('0 selected', { exact: true }).waitFor();
  // Browser history can navigate during a batch; only the in-flight request may finish.
  await selectAll().check(); await page.getByRole('button', { name: 'Update selected', exact: true }).click();
  await dialog.getByLabel('Priority', { exact: true }).selectOption('Normal');
  let patchCalls = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('**/reports/*', async route => {
    if (route.request().method() === 'PATCH') { patchCalls++; await held; }
    await route.continue();
  });
  const patchRequest = page.waitForRequest(request => request.method() === 'PATCH');
  await dialog.getByRole('button', { name: 'Apply updates' }).click();
  await patchRequest;
  await page.evaluate(() => { history.pushState({}, '', '/?projectId=project-b'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.getByText('No reports match this view. Adjust the filters, report from your website, or create a new bug here.').waitFor();
  const patchResponse = page.waitForResponse(response => response.request().method() === 'PATCH');
  release();
  await patchResponse;
  assert.equal(patchCalls, 1); assert.equal(await page.locator('dialog[open]').count(), 0);
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
  await page.goto(origin + '/?projectId=project-a'); await page.getByRole('heading', { name: 'My reports' }).waitFor();
  assert.equal(await page.getByRole('checkbox', { name: 'Select all reports on this page' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Send selected to FaultLine' }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS: bulk edit conflict/retry, per-report closure emails, distinct FaultLine incidents, skipped links, partial failure/retry, filter/route/project/page selection clearing, stale navigation cancellation, per-project setting persistence, pending/paused visibility, desktop/mobile/200% zoom and keyboard focus. Synthetic local fixtures only.');
} finally {
  await browser.close(); await service.stopFaultline(); await new Promise(resolve => server.close(resolve)); service.close(); rmSync(directory, { recursive: true, force: true });
}
