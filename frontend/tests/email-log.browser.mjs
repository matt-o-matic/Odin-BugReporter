import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';

const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4333';
const directory = mkdtempSync(join(tmpdir(), 'reporter-email-log-'));
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} } });
const server = service.app.listen(4333, '127.0.0.1');
await new Promise(resolveListening => server.once('listening', resolveListening));
const browser = await chromium.launch({ channel: 'chrome', headless: true });

const emails = [
  { id: 'email-1', createdAt: '2026-09-20T14:00:00.000Z', recipient: 'casey@example.test', subject: 'Bug report updated', type: 'report-update', delivery: 'sent', reportId: 'report-1' },
  { id: 'email-2', createdAt: '2026-09-20T13:00:00.000Z', recipient: 'jordan@example.test', subject: 'Your reporting access key', type: 'collaborator-key', delivery: 'queued' },
  { id: 'email-legacy', createdAt: '2026-09-18T13:00:00.000Z', recipient: { name: 'Legacy Tester', email: 'legacy@example.test' }, subject: null, type: 'report-update', delivery: 'sent' },
  ...Array.from({ length: 25 }, (_, index) => ({ id: `email-extra-${index}`, createdAt: `2026-09-19T${String(index % 24).padStart(2, '0')}:00:00.000Z`, recipient: `tester${index}@example.test`, subject: `Synthetic notification ${index}`, type: 'report-update', delivery: 'sent', reportId: `report-extra-${index}` })),
];

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const page = await context.newPage();
  const errors = [];
  const emailQueries = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/\/api\/projects\/[^/]+\/emails(?:\/[^/?]+)?(?:\?.*)?$/, async route => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/\/emails\/([^/]+)$/);
    if (match) {
      if (decodeURIComponent(match[1]) === 'email-legacy') {
        await route.fulfill({ status: 500, json: { error: { message: 'Stored email details could not be loaded.' } } });
        return;
      }
      const row = emails.find(item => item.id === decodeURIComponent(match[1]));
      await route.fulfill({ json: { email: { ...row, body: 'Hello Casey,\n\nThe report is now in progress.\n\nPriority: High' } } });
      return;
    }
    emailQueries.push(url.search);
    const search = url.searchParams.get('search')?.toLowerCase() || '';
    if (search === 'empty-state') await new Promise(resolveDelay => setTimeout(resolveDelay, 200));
    const types = url.searchParams.getAll('type'), deliveries = url.searchParams.getAll('delivery');
    const from = Date.parse(url.searchParams.get('from') || '') || null, to = Date.parse(url.searchParams.get('to') || '') || null;
    const shown = emails.filter(item => `${typeof item.recipient === 'string' ? item.recipient : `${item.recipient.name} ${item.recipient.email}`} ${item.subject || ''} ${item.reportId || ''}`.toLowerCase().includes(search))
      .filter(item => !types.length || types.includes(item.type))
      .filter(item => !deliveries.length || deliveries.includes(item.delivery))
      .filter(item => !from || Date.parse(item.createdAt) >= from)
      .filter(item => !to || Date.parse(item.createdAt) <= to);
    const offset = Number(url.searchParams.get('offset')) || 0, limit = Number(url.searchParams.get('limit')) || 25;
    await route.fulfill({ json: { emails: shown.slice(offset, offset + limit), total: shown.length } });
  });

  await page.goto(origin + '/?projectId=project-a');
  const projectButton = page.getByRole('button', { name: 'Northline', exact: true });
  await projectButton.waitFor();
  assert.match(await page.locator('.product-title').innerText(), /Bug Reporter:\s*Northline/);
  assert.equal(await page.getByRole('combobox', { name: 'Project', exact: true }).count(), 0);
  await projectButton.click();
  const projectDialog = page.getByRole('dialog', { name: 'Choose a project' });
  await projectDialog.waitFor();
  const projectSearch = projectDialog.getByRole('searchbox', { name: 'Search projects' });
  assert.equal(await projectSearch.evaluate(element => element === document.activeElement), true);
  assert.equal(await projectDialog.getByRole('button', { name: 'Northline', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await projectDialog.getByRole('button', { name: 'Studio', exact: true }).getAttribute('aria-pressed'), 'false');
  await projectSearch.fill('Studio');
  assert.equal(await projectDialog.getByRole('button', { name: 'Northline', exact: true }).count(), 0);
  await projectDialog.getByRole('button', { name: 'Studio', exact: true }).click();
  await page.waitForURL(/projectId=project-b/);
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  assert.equal(await page.getByRole('dialog', { name: 'Choose a project' }).getByRole('button', { name: 'Studio', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('dialog', { name: 'Choose a project' }).getByRole('searchbox').fill('Northline');
  await page.getByRole('dialog', { name: 'Choose a project' }).getByRole('button', { name: 'Northline', exact: true }).click();
  await page.waitForURL(/projectId=project-a/);

  await page.getByRole('link', { name: 'Email log', exact: true }).click();
  await page.getByRole('heading', { name: 'Email log', exact: true }).waitFor();
  assert.match(emailQueries.at(-1), /sort=createdAt/);
  assert.match(emailQueries.at(-1), /direction=descending/);
  assert.equal(await page.locator('.email-table tbody tr').count(), 25);
  const legacyButton = page.getByRole('button', { name: 'Read email: Content unavailable', exact: true });
  await legacyButton.click();
  const failedDialog = page.getByRole('dialog', { name: 'Email details' });
  await failedDialog.getByRole('alert').waitFor();
  assert.match(await failedDialog.innerText(), /Stored email details could not be loaded\./);
  assert.equal((await failedDialog.innerText()).includes('No message body was recorded.'), false);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForURL(/emailOffset=25/);
  await page.waitForFunction(() => document.querySelectorAll('.email-table tbody tr').length === 3);
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.email-table tbody tr').length === 25);
  for (const label of ['Created', 'Recipient', 'Subject', 'Type', 'Delivery']) {
    const request = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/emails'));
    const button = page.getByRole('button', { name: new RegExp(`Sort by ${label}`) });
    await button.click();
    const query = new URL((await request).url()).searchParams;
    assert.equal(query.get('sort'), ({ Created: 'createdAt', Recipient: 'recipient', Subject: 'subject', Type: 'type', Delivery: 'delivery' })[label]);
    assert.equal(query.get('direction'), 'ascending');
    assert.equal(await button.locator('xpath=ancestor::th').getAttribute('aria-sort'), 'ascending');
  }
  const selectEmailFilter = async (label, value) => {
    const field = page.locator('.email-filters .multi-filter').filter({ has: page.locator('.filter-label', { hasText: label }) });
    await field.locator('summary').click();
    await field.getByRole('checkbox', { name: value, exact: true }).check();
    await field.locator('summary').press('Escape');
  };
  await page.getByRole('searchbox', { name: 'Search emails' }).fill('casey');
  await selectEmailFilter('Type', 'Report update');
  await selectEmailFilter('Delivery', 'Sent');
  await page.getByLabel('From', { exact: true }).fill('2026-09-20');
  await page.getByLabel('Through', { exact: true }).fill('2026-09-20');
  const combinedRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/emails'));
  await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
  await page.waitForURL(/emailSearch=casey/);
  const combinedQuery = new URL((await combinedRequest).url()).searchParams;
  assert.deepEqual(combinedQuery.getAll('type'), ['report-update']);
  assert.deepEqual(combinedQuery.getAll('delivery'), ['sent']);
  assert.equal(new Date(combinedQuery.get('from')).getHours(), 0);
  assert.equal(new Date(combinedQuery.get('to')).getHours(), 23);
  await page.getByRole('button', { name: 'Read email: Bug report updated' }).waitFor();
  assert.equal(await page.locator('.email-table tbody tr').count(), 1);
  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll('.email-table tbody tr').length === 25);
  await page.goForward();
  await page.getByRole('button', { name: 'Read email: Bug report updated' }).waitFor();
  await page.getByRole('button', { name: 'Read email: Bug report updated' }).click();
  const emailDialog = page.getByRole('dialog', { name: 'Email details' });
  await emailDialog.getByText('The report is now in progress.', { exact: false }).waitFor();
  assert.match(await emailDialog.innerText(), /casey@example\.test/);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('dialog').evaluate(element => element.open), false);

  await page.reload();
  await page.getByRole('heading', { name: 'Email log', exact: true }).waitFor();
  assert.equal(await page.getByRole('searchbox', { name: 'Search emails' }).inputValue(), 'casey');
  assert.equal(await page.getByLabel('From', { exact: true }).inputValue(), '2026-09-20');
  assert.equal(await page.getByLabel('Through', { exact: true }).inputValue(), '2026-09-20');
  assert.equal(await page.locator('.email-filters .filter-count').count(), 2);
  assert.ok(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('bugreporter:filters:v1:'))));
  for (const label of ['Type', 'Delivery']) {
    const field = page.locator('.email-filters .multi-filter').filter({ has: page.locator('.filter-label', { hasText: label }) });
    await field.locator('summary').click();
    await field.getByRole('button', { name: 'Clear', exact: true }).click();
  }
  await page.getByRole('searchbox', { name: 'Search emails' }).fill('');
  await page.getByLabel('From', { exact: true }).fill('');
  await page.getByLabel('Through', { exact: true }).fill('');
  const emptyRequest = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/emails'));
  await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
  const emptyQuery = new URL((await emptyRequest).url()).searchParams;
  assert.deepEqual(emptyQuery.getAll('type'), []);
  assert.deepEqual(emptyQuery.getAll('delivery'), []);
  assert.equal(emptyQuery.has('from'), false);
  assert.equal(emptyQuery.has('to'), false);
  await page.waitForFunction(() => document.querySelectorAll('.email-table tbody tr').length === 25);
  await page.getByRole('searchbox', { name: 'Search emails' }).fill('empty-state');
  await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
  await page.locator('main [role="status"]', { hasText: 'Loading…' }).waitFor();
  await page.getByText('No emails match this view.', { exact: true }).waitFor();
  assert.equal(await page.locator('.email-table tbody tr').count(), 0);
  await page.getByRole('searchbox', { name: 'Search emails' }).fill('');
  await page.getByRole('button', { name: 'Apply filters', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.email-table tbody tr').length === 25);
  await page.setViewportSize({ width: 720, height: 450 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: 'Northline', exact: true }).click();
  await page.getByRole('dialog', { name: 'Choose a project' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('.email-filters .multi-filter summary').first().click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('.email-filters .multi-filter summary').first().press('Escape');
  await page.getByRole('button', { name: 'Northline', exact: true }).click();
  await page.getByRole('dialog', { name: 'Choose a project' }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press('Escape');

  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
  await page.goto(origin + '/?projectId=project-a&view=emails');
  await page.getByRole('heading', { name: 'My reports', exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Email log', exact: true }).count(), 0);
  assert.equal(new URL(page.url()).searchParams.get('view'), null);
  assert.deepEqual(errors, []);
  console.log('PASS: selected project semantics, project search and switching, internal email log, pagination, all-column sorting, combined filters, loading and empty states, history/reload persistence, email details, modal keyboard behavior, 200% effective zoom, mobile layout, and collaborator restriction. Synthetic email data only.');
} finally {
  await browser.close();
  await new Promise(resolveClose => server.close(resolveClose));
  service.close();
  rmSync(directory, { recursive: true, force: true });
}
