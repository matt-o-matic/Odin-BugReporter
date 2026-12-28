import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { createApp } from '../backend/src/app.js';
import { fixtureAdapter } from '../backend/src/fixtures.js';
// AC-16: content edit mode end to end. A reporter signs in through the widget's popup, turns on Edit mode once,
// edits two pages of the synthetic marketing fixture, and sends once, with the second page's acknowledgement lost
// once. The real backend, SQLite, widget build, and dashboard build run locally with the fixture adapter.
// Usage: node tools/content-acceptance.mjs, with ACCEPT_BROWSER=chrome (default), msedge, or webkit.
const { chromium, webkit } = createRequire(new URL('../widget/package.json', import.meta.url))('playwright');
const channel = process.env.ACCEPT_BROWSER || 'chrome', apple = channel === 'webkit', MOD = apple ? 'Meta' : 'Control';
const root = fileURLToPath(new URL('../', import.meta.url));
const service = 'http://127.0.0.1:4360', site = 'http://127.0.0.1:4361', reportsUrl = `${service}/api/projects/project-a/reports`;
const KEY = `bugreporter:${service}:project-a:site-marketing`, CONTENT = `${KEY}:content`;
const directory = join(root, `output/playwright/content-acceptance/${channel}`), shot = name => join(directory, name);
await mkdir(directory, { recursive: true });
const ORIGINAL_HEADING = 'Cloud tools for growing teams', HEADING = 'Cloud tools for teams of every size';
const ORIGINAL_TITLE = 'Northwind Cloud · Cloud tools for growing teams', TITLE = 'Northwind Cloud · Tools for every team';
const ORIGINAL_ANSWER = 'Data is stored in two data centers in the region you choose.', ANSWER = 'Data is stored in the region you choose, with a copy in a second data center.';

// The marketing fixture, with its widget tag pointed at the local service and a site version this run controls.
const fixture = { version: '2026.10.26.1', replace: [] };
const types = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml' };
const host = createServer(async (req, res) => {
  const path = new URL(req.url, site).pathname;
  const name = path === '/' ? 'index.html' : /^\/[a-z-]+\/$/.test(path) ? `${path.slice(1, -1)}.html` : path.slice(1);
  if (name.includes('..')) { res.statusCode = 404; return res.end(); }
  try {
    let data = await readFile(join(root, 'fixtures/marketing', name));
    const ext = name.split('.').pop();
    if (ext === 'html') {
      const tag = /<script defer src="\/widget\.js"[^>]*><\/script>/;
      let text = data.toString();
      // Pages that load the widget must keep the tag this runner rewrites. The map frame loads no widget.
      if (text.includes('/widget.js') && !tag.test(text)) { res.statusCode = 500; return res.end(`The widget tag in fixtures/marketing/${name} changed; update this runner.`); }
      text = text.replace(tag, `<script defer src="${service}/widget.js" data-service="${service}" data-project="project-a" data-site="site-marketing" data-version="${fixture.version}"></script>`);
      for (const [from, to] of fixture.replace) text = text.replace(from, to);
      data = text;
    }
    res.setHeader('Content-Type', types[ext] || 'application/octet-stream'); res.setHeader('Cache-Control', 'no-store'); res.end(data);
  } catch { res.statusCode = 404; res.end(); }
});
host.listen(4361, '127.0.0.1');
await new Promise(done => host.once('listening', done));

// The real service, with the fixture identities and an empty SQLite store in a temporary directory.
const temp = mkdtempSync(join(tmpdir(), 'reporter-content-acceptance-'));
const adapter = fixtureAdapter();
// The fixture project allows the marketing origin, as a project admin would add it under Websites.
adapter.projects.saveSite('project-a', { id: 'site-marketing', origin: site });
// Page text editing is off by default; this marketing website has it on.
adapter.projects.setSiteEditing('project-a', 'site-marketing', true);
const reporter = createApp({ directory: temp, fixture: true, adapter, origin: service, frontendDirectory: join(root, 'frontend/dist'), widgetPath: join(root, 'widget/dist/widget.js'), mailer: { async send() {} }, mcp: { clientRedirectOrigins: [] } });
const server = reporter.app.listen(4360, '127.0.0.1');
await new Promise(done => server.once('listening', done));

