import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4331', directory = mkdtempSync(join(tmpdir(), 'reporter-reopen-'));
const evidence = resolve('output/reopen-browser'); mkdirSync(evidence, { recursive: true });
const adapter = fixtureAdapter(), reopenings = [], reports = [];
// Synthetic FaultLine: each FaultLine report ID gets its own incident; it never reports a merge.
const faultlineFetch = async (url, init) => {
  const path = new URL(url).pathname;
  if (path.endsWith('/resolution')) return Response.json({ reportId: path.split('/').at(-2), incidentId: 'inc_' + path.split('/').at(-2), merged: false });
  if (init.method === 'GET') return Response.json({ ...adapter.projectReference('project-a'), reporterOrigin: origin, repositorySlug: 'acme/website' });
  if (path.endsWith('/reopenings')) { reopenings.push(JSON.parse(init.body)); return Response.json({ incidentId: 'inc_synthetic', replayed: false }, { status: 201 }); }
  const body = JSON.parse(init.body); reports.push(body);
  return Response.json({ incidentId: 'inc_' + body.reportId });
};
const service = createApp({ directory, fixture: true, adapter, origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} }, faultlineFetch });
const server = service.app.listen(4331, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const png = { name: 'after-the-fix-checkout-still-submits-twice.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=', 'base64') };
const pdf = { name: 'steps.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') };
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
async function api(identityId) {
  const context = await browser.newContext();
  await context.request.post(origin + '/api/dev/login', { data: { identityId } });
  const csrf = (await (await context.request.get(origin + '/api/session')).json()).csrfToken;
  const call = async (path, data, method = 'POST') => {
    const response = await context.request.fetch(origin + path, { method, data, headers: { 'X-CSRF-Token': csrf } });
    assert.ok(response.ok(), `${method} ${path} ${response.status()}`);
    return response.json();
  };
  return { context, call };
}
const project = '/api/projects/project-a';
const member = await api('member-a'), tester = await api('collaborator-a');
await member.call(project + '/faultline', { origin: 'https://faultline.example.test', organizationId: 'org_synthetic', sourceId: 'odin_synthetic', token: 'a'.repeat(43) }, 'PUT');
async function closedReport(id, status = 'Closed') {
  const { report } = await tester.call(project + '/dashboard-reports', { clientReportId: id, description: `Checkout submits twice (${id})\n1. Add an item\n2. Click checkout` });
  await member.call(`${project}/reports/${report.id}/faultline`, {});
  const current = (await member.call(`${project}/reports/${report.id}`, undefined, 'GET')).report;
  await member.call(`${project}/reports/${report.id}`, { version: current.version, status }, 'PATCH');
  return report.id;
}
try {
  for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['portrait', { width: 390, height: 844 }], ['zoom-200', { width: 720, height: 450 }]]) {
    const id = await closedReport('reopen-' + label, label === 'portrait' ? 'Resolved' : 'Closed');
    const context = await browser.newContext({ viewport });
    await context.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
    const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${origin}/?projectId=project-a&reportId=${id}`);
    await page.getByRole('button', { name: 'Reopen report' }).click();
    const dialog = page.getByRole('dialog', { name: 'Reopen report' });
    const reason = dialog.getByRole('textbox', { name: 'What still goes wrong?' });
    assert.match(await reason.getAttribute('aria-placeholder'), /steps to reproduce/);
    assert.equal(await dialog.getByRole('button', { name: 'Reopen report' }).isEnabled(), false);
    await reason.fill('Still submits twice after the fix.\n1. Add two items\n2. Double-click Checkout quickly\nExpected one order; got two.');
    await dialog.locator('input[type=file]').setInputFiles([png, pdf]);
    await dialog.getByText('2 files').waitFor();
    assert.equal(await dialog.getByText('FaultLine').count(), 0, 'testers are not shown FaultLine details');
    // The modal is the only active task: focus stays inside it.
    for (let index = 0; index < 8; index++) await page.keyboard.press('Tab');
    assert.ok(await dialog.evaluate(d => d.contains(document.activeElement)), label + ' focus left the dialog');
    assert.equal(await overflow(page), false, label + ' dialog overflows');
    assert.ok(await dialog.evaluate(d => d.getBoundingClientRect().width <= innerWidth), label + ' dialog wider than viewport');
    await page.screenshot({ path: join(evidence, `reopen-dialog-${label}.png`) });
    // Escape keeps the draft for the next open.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Reopen report' }).click();
    assert.match(await reason.innerText(), /Still submits twice/);
    await dialog.getByRole('button', { name: 'Reopen report' }).click();
    await page.getByText('Report reopened.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Reopen report' }).count(), 0);
    await page.locator('.badge.reopened', { hasText: 'Reopened' }).first().waitFor();
    const history = page.locator('.thread article.reopening');
    await history.getByText('Double-click Checkout quickly').waitFor();
    // The reason reads as typed, line by line; the two files are listed apart from it.
    assert.match(await history.locator('.public-comment').innerText(), /fix\.\n+1\. Add two items\n+2\. Double-click Checkout quickly\n+Expected/);
    assert.equal(await history.locator('.attachment-list li').count(), 2);
    const href = await history.getByRole('link', { name: 'Download steps.pdf' }).getAttribute('href');
    assert.deepEqual(Buffer.from(await (await context.request.get(origin + href)).body()), pdf.buffer);
    assert.equal(await overflow(page), false, label + ' detail overflows');
    await page.screenshot({ path: join(evidence, `reopened-tester-${label}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    await context.close();

    await service.resumeFaultline();
    assert.equal(reopenings.length, label === 'desktop' ? 0 : 1, 'reopening sends nothing to FaultLine by itself');
    const internal = await browser.newContext({ viewport });
    await internal.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
    const view = await internal.newPage(); view.on('pageerror', e => errors.push(e.message));
    await view.goto(`${origin}/?projectId=project-a&reportId=${id}`);
    // A member chooses: reopen the FaultLine incident, or send the report as a new incident.
    await view.getByRole('button', { name: 'Reopen FaultLine incident' }).waitFor();
    await view.getByRole('button', { name: 'Send as a new incident' }).waitFor();
    assert.equal(await overflow(view), false, label + ' internal detail overflows');
    await view.screenshot({ path: join(evidence, `reopened-internal-${label}.png`), fullPage: true });
    if (label === 'desktop') {
      await view.getByRole('button', { name: 'Reopen FaultLine incident' }).click();
      const review = view.getByRole('dialog', { name: 'Reopen FaultLine incident' });
      await review.getByText(`inc_${id}`).waitFor();
      await review.getByText('FaultLine does not start a run', { exact: false }).waitFor();
      assert.equal(await overflow(view), false, label + ' reopen incident dialog overflows');
      await view.screenshot({ path: join(evidence, `reopen-incident-dialog-${label}.png`) });
      await review.getByRole('button', { name: 'Reopen incident' }).click();
      await view.getByText('The FaultLine incident is reopening with the new reason and files. Assigned to you and marked In progress.').waitFor();
      await service.resumeFaultline();
      await view.reload();
      await view.locator('.thread article.reopening').getByText('Added to FaultLine').waitFor();
    } else {
      await view.getByRole('button', { name: 'Send as a new incident' }).click();
      const review = view.getByRole('dialog', { name: 'Send as a new incident' });
      await review.getByText('1 reopening and 0 reporter additions').waitFor();
      await review.getByText("The original report's description").waitFor();
      for (let index = 0; index < 6; index++) await view.keyboard.press('Tab');
      assert.ok(await review.evaluate(d => d.contains(document.activeElement)), label + ' focus left the dialog');
      assert.equal(await overflow(view), false, label + ' new incident dialog overflows');
      await view.screenshot({ path: join(evidence, `new-incident-dialog-${label}.png`) });
      await review.getByRole('button', { name: 'Create new incident' }).click();
      await view.getByText('Sent to FaultLine as a new incident. Assigned to you and marked In progress.').waitFor();
      await view.locator('.incident-history li', { hasText: `inc_${id}` }).waitFor();
      await view.locator('.thread article.reopening').getByText('Sent in a new incident').waitFor();
    }
    assert.equal(await view.getByRole('button', { name: 'Send as a new incident' }).count(), 0, label + ' still offers a choice');
    assert.equal(await view.getByRole('button', { name: 'Reopen FaultLine incident' }).count(), 0, label + ' still offers a choice');
    assert.equal(await overflow(view), false, label + ' chosen overflows');
    await view.screenshot({ path: join(evidence, `faultline-choice-${label}.png`), fullPage: true });
    // The inbox lists the report first; the choice moved it to In progress.
    await view.goto(`${origin}/?projectId=project-a`);
    const first = view.locator('tbody tr').first();
    await first.getByText('In progress').waitFor();
    assert.match(await first.innerText(), new RegExp(`reopen-${label}`));
    await view.screenshot({ path: join(evidence, `inbox-${label}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    await internal.close();
  }
  assert.deepEqual(reopenings.map(item => item.evidence.attachments.map(file => file.filename)), [[png.name, pdf.name]], 'only the reopened incident received the reopening');
  const resent = reports.filter(item => /-2$/.test(item.reportId));
  assert.equal(resent.length, 2);
  assert.ok(resent.every(item => item.description.includes('Still submits twice after the fix.') && item.evidence.attachments.map(file => file.filename).join() === [png.name, pdf.name].join()));

  // A reopening an earlier release sent to the incident by itself leaves only the new incident to choose.
  {
    const id = await closedReport('reopen-earlier-release');
    const { version } = (await tester.call(`${project}/reports/${id}`, undefined, 'GET')).report;
    const { report } = await tester.call(`${project}/reports/${id}/reopen`, { requestId: randomUUID(), version, reason: 'Still submits twice.' });
    service.store.db.prepare('INSERT INTO faultline_reopenings(reopening_id,report_id,delivered) VALUES(?,?,?)').run(report.reopenings[0].id, id, Date.now());
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
    const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${origin}/?projectId=project-a&reportId=${id}`);
    await page.getByRole('button', { name: 'Send as a new incident' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Reopen FaultLine incident' }).count(), 0);
    await page.getByText('its reopening already went to this FaultLine incident', { exact: false }).waitFor();
    assert.equal(await overflow(page), false, 'earlier release choice overflows');
    await page.screenshot({ path: join(evidence, 'earlier-release-choice-portrait.png'), fullPage: true });
    await page.getByRole('button', { name: 'Send as a new incident' }).click();
    await page.getByRole('dialog', { name: 'Send as a new incident' }).getByRole('button', { name: 'Create new incident' }).click();
    await page.getByText('Sent to FaultLine as a new incident. Assigned to you and marked In progress.').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Send as a new incident' }).count(), 0);
    assert.ok(reports.some(item => item.reportId === `${id}-2`));
    assert.equal(reopenings.length, 1, 'the earlier incident gets nothing more');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Closed reports: Reopen opens the report with the reason dialog.
  const id = await closedReport('reopen-retention');
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const page = await context.newPage();
  await page.goto(origin + '/?projectId=project-a&view=retention');
  await page.getByRole('row', { name: new RegExp(id) }).getByRole('button', { name: 'Reopen' }).click();
  const dialog = page.getByRole('dialog', { name: 'Reopen report' });
  await dialog.waitFor();
  await dialog.getByText("choose in the FaultLine section", { exact: false }).waitFor();
  assert.match(page.url(), new RegExp(`reportId=${id}`));
  await page.screenshot({ path: join(evidence, 'reopen-from-closed-reports.png') });
  await context.close();
  console.log('Reopen browser checks passed.');
} finally {
  await browser.close(); server.close(); service.close();
  rmSync(directory, { recursive: true, force: true });
}
