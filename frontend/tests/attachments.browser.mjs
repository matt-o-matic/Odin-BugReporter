import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4329', directory = mkdtempSync(join(tmpdir(), 'reporter-attachments-'));
const evidence = resolve('output/attachments-browser'); mkdirSync(evidence, { recursive: true });
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} }, odinTicketSync: true });
const server = service.app.listen(4329, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const pdf = { name: 'billing-export-steps-with-a-long-descriptive-file-name.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') };
const png = { name: 'error.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=', 'base64') };
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
try {
  for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['portrait', { width: 390, height: 844 }], ['zoom-200', { width: 720, height: 450 }]]) {
    const context = await browser.newContext({ viewport });
    await context.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
    const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(origin + '/?projectId=project-a');
    await page.getByRole('button', { name: 'New bug' }).click();
    const dialog = page.getByRole('dialog', { name: 'New bug' });
    const description = dialog.getByRole('textbox', { name: 'What went wrong?' });
    assert.match(await description.getAttribute('placeholder'), /steps to reproduce/);
    assert.equal(await dialog.getByRole('button', { name: 'Create bug' }).isEnabled(), false);
    await description.fill('Billing export fails\n1. Open Billing\n2. Choose Export\nExpected a CSV; saw an error.');
    await dialog.locator('input[type=file]').setInputFiles([pdf, png]);
    await dialog.getByText('2 files').waitFor();
    await dialog.locator('input[type=file]').setInputFiles([{ name: 'vector.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') }]);
    await dialog.getByText('vector.svg is not a supported PDF, Word, Excel (.xlsx), PowerPoint (.pptx), or image file.').waitFor();
    assert.equal(await dialog.locator('.attachment-list li').count(), 2);
    assert.equal(await overflow(page), false, label + ' dialog overflows');
    assert.ok(await dialog.evaluate(d => d.getBoundingClientRect().width <= innerWidth), label + ' dialog wider than viewport');
    await page.screenshot({ path: join(evidence, `new-bug-${label}.png`) });
    // Escape keeps the draft for the next open.
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'New bug' }).click();
    assert.match(await description.inputValue(), /Billing export fails/);
    await dialog.getByRole('button', { name: 'Remove error.png' }).click();
    await dialog.getByRole('button', { name: 'Create bug' }).click();
    await page.getByText('Bug created.').waitFor();
    const attachments = page.getByRole('region', { name: 'Attachments' });
    assert.equal(await attachments.getByRole('listitem').count(), 1);
    await page.getByText('This bug was created in Bug Reporter, so it has no screenshot or console capture.').waitFor();
    const href = await attachments.getByRole('link', { name: `Download ${pdf.name}` }).getAttribute('href');
    const download = await context.request.get(origin + href);
    assert.equal(download.status(), 200);
    assert.deepEqual(Buffer.from(await download.body()), pdf.buffer);
    assert.equal(await overflow(page), false, label + ' detail overflows');
    await page.screenshot({ path: join(evidence, `bug-detail-${label}.png`), fullPage: true });
    await page.goBack(); await page.goForward();
    await attachments.getByRole('listitem').first().waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  }
  {
    // An unsent draft must not reach the next person who signs in without a reload.
    const shared = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await shared.request.post(origin + '/api/dev/login', { data: { identityId: 'collaborator-a' } });
    const page = await shared.newPage();
    await page.goto(origin + '/?projectId=project-a');
    await page.getByRole('button', { name: 'New bug' }).click();
    await page.getByRole('dialog', { name: 'New bug' }).getByRole('textbox', { name: 'What went wrong?' }).fill('Private draft from Casey');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByText('Local synthetic test identities').click();
    await page.getByRole('button', { name: 'collaborator-b' }).click();
    await page.getByRole('button', { name: 'New bug' }).click();
    assert.equal(await page.getByRole('dialog', { name: 'New bug' }).getByRole('textbox', { name: 'What went wrong?' }).inputValue(), '');
    await shared.close();
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const page = await context.newPage();
  await page.goto(origin + '/?projectId=project-a');
  await page.locator('.report-link').first().click();
  await page.getByRole('heading', { name: 'Odin ticket' }).waitFor();
  await service.resumeOdin();
  await page.reload();
  await page.getByRole('link', { name: 'Open project tickets in Odin' }).waitFor();
  await page.screenshot({ path: join(evidence, 'bug-detail-internal.png'), fullPage: true });
  await context.close();
  console.log(JSON.stringify({ viewports: ['1440x900', '390x844', '720x450 (200% of 1440x900)'], result: 'passed' }));
} finally { await browser.close(); server.close(); service.close(); rmSync(directory, { recursive: true, force: true }); }