const browser = await (apple ? webkit : chromium).launch({ headless: true, ...(apple ? {} : { channel }) });
const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
// Playwright does not pierce closed shadow roots. Open only the reporter's root, as widget/test/content-check.mjs does.
await context.addInitScript(() => { const attach = Element.prototype.attachShadow; Element.prototype.attachShadow = function(options) { return attach.call(this, this.hasAttribute('data-bugreporter') ? { ...options, mode: 'open' } : options); }; });
const errors = [];
context.on('page', p => p.on('pageerror', e => errors.push(`${p.url()}: ${e.message}`)));
let checks = 0;
const check = (value, label) => { assert.ok(value, label); checks++; console.log(`PASS ${label}`); };
const until = async (fn, ms = 8000, label = String(fn)) => { const start = Date.now(); for (;;) { let value; try { value = await fn(); } catch {} if (value) return value; if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`); await new Promise(r => setTimeout(r, 50)); } };

// Widget helpers, as in widget/test/content-check.mjs.
const waitMode = (page, m) => page.locator(`[data-bugreporter] [data-mode="${m}"][aria-pressed="true"]`).waitFor();
async function mode(page, m) { await page.locator(`[data-bugreporter] [data-mode="${m}"]`).click(); await waitMode(page, m); }
const status = page => page.locator('[data-bugreporter] .content-status').textContent();
const draft = page => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), CONTENT);
const pageDraft = async (page, path) => (await draft(page))?.pages?.[site + path.replace(/\/+$/, '')];
const text = (page, selector) => page.evaluate(s => document.querySelector(s)?.textContent.replace(/\s+/g, ' ').trim(), selector);
const editable = page => page.evaluate(() => [...document.querySelectorAll('[contenteditable]')].map(el => el.localName + (el.id ? '#' + el.id : '')));
const attr = page => page.evaluate(() => document.documentElement.getAttribute('data-bugreporter-editing'));
const shows = async (page, h1, title) => await text(page, 'h1') === h1 && await page.title() === title;
// The caret is in an element: select its text, type the new wording, and commit with Enter.
async function retype(page, value) { await page.keyboard.press('Control+A'); await page.keyboard.type(value); await page.keyboard.press('Enter'); }
async function edit(page, selector, value) {
  await page.locator(selector).first().click();
  await until(() => page.evaluate(s => document.querySelector(s).closest('[contenteditable]'), selector), 3000, `editable ${selector}`);
  await retype(page, value);
}
const settleShots = (page, path) => until(async () => { const p = await pageDraft(page, path); return p && (p.captures || []).length >= 1 && p.shotAt && !(p.changedAt > p.shotAt) && !(await status(page)).includes('Updating'); }, 15000, `screenshots on ${path}`);
async function follow(page, link, path) { await Promise.all([page.waitForURL(site + path), page.locator('nav a', { hasText: link }).click({ modifiers: [MOD] })]); await waitMode(page, 'edit'); }
async function panel(page) { await page.locator('[data-bugreporter] [data-changes]').click(); const dialog = page.getByRole('dialog', { name: 'Page edits' }); await dialog.waitFor(); return dialog; }
// Turns on Edit mode from the launcher menu, signing in through the widget's popup when the site has no token.
// Keep turning editing on in this one helper: if page editing becomes a per-website setting, enable it here first.
async function turnOnEditMode(page) {
  const signedIn = await page.evaluate(k => Boolean(JSON.parse(localStorage.getItem(k) || '{}').token), KEY);
  await page.locator('[data-bugreporter] .launcher').click();
  await page.locator('[data-bugreporter] .reporter-menu:not([hidden])').waitFor();
  const popup = signedIn ? null : page.waitForEvent('popup');
  await page.getByRole('menuitem', { name: 'Edit page text', exact: true }).click();
  if (popup) {
    const signIn = await popup, closed = signIn.waitForEvent('close');
    await signIn.getByRole('button', { name: 'Connect website', exact: true }).click();
    await closed;
  }
  await waitMode(page, 'edit');
}

// Dashboard helpers, as in frontend/tests/content.browser.mjs.
const imageLoaded = async (page, part) => {
  await page.waitForFunction(p => (document.querySelector('.content-frame img')?.getAttribute('src') || '').includes(p), part);
  await page.locator('.content-frame img').evaluate(img => img.decode());
};
const highlight = page => page.evaluate(() => {
  const img = document.querySelector('.content-frame img'), box = document.querySelector('.edit-highlight');
  if (!box) return null;
  const i = img.getBoundingClientRect(), b = box.getBoundingClientRect(), scale = i.width / img.naturalWidth;
  return { x: (b.left - i.left) / scale, y: (b.top - i.top) / scale, w: b.width / scale, h: b.height / scale };
});
const near = (actual, expected) => Boolean(actual) && ['x', 'y', 'w', 'h'].every(key => Math.abs(actual[key] - expected[key]) <= 3);
// The outline color at the left and bottom edges of each box, and the number badge at its top-left corner:
// an orange fill with a white digit.
const boxPixels = (page, url, boxes) => page.evaluate(async ([url, boxes]) => {
  const bitmap = await createImageBitmap(await (await fetch(url)).blob()), canvas = document.createElement('canvas');
  canvas.width = bitmap.width; canvas.height = bitmap.height;
  const g = canvas.getContext('2d', { willReadFrequently: true }); g.drawImage(bitmap, 0, 0);
  const orange = (r, gr, b) => Math.abs(r - 0xdd) < 40 && Math.abs(gr - 0x60) < 40 && Math.abs(b - 0x25) < 40;
  const at = (x, y) => orange(...g.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3));
  return boxes.map(r => {
    const badge = g.getImageData(r.x, r.y >= 20 ? r.y - 20 : r.y, 18, 20).data;
    let fill = 0, white = 0;
    for (let i = 0; i < badge.length; i += 4) if (orange(badge[i], badge[i + 1], badge[i + 2])) fill++; else if (badge[i] > 225 && badge[i + 1] > 225 && badge[i + 2] > 225) white++;
    return { left: at(r.x + 1, r.y + r.h / 2), bottom: at(r.x + r.w / 2, r.y + r.h - 2), fill, white };
  });
}, [url, boxes]);

// Links an assistant for a person through registration, consent, and the token exchange, as tools/document-acceptance.mjs does.
async function link(identityId) {
  const redirectUri = 'http://127.0.0.1:9/callback', verifier = randomBytes(32).toString('base64url');
  const client = await (await fetch(service + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Synthetic assistant', redirect_uris: [redirectUri] }) })).json();
  const started = await fetch(service + '/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state: 's', scope: 'bugreporter', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: service + '/mcp' }), { redirect: 'manual' });
  const cookie = started.headers.get('set-cookie').split(';')[0];
  const form = await (await fetch(new URL(started.headers.get('location'), service), { headers: { Cookie: cookie } })).text();
  const field = name => form.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
  const decided = await fetch(service + '/oauth/consent', { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request: field('request'), formToken: field('formToken'), decision: 'allow', identityId }) });
  const code = new URL(decided.headers.get('location')).searchParams.get('code');
  const tokens = await (await fetch(service + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier }) })).json();
  let id = 0;
  return async (name, args) => {
    const response = await (await fetch(service + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens.access_token }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) })).json();
    assert.ok(response.result && !response.result.isError, JSON.stringify(response));
    return response.result.structuredContent;
  };
}
// The parts of an edit that must survive the trip from the widget to storage and back.
const essentials = edits => edits.map(e => [e.id, e.number, e.target, e.before, e.after, e.status, e.element?.selector ?? null, e.box?.capture ?? null]);

const page = await context.newPage();
page.setDefaultTimeout(15000);
try {
  // Sign in as one fixture identity. The widget's popup reuses this session, and the dashboard reads as it.
  check((await context.request.post(service + '/api/dev/login', { data: { identityId: 'member-a' } })).ok(), 'local API identity sign-in');
  await page.goto(site + '/');
  await page.locator('[data-bugreporter] .launcher').waitFor();
  check(await page.evaluate(() => document.querySelectorAll('h1 .w').length > 1), 'the fixture motion script splits the home heading into word spans');
  await turnOnEditMode(page);
  check((await draft(page)).mode === 'edit' && await attr(page) === 'edit' && await page.evaluate(k => Boolean(JSON.parse(localStorage.getItem(k)).token), KEY), 'Edit mode starts after the real popup sign-in handoff');

  // Home: a word-split heading, then the page title from the panel.
  const word = await page.locator('h1 .w').nth(1).boundingBox();
  await page.mouse.click(word.x + 2, word.y + word.height / 2);
  await until(async () => JSON.stringify(await editable(page)) === '["h1"]', 3000, 'heading editable');
  await retype(page, HEADING);
  const heading = (await pageDraft(page, '/')).edits.find(e => e.tag === 'h1');
  check(heading?.before === ORIGINAL_HEADING && heading.after === HEADING && heading.beforeHtml?.includes('class="w"') && await text(page, 'h1') === HEADING, 'clicking a word span edits the whole split heading, recording its source text and split markup');
  const details = await panel(page);
  await details.getByRole('button', { name: 'Page title and description' }).click();
  await details.locator('[data-detail="title"]').fill(TITLE);
  await details.locator('[data-detail="title"]').press('Tab');
  await details.getByRole('button', { name: 'Done' }).click();
  await until(async () => await page.title() === TITLE, 3000, 'title applied');
  const title = (await pageDraft(page, '/')).edits.find(e => e.target === 'title');
  check(title?.before === ORIGINAL_TITLE && title.after === TITLE, 'the page title is edited from the panel');
  await settleShots(page, '/');
  await page.screenshot({ path: shot('edited-home.png') });

  // FAQ, reached with Ctrl+click (⌘-click in WebKit): an answer revealed with Ctrl+click on its accordion button.
  await follow(page, 'FAQ', '/faq/');
  check(await attr(page) === 'edit' && await page.evaluate(() => !document.querySelector('main h1 .w')), `${MOD}+click on a link opens the FAQ in Edit mode without turning editing on again`);
  await page.locator('#q2').click({ modifiers: [MOD] });
  await page.locator('#a2').waitFor();
  check(await page.evaluate(() => hostCounts.accordion) === 1 && !(await editable(page)).length, `${MOD}+click on an accordion button runs the page's handler and reveals the answer`);
  await edit(page, '#a2 p', ANSWER);
  const answer = (await pageDraft(page, '/faq/'))?.edits[0];
  check(answer?.before === ORIGINAL_ANSWER && answer.after === ANSWER && answer.source?.['data-astro-source-file'] === 'src/pages/faq.astro', 'the revealed answer is edited in place, with its source hints');
  await settleShots(page, '/faq/');
  await page.screenshot({ path: shot('edited-faq.png') });
  await follow(page, 'Home', '/');
  await until(() => shows(page, HEADING, TITLE), 5000, 'home edits after returning');
  check(true, `${MOD}+click back to the home page keeps Edit mode and shows its edits`);

  // Preview, Original, Edit, and a reload.
  await mode(page, 'preview');
  check(await attr(page) === 'preview' && await shows(page, HEADING, TITLE), 'Preview shows the edits');
  await mode(page, 'original');
  check(!(await attr(page)) && await shows(page, ORIGINAL_HEADING, ORIGINAL_TITLE), 'Original shows the live text');
  await mode(page, 'edit');
  check(await attr(page) === 'edit' && await shows(page, HEADING, TITLE), 'the edits return in Edit');
  await page.reload(); await waitMode(page, 'edit');
  await until(() => shows(page, HEADING, TITLE), 5000, 'edits after reload');
  check(Object.values((await draft(page)).pages).flatMap(p => p.edits).length === 3, 'a reload keeps Edit mode and all three edits');

  // One review for both pages, then one send. The second page reaches the server, but its acknowledgement is lost once.
  await page.locator('[data-bugreporter] [data-send]').click();
  const review = page.getByRole('dialog', { name: 'Review changes' });
  await review.waitFor();
  const sections = review.locator('section.content-page');
  const listed = await sections.evaluateAll(list => list.map(s => [s.querySelector('.content-path').textContent, [...s.querySelectorAll('.content-list li')].map(li => `${li.querySelector('.number').textContent} ${li.querySelector('ins').textContent}`)]));
  check(isDeepStrictEqual(listed, [['/', [`1 ${TITLE}`, `2 ${HEADING}`]], ['/faq/', [`1 ${ANSWER}`]]]), `one review lists both pages with numbered edits (${JSON.stringify(listed)})`);
  const warnings = await sections.locator('.content-warning').allTextContents();
  check(!warnings.length && await sections.locator('img[data-shot]').count() === 2, `each page has a current boxed screenshot and no warnings (${JSON.stringify(warnings)})`);
  await page.screenshot({ path: shot('review.png') });
  const posts = [], responses = [];
  let lost = null;
  await page.route(reportsUrl, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posts.push(route.request().postDataJSON());
    if (posts.length !== 2) return route.continue();
    const response = await route.fetch();
    lost = { status: response.status(), body: await response.json() };
    return route.abort('failed');
  });
  page.on('response', r => { if (r.url() === reportsUrl && r.request().method() === 'POST') responses.push(r); });
  await review.getByRole('button', { name: 'Send changes' }).click();
  await review.getByText('1 of 2 pages were sent', { exact: false }).waitFor();
  const failed = await draft(page);
  check(lost?.status === 201 && failed.sending?.pages.join() === site + '/faq' && failed.pages[site].edits.every(e => e.sent) && failed.pages[site + '/faq'].edits.every(e => !e.sent), 'the home page is stored and marked Sent; the FAQ was stored, but the widget saw its request fail');
  check(await review.getByRole('button', { name: 'Retry', exact: true }).isVisible() && await review.getByRole('button', { name: 'Stop sending' }).isVisible() && await page.locator('[data-bugreporter] [data-mode="edit"]').isDisabled(), 'the review offers Retry and Stop sending, and editing is locked');
  await page.screenshot({ path: shot('send-failed.png') });
  const retried = page.waitForResponse(r => r.url() === reportsUrl && r.request().method() === 'POST');
  await review.getByRole('button', { name: 'Retry', exact: true }).click();
  const replay = await (await retried).json();
  const sent = page.getByRole('dialog', { name: 'Changes sent' });
  await sent.waitFor();
  check(posts.length === 3 && posts[2].clientReportId === posts[1].clientReportId && new Set(posts.map(b => b.changeSetId)).size === 1 && replay.replayed === true && replay.report.id === lost.body.report.id, 'Retry resends the FAQ with the same report ID, and the server replays the report it stored');
  const done = await draft(page), homeId = done.pages[site].edits[0].sent.reportId, faqId = done.pages[site + '/faq'].edits[0].sent.reportId;
  const stored = await (await context.request.get(`${reportsUrl}?kind=content`)).json();
  check(stored.total === 2 && stored.reports.length === 2 && isDeepStrictEqual(new Set(stored.reports.map(r => r.id)), new Set([homeId, faqId])) && (await context.request.get(`${reportsUrl}?kind=bug`).then(r => r.json())).total === 0, 'exactly two content reports exist after the failure and retry');
  const references = await sent.locator('li').allTextContents();
  check(references.length === 2 && references[0].includes(homeId) && references[1].includes(faqId), `one confirmation lists both references (${references.join(' | ')})`);
  check(!done.sending && done.mode === 'edit' && Object.values(done.pages).every(p => p.edits.every(e => e.sent?.version === fixture.version && e.sent.changeSetId === posts[0].changeSetId) && !p.captures.length), 'every edit is Sent with the site version and change set, and the mode is unchanged');
  await page.screenshot({ path: shot('sent.png') });
  await sent.getByRole('button', { name: 'Done' }).click();
  await page.unroute(reportsUrl);

  // The dashboard, as the same identity.
  const reports = { [homeId]: { name: 'home', body: posts[0], other: faqId }, [faqId]: { name: 'FAQ', body: posts[2], other: homeId } };
  const dash = await context.newPage();
  dash.setDefaultTimeout(15000);
  await dash.goto(`${service}/?projectId=project-a&kind=content`);
  await dash.waitForFunction(() => document.querySelectorAll('.report-link').length === 2);
  for (const [id, { name }] of Object.entries(reports)) check(await dash.locator('.report-link').filter({ hasText: id }).locator('.badge.content').count() === 1, `the inbox lists the ${name} report with its Content badge`);
  await dash.screenshot({ path: shot('dashboard-inbox.png'), fullPage: true });
  for (const [id, entry] of Object.entries(reports)) {
    const { name, body, other } = entry;
    const detail = entry.detail = (await (await context.request.get(`${reportsUrl}/${id}`)).json()).report;
    check(detail.kind === 'content' && detail.reporter?.id === 'member-a' && detail.changeSetId === body.changeSetId && detail.changeSet.map(r => r.id).join() === other, `${name}: stored as a content report from the signed-in identity, in one change set with the other page`);
    check(isDeepStrictEqual(essentials(detail.edits), essentials(body.edits)) && detail.captures.length === body.captures.length, `${name}: the stored edits match what the widget sent`);
    await dash.goto(`${service}/?projectId=project-a&reportId=${id}`);
    await dash.getByRole('heading', { name: 'Report details' }).waitFor();
    check(await dash.locator('.evidence > .row .badge.content').count() === 1, `${name}: the detail shows the Content badge`);
    const linked = dash.getByRole('region', { name: 'Sent with 1 other page' });
    check(await linked.getByRole('link').count() === 1 && (await linked.getByRole('link').getAttribute('href')).includes(`reportId=${other}`), `${name}: "Sent with 1 other page" links to the other report`);
    check((await dash.getByRole('group', { name: 'Report evidence' }).innerText()).trim() === `Changes · ${body.edits.length}`, `${name}: Changes · ${body.edits.length}`);
    // Each word diff must rebuild the edit's original and new text, and the numbers must match the widget's.
    const diffs = await dash.locator('.content-edits > li').evaluateAll(items => items.map(li => {
      let before = '', after = '';
      for (const node of li.querySelector('.content-diff').childNodes) {
        if (node.nodeType === 3) { before += node.data; after += node.data; } else if (node.localName === 'del') before += node.textContent; else if (node.localName === 'ins') after += node.textContent;
      }
      const tidy = value => value.replace(/\s+/g, ' ').trim();
      return { number: Number(li.querySelector('.edit-number').textContent), before: tidy(before), after: tidy(after), marked: li.querySelectorAll('.content-diff del').length > 0 && li.querySelectorAll('.content-diff ins').length > 0 };
    }));
    const expected = body.edits.map(e => ({ number: e.number, before: e.before, after: e.after, marked: true })).sort((a, b) => a.number - b.number);
    check(isDeepStrictEqual(diffs.sort((a, b) => a.number - b.number), expected), `${name}: numbered word diffs rebuild each edit's original and new text (${JSON.stringify(diffs)})`);
    // Before and after screenshots, each with a numbered box per boxed edit.
    const capture = detail.captures[0], boxed = detail.edits.filter(e => e.box?.capture === capture.id);
    check(detail.captures.length === 1 && boxed.length === body.edits.filter(e => e.target === 'text').length, `${name}: one capture holds a box for every text edit`);
    await imageLoaded(dash, `/content-images/${capture.id}/after`);
    for (const side of ['after', 'before']) {
      const pixels = await boxPixels(dash, capture[side].url, boxed.map(e => e.box[side]));
      check(pixels.every(p => p.left && p.bottom && p.fill >= 150 && p.white >= 3), `${name}: the ${side} screenshot has a numbered box at each edit (${JSON.stringify(pixels)})`);
      await writeFile(shot(`${name.toLowerCase()}-${side}.png`), await (await context.request.get(service + capture[side].url)).body());
    }
    // Selecting an edit highlights its box, on the after and the before image.
    const sides = dash.getByRole('group', { name: 'Before or after the changes' }), target = boxed[0];
    await dash.locator('.content-edits > li').filter({ has: dash.locator('.edit-number', { hasText: new RegExp(`^${target.number}$`) }) }).getByRole('button').click();
    await dash.locator('.edit-highlight').waitFor();
    const onAfter = await highlight(dash);
    check(near(onAfter, target.box.after), `${name}: selecting edit ${target.number} highlights its box on the after image (${JSON.stringify([onAfter, target.box.after])})`);
    await dash.screenshot({ path: shot(`dashboard-${name.toLowerCase()}-changes.png`), fullPage: true });
    await sides.getByRole('button', { name: 'Before' }).click();
    await imageLoaded(dash, `/content-images/${capture.id}/before`);
    const onBefore = await highlight(dash);
    check(near(onBefore, target.box.before), `${name}: the highlight follows to the before image (${JSON.stringify([onBefore, target.box.before])})`);
    await dash.screenshot({ path: shot(`dashboard-${name.toLowerCase()}-before.png`) });
  }
  await dash.close();

  // MCP get_report, for an assistant linked by the same person.
  const tool = await link('member-a');
  for (const [id, { name, body, other, detail }] of Object.entries(reports)) {
    const report = (await tool('get_report', { projectId: 'project-a', reportId: id })).report;
    check(report.kind === 'content' && report.changeSetId === body.changeSetId && report.changeSet.map(r => r.id).join() === other && isDeepStrictEqual(report.edits, detail.edits) && isDeepStrictEqual(essentials(report.edits), essentials(body.edits)), `${name}: MCP get_report returns the same edits and change set`);
  }

  // After sending, a reload still shows every edit, marked Sent with a link to its report.
  await page.bringToFront();
  await page.reload(); await waitMode(page, 'edit');
  await until(() => shows(page, HEADING, TITLE), 5000, 'sent edits after reload');
  const list = await panel(page);
  // Each change in the list is marked Sent; its details link to its report.
  const tags = [];
  for (const item of await list.locator('li[data-edit]').all()) { await item.locator('.content-pick').click(); const link = list.locator('.content-detail a.content-tag.sent'); tags.push([await link.textContent(), await link.getAttribute('href')]); }
  check(await list.locator('.content-index .content-tag.sent').count() === 3, 'the list marks all three edits Sent');
  const linksTo = id => tags.filter(([label, href]) => label === `Sent · ${id}` && href === `${service}/?projectId=project-a&reportId=${id}`).length;
  check(tags.length === 3 && linksTo(homeId) === 2 && linksTo(faqId) === 1 && !(await status(page)).includes('removed'), `after a reload the edits still show, each marked Sent with a link to its report (${JSON.stringify(tags)})`);
  await page.screenshot({ path: shot('sent-after-reload.png') });
  await list.getByRole('button', { name: 'Done' }).click();

  // A site update that ships the heading: only that edit is cleared.
  Object.assign(fixture, { version: '2026.10.26.2', replace: [[`<h1>${ORIGINAL_HEADING}</h1>`, `<h1>${HEADING}</h1>`]] });
  const served = await (await fetch(site + '/')).text();
  check(served.includes(`<h1>${HEADING}</h1>`) && served.includes(`data-version="${fixture.version}"`) && served.includes(`<title>${ORIGINAL_TITLE}</title>`), 'the fixture serves a new version whose HTML already has the new heading');
  await page.reload(); await waitMode(page, 'edit');
  await until(async () => (await status(page)).includes('1 sent change is now on the site and was removed from your edits.'), 6000, 'site update notice');
  const home = await pageDraft(page, '/');
  check(home?.edits.length === 1 && home.edits[0].target === 'title' && home.edits[0].sent && await shows(page, HEADING, TITLE), 'after the update only the shipped heading edit is cleared; the sent title edit stays applied');
  await page.screenshot({ path: shot('site-update.png') });
  await follow(page, 'FAQ', '/faq/');
  await page.waitForTimeout(2500); // Past the settle point, when sent edits are checked against the updated page.
  const faq = await pageDraft(page, '/faq/');
  check(faq?.edits.length === 1 && faq.edits[0].sent && await text(page, '#a2 p') === ANSWER && !(await status(page)).includes('removed'), 'the sent FAQ answer edit stays on the updated site');
  check(Object.values((await draft(page)).pages).flatMap(p => p.edits).length === 2, 'two of the three sent edits remain stored');
  check(errors.length === 0, `no page errors ${errors.join('; ')}`);
  await writeFile(join(directory, 'result.json'), JSON.stringify({ channel, checks, reports: { home: homeId, faq: faqId }, changeSetId: posts[0].changeSetId, api: 'actual HTTP and SQLite with the fixture adapter', widget: 'widget/dist served by the backend', dashboard: 'frontend/dist served by the backend' }, null, 2));
  console.log(`${checks} content checks passed in ${channel}. Synthetic marketing fixture, real local API, SQLite, widget and dashboard builds.`);
} catch (error) {
  let i = 0;
  for (const open of context.pages()) await open.screenshot({ path: shot(`failure-${i++}.png`) }).catch(() => {});
  console.log(await page.locator('[data-bugreporter] .content-bar').innerText({ timeout: 1000 }).catch(() => 'No edit bar.'));
  if (errors.length) console.log(`Page errors: ${errors.join('; ')}`);
  throw error;
} finally {
  await browser.close();
  await reporter.stopEvents();
  await new Promise(done => server.close(done));
  await new Promise(done => host.close(done));
  reporter.close();
  rmSync(temp, { recursive: true, force: true });
}
