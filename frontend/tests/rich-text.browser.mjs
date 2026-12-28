import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4335', directory = mkdtempSync(join(tmpdir(), 'reporter-rich-text-'));
const evidence = resolve('output/rich-text-browser'); mkdirSync(evidence, { recursive: true });
const mail = [];
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send(message) { mail.push(message); } } });
const server = service.app.listen(4335, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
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
async function open(identityId, viewport, query = '') {
  const context = await browser.newContext({ viewport });
  await context.request.post(origin + '/api/dev/login', { data: { identityId } });
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(`${origin}/?projectId=project-a&reportId=${report.id}${query}`);
  await page.getByRole('region', { name: 'Comments' }).getByRole('button', { name: 'Oldest first' }).waitFor();
  return { context, page, errors };
}
// Pastes plain text the way a clipboard holding Markdown does.
// Lets the editor finish applying typed text before keys move the selection, as a person would.
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
// Clicks into an editor once its own autofocus, which runs a frame or two after it opens, is done.
const focusEditor = async locator => {
  await locator.waitFor();
  await locator.evaluate(() => new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  await locator.click();
};
const paste = (locator, text) => locator.evaluate((element, value) => {
  const data = new DataTransfer(); data.setData('text/plain', value);
  element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
}, text);

const project = '/api/projects/project-a';
const member = await api('member-a'), tester = await api('collaborator-a');
const { report } = await tester.call(project + '/dashboard-reports', { clientReportId: 'rich-text', description: 'Export button does nothing (synthetic)' });
const path = `${project}/reports/${report.id}`, version = async () => (await member.call(path, undefined, 'GET')).report.version;
// Comments written before the editor, in Markdown and in plain text.
await member.call(path + '/updates', { requestId: randomUUID(), version: await version(), comment: '**Fixed** in *2.4*:\n\n- Export\n- Import\n\nSee [release notes](https://example.com/notes).' });
await tester.call(path + '/additions', { requestId: randomUUID(), text: '> Which browser are you using?\n\nChrome 141\nWindows 11\n\n```\nTypeError: x is undefined\n```' });
await tester.call(path + '/additions', { requestId: randomUUID(), text: 'The <div> tag & <script>alert(1)</script> stay text. ![pixel](https://example.com/p.png) [bad](javascript:alert(1))' });
await member.call(path + '/comments', { body: 'Internal *note* with `code`.' });
const publicComment = (page, index) => page.locator('.thread .public-comment').nth(index);
try {
  for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['portrait', { width: 390, height: 844 }]]) {
    const { context, page, errors } = await open('member-a', viewport);
    // Receipt first, then the seeded comments, oldest first.
    const update = publicComment(page, 1);
    assert.equal(await update.locator('strong').innerText(), 'Fixed');
    assert.equal(await update.locator('em').innerText(), '2.4');
    assert.deepEqual(await update.locator('li').allInnerTexts(), ['Export', 'Import']);
    const notes = update.getByRole('link', { name: 'release notes' });
    assert.equal(await notes.getAttribute('href'), 'https://example.com/notes');
    assert.equal(await notes.getAttribute('target'), '_blank');
    assert.equal(await notes.getAttribute('rel'), 'noopener noreferrer');
    const addition = publicComment(page, 2);
    assert.equal(await addition.locator('blockquote').innerText(), 'Which browser are you using?');
    assert.equal(await addition.locator(':scope > p').first().innerText(), 'Chrome 141\nWindows 11', 'single line breaks stay');
    assert.equal(await addition.locator('pre code').innerText(), 'TypeError: x is undefined\n');
    const unsafe = publicComment(page, 3);
    assert.match(await unsafe.innerText(), /The <div> tag & <script>alert\(1\)<\/script> stay text\./);
    assert.equal(await page.locator('.thread script, .thread img').count(), 0);
    // An image becomes a link to it, so nothing loads; the script link is not linked.
    assert.deepEqual(await unsafe.locator('a').evaluateAll(links => links.map(a => a.getAttribute('href'))), ['https://example.com/p.png']);
    assert.equal(await overflow(page), false, label + ' formatted thread overflows');
    await page.screenshot({ path: join(evidence, `public-${label}.png`), fullPage: true });

    // Internal comments use the same formatting and the same editor.
    const comments = page.getByRole('region', { name: 'Comments' });
    await comments.getByRole('button', { name: /^Internal · / }).click();
    assert.equal(await page.locator('.internal-comment em').first().innerText(), 'note');
    assert.equal(await page.locator('.internal-comment code').first().innerText(), 'code');
    const editor = page.getByRole('textbox', { name: 'Add an internal comment' });
    await editor.waitFor();
    // The toolbar is reachable by keyboard and each icon names itself on focus.
    await editor.focus(); await page.keyboard.press('Shift+Tab');
    const link = page.getByRole('button', { name: 'Link', exact: true });
    assert.ok(await link.evaluate(button => button === document.activeElement));
    assert.ok(await link.locator('.control-tooltip').isVisible(), 'tooltip shows on focus');
    await focusEditor(editor);
    await page.getByRole('button', { name: 'Bold', exact: true }).click();
    await page.keyboard.type('Bold');
    await page.getByRole('button', { name: 'Bold', exact: true }).click();
    await page.locator('.format-tools button[aria-label="Bold"][aria-pressed="false"]').waitFor({ timeout: 3000 });
    await page.keyboard.type(` start ${label}`);
    await page.keyboard.press('Enter');
    // Markdown typed into the editor formats as you go.
    await page.keyboard.type('- a < b & 2 * 3');
    await page.keyboard.press('Enter');
    await page.keyboard.type('`npm test` passes');
    assert.equal(await editor.locator('ul li').count(), 2);
    await page.screenshot({ path: join(evidence, `internal-editor-${label}.png`), fullPage: true });
    await page.getByRole('button', { name: 'Add comment', exact: true }).click();
    await page.getByText('Internal comment added.').waitFor();
    const saved = (await member.call(path, undefined, 'GET')).report.comments.at(-1).body;
    assert.equal(saved, `**Bold** start ${label}\n\n- a \\< b \\& 2 \\* 3\n- \`npm test\` passes`);
    const posted = page.locator('.internal-comment').last();
    assert.equal(await posted.locator('strong').innerText(), 'Bold');
    assert.deepEqual(await posted.locator('li').allInnerTexts(), ['a < b & 2 * 3', 'npm test passes']);
    assert.equal((await editor.innerText()).trim(), '', 'editor clears after sending');

    // The server limit counts Markdown; the form says so before sending.
    await paste(editor, 'x'.repeat(20001));
    await page.getByText(/Too long by 1 characters/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Add comment', exact: true }).isEnabled(), false);
    await editor.focus(); await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.press('Backspace');
    await page.locator('.thread form button.primary:enabled').waitFor({ timeout: 3000 });
    await editor.press('ControlOrMeta+a'); await editor.press('Delete');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // A customer-facing update with a link and pasted Markdown, as emailed to the reporter.
  {
    const { context, page, errors } = await open('member-a', { width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Send update', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const editor = dialog.getByRole('textbox', { name: 'Customer-facing message' });
    await focusEditor(editor);
    await page.keyboard.type('See docs');
    await settle(page);
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForFunction(() => getSelection().toString() === 'docs', null, { timeout: 3000 });
    await dialog.getByRole('button', { name: 'Link', exact: true }).click();
    await dialog.getByLabel('Link address').fill('example.com/help');
    // Enter applies the link and does not send the update.
    await dialog.getByLabel('Link address').press('Enter');
    assert.equal(await dialog.getByLabel('Link address').count(), 0);
    assert.ok(await dialog.isVisible());
    assert.equal(await editor.getByRole('link', { name: 'docs' }).getAttribute('href'), 'https://example.com/help');
    assert.ok(await editor.evaluate(element => element === document.activeElement), 'focus returns to the editor');
    await page.keyboard.press('Enter');
    await paste(editor, '**Steps**\n\n1. Open Export\n2. Choose CSV');
    assert.equal(await editor.locator('ol li').count(), 2);
    await page.screenshot({ path: join(evidence, 'update-dialog-desktop.png') });
    await dialog.getByRole('button', { name: 'Send update', exact: true }).click();
    await page.getByText('Update saved. Reporter email queued.').waitFor();
    // The email carries the Markdown; Odin formats it.
    const comment = 'See [docs](https://example.com/help)\n\n**Steps**\n\n1. Open Export\n2. Choose CSV';
    assert.equal((await member.call(path, undefined, 'GET')).report.updates.at(-1).comment, comment);
    await service.resumeMail();
    assert.ok(mail.some(message => message.comment === comment), 'the update email carries the Markdown');
    await page.locator('.thread .public-comment').last().getByRole('link', { name: 'docs' }).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Text the editor cannot format is kept as typed, and nothing in code or links is changed.
  {
    const { context, page, errors } = await open('member-a', { width: 1440, height: 900 });
    await page.getByRole('region', { name: 'Comments' }).getByRole('button', { name: /^Internal · / }).click();
    const editor = page.getByRole('textbox', { name: 'Add an internal comment' });
    await focusEditor(editor);
    await paste(editor, '| A | B |\n|---|---|\n| 1 | 2 |');
    await page.keyboard.press('Enter');
    await paste(editor, 'Kept <div>as typed</div>');
    await page.keyboard.press('Enter');
    await page.keyboard.type('docs');
    await settle(page);
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForFunction(() => getSelection().toString() === 'docs', null, { timeout: 3000 });
    await page.getByRole('button', { name: 'Link', exact: true }).click();
    await page.getByLabel('Link address').fill('https://example.com/a b');
    await page.getByLabel('Link address').press('Enter');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Code block', exact: true }).click();
    await paste(editor, 'a\u00a0b');
    await page.getByRole('button', { name: 'Add comment', exact: true }).click();
    await page.getByText('Internal comment added.').waitFor();
    const body = (await member.call(path, undefined, 'GET')).report.comments.at(-1).body;
    assert.match(body, /\| A \| B \|/);
    assert.match(body, /\| 1 \| 2 \|/);
    assert.match(body, /Kept \\<div\\>as typed\\<\/div\\>/);
    assert.match(body, /\[docs\]\(https:\/\/example\.com\/a%20b\)/);
    assert.match(body, /```\na\u00a0b\n```/, 'a non-breaking space in code is kept');
    const posted = page.locator('.internal-comment').last();
    assert.match(await posted.innerText(), /Kept <div>as typed<\/div>/);
    assert.match(await posted.innerText(), /1[\s|]+2/);
    assert.equal(await posted.getByRole('link', { name: 'docs' }).getAttribute('href'), 'https://example.com/a%20b');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Numbered lines and a code block that shows a fence survive the draft being reopened, and a
  // lost response is retried with the same text instead of conflicting with the saved update.
  {
    const { context, page, errors } = await open('member-a', { width: 1440, height: 900 });
    await page.getByRole('button', { name: 'Send update', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const editor = dialog.getByRole('textbox', { name: 'Customer-facing message' });
    await focusEditor(editor);
    await paste(editor, '<div>Responses</div>\n404. Not Found\n500. Internal Server Error\n\nRun this:\n\n````\nbefore\n```\nafter\n````');
    await editor.press('Escape');
    await page.getByRole('button', { name: 'Send update', exact: true }).click();
    assert.equal(await editor.locator('pre').count(), 1);
    let dropped = false;
    await page.route('**/updates', async route => {
      if (dropped || route.request().method() !== 'POST') return route.continue();
      dropped = true; await route.fetch(); await route.abort();
    });
    await dialog.getByRole('button', { name: 'Send update', exact: true }).click();
    await dialog.getByRole('alert').waitFor();
    await dialog.getByRole('button', { name: 'Send update', exact: true }).click();
    await page.getByText('Update saved. Reporter email queued.').waitFor();
    const sent = (await member.call(path, undefined, 'GET')).report.updates.filter(item => item.comment.includes('before'));
    assert.deepEqual(sent.map(item => item.comment), ['\\<div\\>Responses\\</div\\>\\\n404\\. Not Found\\\n500\\. Internal Server Error\n\nRun this:\n\n````\nbefore\n```\nafter\n````']);
    assert.match(await page.locator('.thread .public-comment').last().innerText(), /^<div>Responses<\/div>\n404. Not Found\n500. Internal Server Error/);
    assert.equal(await page.locator('.thread .public-comment pre code').last().innerText(), 'before\n```\nafter\n');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Inline code pasted as HTML keeps its spaces, in the editor, the stored Markdown, and the
  // comment; bold italic inside a word keeps both.
  {
    const { context, page, errors } = await open('member-a', { width: 1440, height: 900 });
    await page.getByRole('region', { name: 'Comments' }).getByRole('button', { name: /^Internal · / }).click();
    const editor = page.getByRole('textbox', { name: 'Add an internal comment' });
    await focusEditor(editor);
    await editor.evaluate(element => {
      const data = new DataTransfer();
      data.setData('text/html', '<p>x <code>a  b</code> y</p>');
      data.setData('text/plain', 'x a  b y');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    assert.equal(await editor.locator('code').innerText(), 'a  b');
    await page.keyboard.press('Enter');
    await paste(editor, 'a***b***c');
    await page.getByRole('button', { name: 'Add comment', exact: true }).click();
    await page.getByText('Internal comment added.').waitFor();
    assert.equal((await member.call(path, undefined, 'GET')).report.comments.at(-1).body, 'x `a  b` y\n\na***b***c');
    const posted = page.locator('.internal-comment').last();
    assert.equal(await posted.locator('code').innerText(), 'a  b');
    assert.equal(await posted.locator('em strong, strong em').innerText(), 'b');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Formatting Markdown has no form for never costs text: everything typed is saved, inline code
  // keeps the bold around it, and strikethrough on a full stop after a letter adds no tildes.
  {
    const { context, page, errors } = await open('member-a', { width: 1440, height: 900 });
    await page.getByRole('region', { name: 'Comments' }).getByRole('button', { name: /^Internal · / }).click();
    const editor = page.getByRole('textbox', { name: 'Add an internal comment' });
    await focusEditor(editor);
    await paste(editor, 'prefix');
    await page.keyboard.press('Enter');
    await paste(editor, '_a_***!***');
    await page.keyboard.press('Enter');
    await paste(editor, '**before `code` after**');
    await page.keyboard.press('Enter');
    await editor.evaluate(element => {
      const data = new DataTransfer();
      data.setData('text/html', '<p>x<s>.</s></p>');
      data.setData('text/plain', 'x.');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    // A pasted table keeps a line per row, with its cells apart.
    await page.keyboard.press('Enter');
    await editor.evaluate(element => {
      const data = new DataTransfer();
      data.setData('text/html', '<table><tr><th>Browser</th><th>Result</th></tr><tr><td>Chrome</td><td>Fails</td></tr></table>');
      data.setData('text/plain', 'Browser\tResult\nChrome\tFails');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.getByRole('button', { name: 'Add comment', exact: true }).click();
    await page.getByText('Internal comment added.').waitFor();
    const body = (await member.call(path, undefined, 'GET')).report.comments.at(-1).body;
    const lines = body.split('\n\n');
    assert.equal(lines[0], 'prefix');
    assert.equal(lines[1].replace(/[*_]/g, ''), 'a!', body);
    assert.equal(lines[2], '**before `code` after**');
    assert.equal(lines[3], 'x.');
    assert.deepEqual(lines.slice(4), ['Browser | Result', 'Chrome | Fails'], body);
    const posted = page.locator('.internal-comment').last();
    assert.equal(await posted.locator('strong code').innerText(), 'code');
    assert.doesNotMatch(await posted.innerText(), /~/);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Removing a link leaves the cursor after its text, so typing does not replace it.
  {
    const { context, page, errors } = await open('member-a', { width: 1440, height: 900 });
    await page.getByRole('region', { name: 'Comments' }).getByRole('button', { name: /^Internal · / }).click();
    const editor = page.getByRole('textbox', { name: 'Add an internal comment' });
    await focusEditor(editor);
    await paste(editor, 'See [docs](https://example.com/docs)');
    await editor.getByRole('link', { name: 'docs' }).click();
    await page.getByRole('button', { name: 'Link', exact: true }).click();
    await page.getByRole('button', { name: 'Remove link' }).click();
    await page.keyboard.type('Z');
    assert.equal(await editor.innerText(), 'See docsZ');
    assert.equal(await editor.getByRole('link').count(), 0);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // The reporter's editor: pasted Markdown, Escape keeps the draft, mobile layout.
  {
    const { context, page, errors } = await open('collaborator-a', { width: 390, height: 844 });
    await page.getByRole('button', { name: 'Add information' }).click();
    const dialog = page.getByRole('dialog');
    const editor = dialog.getByRole('textbox', { name: /What else should the team know/ });
    await focusEditor(editor);
    await paste(editor, 'Also fails on **Edge**:\n\n> Download blocked\n\n```\nNetworkError\n```');
    assert.equal(await editor.locator('blockquote').count(), 1);
    assert.equal(await editor.locator('pre').count(), 1);
    assert.equal(await overflow(page), false, 'reporter dialog overflows');
    await page.screenshot({ path: join(evidence, 'addition-dialog-portrait.png') });
    await editor.press('Escape');
    assert.equal(await dialog.isVisible(), false, 'Escape closes the dialog');
    await page.getByRole('button', { name: 'Add information' }).click();
    assert.match(await editor.innerText(), /Also fails on Edge/);
    await dialog.getByRole('button', { name: 'Add to report' }).click();
    await page.getByText('Information added to the report.').waitFor();
    const added = (await tester.call(path, undefined, 'GET')).report.additions.at(-1).text;
    assert.equal(added, 'Also fails on **Edge**:\n\n> Download blocked\n\n```\nNetworkError\n```');
    const shown = page.locator('.thread .public-comment').last();
    assert.equal(await shown.locator('strong').innerText(), 'Edge');
    assert.equal(await shown.locator('blockquote').innerText(), 'Download blocked');
    assert.equal(await overflow(page), false, 'reporter thread overflows');
    await page.screenshot({ path: join(evidence, 'reporter-thread-portrait.png'), fullPage: true });
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('PASS: Markdown comments render formatted with safe links and no HTML, scripts or images; toolbar, typed Markdown, links, pasted Markdown, limit and Escape in the editor; desktop and portrait. Synthetic data only.');
} finally {
  await browser.close(); server.close(); service.close();
  rmSync(directory, { recursive: true, force: true });
}
