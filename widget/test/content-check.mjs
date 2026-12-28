import { chromium, firefox, webkit, devices } from 'playwright';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

// Page edits on the synthetic marketing fixture, with a fixture API that checks every posted body against
// the content report contract. Usage: node test/content-check.mjs [chrome|msedge|firefox|webkit|ipad-landscape|ipad-portrait]...
// Without arguments, WIDGET_BROWSER picks one configuration (default chrome).
const PORT = 4340, origin = `http://127.0.0.1:${PORT}`, KEY = `bugreporter:${origin}:project-a:site-a`, CONTENT = `${KEY}:content`, MiB = 1024 * 1024;
const fixtures = new URL('../../fixtures/marketing/', import.meta.url), dist = new URL('../dist/', import.meta.url);
const out = new URL('../../output/playwright/content/', import.meta.url), file = name => new URL(name, out).pathname.replace(/^\/(\w:)/, '$1');
await mkdir(out, { recursive: true });

// Fixture versions. Version b ships some edits and drops some original text; "none" has no data-version.
const site = { version: 'a', replace: [], popup: 'approve' };
const types = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', map: 'application/json' };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, origin), path = url.pathname;
  if (path.startsWith('/api/')) {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    let body; try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined; } catch {}
    const [status, json] = apiResponse(req.method, path, body);
    res.statusCode = status; res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(json));
  }
  if (path === '/connect') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // The sign-in popup either hands back a code, as Bug Reporter's does, or is closed by the user.
    return res.end(site.popup === 'approve' ? `<!doctype html><title>Sign in</title><p>Signing in…</p><script>setTimeout(() => opener.postMessage({ type: 'bugreporter:authorization', nonce: new URLSearchParams(location.search).get('nonce'), code: 'fixture-code' }, location.origin), 200);</script>` : '<!doctype html><title>Sign in</title><script>setTimeout(() => close(), 200);</script>');
  }
  const name = /^\/(widget|editor|content)\.js(\.map)?$/.test(path) ? null : path === '/' ? 'index.html' : /^\/[a-z-]+\/?$/.test(path) ? `${path.replace(/\//g, '')}.html` : path.slice(1);
  try {
    let data = await readFile(name ? new URL(name, fixtures) : new URL(path.slice(1), dist));
    const ext = (name || path).split('.').pop();
    if (ext === 'html') {
      let text = data.toString();
      if (site.version === 'none') text = text.replace(/ data-version="[^"]*"/, '');
      else if (site.version !== 'a') text = text.replace(/data-version="[^"]*"/, `data-version="2026.10.26-${site.version}"`);
      if (site.version !== 'a') for (const [from, to] of site.replace) text = text.replace(from, to);
      data = text;
    }
    res.setHeader('Content-Type', types[ext] || 'application/octet-stream'); res.setHeader('Cache-Control', 'no-store'); res.end(data);
  } catch { res.statusCode = 404; res.end(); }
});
await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));

// The intercepted Bug Reporter API.
const api = { reporting: true, editing: true, fail: [], posts: [], responses: [], reports: new Map(), count: 0, exchanges: 0, violations: [] };
function resetApi() { Object.assign(api, { reporting: true, editing: true, fail: [], posts: [], responses: [], reports: new Map(), count: 0, violations: [] }); }
function png(url) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(url || ''); if (!match) return null;
  const data = Buffer.from(match[1], 'base64');
  if (data.length > 3 * MiB || data.toString('ascii', 1, 4) !== 'PNG' || data.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  return width && height && width <= 32767 && height <= 32767 ? { width, height, bytes: data.length } : null;
}
// The plan's report contract and limits, written independently of the widget's own checks.
function contract(b) {
  const p = [], str = (v, max) => typeof v === 'string' && v.length <= max;
  for (const k of Object.keys(b)) if (!['kind', 'clientReportId', 'changeSetId', 'siteId', 'capturedAt', 'description', 'pageTitle', 'alsoShows', 'environment', 'captures', 'edits', 'attachments'].includes(k)) p.push(`unexpected field ${k}`);
  if (b.kind !== 'content') p.push('kind');
  if (!str(b.clientReportId, 100) || !b.clientReportId) p.push('clientReportId');
  if (!str(b.changeSetId, 100) || !b.changeSetId) p.push('changeSetId');
  if (b.siteId !== 'site-a') p.push('siteId');
  if (!Number.isFinite(Date.parse(b.capturedAt))) p.push('capturedAt');
  if (!str(b.description ?? '', 10000) || !str(b.pageTitle ?? '', 300)) p.push('description or title');
  if (!Array.isArray(b.alsoShows) || b.alsoShows.length > 50 || b.alsoShows.some(id => !str(id, 100) || !id)) p.push('alsoShows');
  const env = b.environment || {};
  if (!str(env.pageUrl, 16000) || new URL(env.pageUrl).origin !== origin || env.capture !== 'page' || !env.viewport || !env.device || typeof env.userAgent !== 'string') p.push('environment');
  if (!Array.isArray(b.edits) || !b.edits.length || b.edits.length > 500 || Buffer.byteLength(JSON.stringify(b.edits)) > 2 * MiB) p.push('edits');
  if (!Array.isArray(b.captures) || b.captures.length > 4) p.push('captures');
  const images = new Map(), ids = new Set(), numbers = new Set(), refs = new Set();
  for (const c of b.captures || []) { const after = png(c.after), before = png(c.before); if (!str(c.id, 100) || !Number.isFinite(Date.parse(c.capturedAt)) || !after || !before) p.push(`capture ${c.id}`); images.set(c.id, { after, before }); }
  const fits = (r, i) => i && r && ['x', 'y', 'w', 'h'].every(k => Number.isFinite(r[k])) && r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= i.width && r.y + r.h <= i.height;
  for (const e of b.edits || []) {
    if (!str(e.id, 100) || !e.id || ids.has(e.id)) p.push('edit id'); ids.add(e.id);
    if (!Number.isInteger(e.number) || e.number < 1 || numbers.has(e.number)) p.push('number'); numbers.add(e.number);
    if (!['text', 'title', 'meta-description'].includes(e.target) || !['applied', 'not-found', 'formatting-simplified', 'page-changed'].includes(e.status)) p.push('target or status');
    if (!str(e.before, 10000) || !str(e.after, 10000) || e.before === e.after) p.push('text');
    if ((e.beforeHtml == null) !== (e.afterHtml == null) || (e.beforeHtml != null && (!str(e.beforeHtml, 40000) || !str(e.afterHtml, 40000)))) p.push('markup');
    if (e.supersedes && (!str(e.supersedes.reportId, 100) || !str(e.supersedes.editId, 100))) p.push('supersedes');
    const extra = Object.keys(e).filter(k => !['id', 'number', 'target', 'before', 'after', 'beforeHtml', 'afterHtml', 'element', 'box', 'status', 'supersedes', 'editedAt'].includes(k)); if (extra.length) p.push(`edit fields ${extra}`);
    if (e.target !== 'text') { if (e.element || e.box || e.beforeHtml != null) p.push('page detail carries element, box or markup'); continue; }
    const el = e.element || {}, source = Object.entries(el.source || {});
    if (!str(el.selector, 2000) || !el.selector || !str(el.tag, 100) || !el.tag || !str(el.heading ?? '', 300) || !str(el.landmark ?? '', 100)) p.push('element');
    if (source.length > 10 || source.some(([k, v]) => !/^data-[a-z0-9-]*source[a-z0-9-]*$/i.test(k) || !str(v, 1000))) p.push('source');
    if (e.box) { const image = images.get(e.box.capture); if (!fits(e.box.after, image?.after) || !fits(e.box.before, image?.before)) p.push(`box ${e.id}`); else refs.add(e.box.capture); }
  }
  for (const id of images.keys()) if (!refs.has(id)) p.push('unreferenced capture');
  const files = b.attachments || [];
  if (!Array.isArray(files) || files.length > 20 || files.some(f => typeof f.name !== 'string' || typeof f.data !== 'string') || files.reduce((n, f) => n + Buffer.from(f.data, 'base64').length, 0) >= 10e6) p.push('attachments');
  return p;
}
// The fixture API answers on the test server itself, so every browser posts real request bodies to it.
function apiResponse(method, path, body) {
  const expiresAt = new Date(Date.now() + 3600000).toISOString(), disabled = [409, { error: { code: 'REPORTING_DISABLED', message: 'Bug reporting is turned off for this website.' } }];
  if (path === '/api/widget/status') return [200, { reportingEnabled: api.reporting, contentEditing: api.reporting && api.editing }];
  if (path === '/api/widget/session') return [200, { expiresAt, identity: { id: 'fixture' } }];
  if (path === '/api/widget/activity') return api.reporting ? [200, { expiresAt }] : disabled;
  if (path === '/api/widget/exchange') return [200, { token: `fixture-token-${++api.exchanges}`, expiresAt }];
  if (path === '/api/widget/logout') return [200, {}];
  if (path === '/api/projects/project-a/reports' && method === 'POST') {
    const problems = body ? contract(body) : ['no request body'];
    api.posts.push({ body, problems });
    if (problems.length) { api.violations.push(...problems); return [400, { error: { code: 'INVALID_REPORT', message: problems.join('; ') } }]; }
    const failure = api.fail.shift();
    if (failure === 'error') return [503, { error: { message: 'Synthetic failure.' } }];
    if (failure === 'expired') return [401, { error: { code: 'UNAUTHORIZED', message: 'Sign in again.' } }];
    if (failure === 'disabled') return disabled;
    let stored = api.reports.get(body.clientReportId); const replayed = Boolean(stored);
    if (!stored) { stored = { id: `R-${++api.count}`, body }; api.reports.set(body.clientReportId, stored); }
    api.responses.push({ id: stored.id, replayed, clientReportId: body.clientReportId });
    if (failure === 'lost') return [503, { error: { message: 'Synthetic lost acknowledgement.' } }];
    return [200, { report: { id: stored.id }, replayed }];
  }
  return [404, { error: { message: 'Not in the fixture API.' } }];
}

const macUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
// iPad Pro with a Magic Keyboard: iPadOS sends a Mac user agent and reports five touch points; input is a trackpad and keyboard.
const ipad = viewport => ({ type: webkit, apple: true, options: { viewport, userAgent: macUA, isMobile: true, hasTouch: false, deviceScaleFactor: 2 }, touchPoints: 5, touch: { viewport, userAgent: macUA, isMobile: true, hasTouch: true } });
const profiles = {
  chrome: { type: chromium, launch: { channel: 'chrome' }, options: { viewport: { width: 1366, height: 900 } }, touch: devices['Pixel 7'] },
  msedge: { type: chromium, launch: { channel: 'msedge' }, options: { viewport: { width: 1366, height: 900 } }, touch: devices['Pixel 7'] },
  firefox: { type: firefox, launch: { channel: 'moz-firefox' }, options: { viewport: { width: 1366, height: 900 } } },
  webkit: { type: webkit, apple: true, options: { ...devices['Desktop Safari'], viewport: { width: 1366, height: 900 } } },
  'ipad-landscape': ipad({ width: 1366, height: 1024 }),
  'ipad-portrait': ipad({ width: 1024, height: 1366 })
};
const requested = process.argv.slice(2).length ? process.argv.slice(2) : [process.env.WIDGET_BROWSER || 'chrome'];
const summary = [];

function init({ KEY, touchPoints }) {
  // Expose only the test instance's shadow root to Playwright selectors.
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { return attach.call(this, this.hasAttribute('data-bugreporter') ? { ...options, mode: 'open' } : options); };
  if (touchPoints) Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => touchPoints });
  // Signed in once per profile, as if the editor connected earlier. Sign-out then stays signed out.
  try { if (location.pathname !== '/connect' && !localStorage.getItem('fixture-seeded')) { localStorage.setItem('fixture-seeded', '1'); localStorage.setItem(KEY, JSON.stringify({ token: 'fixture-token', expiresAt: new Date(Date.now() + 3600000).toISOString() })); } } catch {}
}
const until = async (fn, ms = 8000, label = String(fn)) => { const start = Date.now(); for (;;) { let value; try { value = await fn(); } catch {} if (value) return value; if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`); await new Promise(r => setTimeout(r, 50)); } };

async function run(name) {
  const profile = profiles[name]; if (!profile) throw new Error(`Unknown configuration ${name}`);
  const MOD = profile.apple ? 'Meta' : 'Control';
  const browser = await profile.type.launch({ headless: true, ...profile.launch });
  let checks = 0; const errors = [], notes = [];
  const ok = (value, message) => { assert.ok(value, `${name}: ${message}`); checks++; if (process.env.CONTENT_VERBOSE) console.log(`ok ${checks} ${message}`); };
  const live = new Set(), track = c => c.on('page', p => { live.add(p); p.on('close', () => live.delete(p)); p.on('pageerror', e => errors.push(`${p.url()}: ${e.message}${process.env.CONTENT_VERBOSE ? ` ${e.stack}` : ''}`)); });
  async function context(options = {}, { signedIn = true } = {}) {
    const c = await browser.newContext({ ...profile.options, ...options });
    if (!signedIn) await c.addInitScript(() => { try { if (!localStorage.getItem('fixture-seeded')) localStorage.setItem('fixture-seeded', 'unsigned'); } catch {} });
    await c.addInitScript(init, { KEY, touchPoints: profile.touchPoints });
    track(c);
    return c;
  }
  async function open(c, path = '/') { const page = await c.newPage(); page.setDefaultTimeout(15000); await page.goto(origin + path); await page.locator('[data-bugreporter] .launcher').waitFor(); return page; }
  const bar = page => page.locator('[data-bugreporter] .content-bar');
  const status = page => page.locator('[data-bugreporter] .content-status').textContent();
  const draft = page => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), CONTENT);
  const pageDraft = async (page, path) => (await draft(page))?.pages?.[origin + path.replace(/\/+$/, '')];
  const text = (page, selector) => page.evaluate(s => document.querySelector(s)?.textContent.replace(/\s+/g, ' ').trim(), selector);
  const editable = page => page.evaluate(() => [...document.querySelectorAll('[contenteditable]')].map(el => el.localName + (el.id ? '#' + el.id : '')));
  const idb = page => page.evaluate(async () => {
    if (!(await indexedDB.databases?.() || [{ name: 'bugreporter' }]).some(d => d.name === 'bugreporter')) return [];
    return new Promise((resolve, reject) => { const r = indexedDB.open('bugreporter'); r.onerror = () => reject(r.error); r.onsuccess = () => { const db = r.result; if (!db.objectStoreNames.contains('content')) { db.close(); return resolve([]); } const tx = db.transaction('content'), s = tx.objectStore('content'), keys = s.getAllKeys(), values = s.getAll(); tx.oncomplete = () => { resolve(keys.result.map((key, i) => { const v = values.result[i]; return { key, ...(Array.isArray(v) ? { files: v.length } : { pageKey: v?.pageKey, after: v?.after?.byteLength, before: v?.before?.byteLength, width: v?.width, beforeWidth: v?.beforeWidth, afterHeight: v?.afterHeight, beforeHeight: v?.beforeHeight }) }; })); db.close(); }; }; });
  });
  async function launcherMenu(page) {
    await page.locator('[data-bugreporter] .launcher').click();
    await page.locator('[data-bugreporter] .reporter-menu:not([hidden])').waitFor();
    return (await page.locator('[data-bugreporter] .reporter-menu button:not([hidden])').allTextContents());
  }
  async function menu(page, item) { await launcherMenu(page); await page.getByRole('menuitem', { name: item, exact: true }).click(); }
  const waitMode = (page, m) => page.locator(`[data-bugreporter] [data-mode="${m}"][aria-pressed="true"]`).waitFor();
  async function mode(page, m) { await page.locator(`[data-bugreporter] [data-mode="${m}"]`).click(); await waitMode(page, m); }
  const pressed = page => page.evaluate(() => document.querySelector('[data-bugreporter]').shadowRoot.querySelector('[data-mode][aria-pressed="true"]')?.dataset.mode);
  const attr = page => page.evaluate(() => document.documentElement.getAttribute('data-bugreporter-editing'));
  // A plain click puts the caret in the element; select its text and type the new wording.
  async function edit(page, selector, value, { commit = 'Enter' } = {}) {
    const target = page.locator(selector).first();
    await target.click();
    await until(() => page.evaluate(s => document.querySelector(s).closest('[contenteditable]') || document.querySelector(s).querySelector('[contenteditable]'), selector), 3000, `editable ${selector}`);
    await page.keyboard.press('Control+A'); await page.keyboard.type(value);
    if (commit === 'Enter') await page.keyboard.press('Enter');
  }
  const settleShots = (page, path, count = 1) => until(async () => { const p = await pageDraft(page, path); return p && (p.captures || []).length >= count && p.shotAt && !(p.changedAt > p.shotAt) && !(await status(page)).includes('Updating'); }, 15000, `capture on ${path}`);
  async function panel(page) { await page.locator('[data-bugreporter] [data-changes]').click(); return page.getByRole('dialog', { name: 'Page edits' }); }
  // CONTENT_STEPS=AC-05,AC-07 runs only the steps whose labels start with those prefixes.
  async function step(label, fn) { if (process.env.CONTENT_STEPS && !process.env.CONTENT_STEPS.split(',').some(prefix => label.startsWith(prefix))) return; const t = Date.now(); try { await fn(); } catch (error) { error.message = `[${label}] ${error.message}`; let i = 0; for (const p of live) await p.screenshot({ path: file(`${name}-failure-${i++}.png`) }).catch(() => {}); throw error; } notes.push(`${label}: ${Date.now() - t} ms`); }
  try {
    resetApi();
    // AC-15 and AC-01: a fresh visitor loads nothing new; Edit page text signs in first, and a closed popup changes nothing.
    await step('AC-15 fresh visitor, AC-01 sign-in', async () => {
      const c = await context({}, { signedIn: false }), requests = [];
      c.on('request', r => requests.push(new URL(r.url()).pathname));
      const page = await open(c, '/');
      await page.waitForTimeout(1500);
      ok(!requests.includes('/content.js') && !(await attr(page)) && await page.locator('[data-bugreporter] .launcher').getAttribute('aria-label') === 'Start bug reporting' && await page.locator('[data-bugreporter] .count').isHidden() && !(await draft(page)), 'AC-15: no content.js request, no editing attribute, the launcher is unchanged and nothing is stored');
      ok(await page.evaluate(() => document.querySelector('h1').querySelectorAll('.w').length > 1), 'fixture motion splits headings into word spans when not editing');
      ok((await launcherMenu(page)).join('|') === 'Report a bug|Edit page text', 'signed-out menu offers Report a bug and Edit page text with a fine pointer');
      site.popup = 'close';
      const closed = page.waitForEvent('popup');
      await page.getByRole('menuitem', { name: 'Edit page text', exact: true }).click();
      await (await closed).waitForEvent('close');
      await page.getByText('Sign-in was closed.').waitFor();
      ok(!(await draft(page))?.mode && await bar(page).count() === 0, 'AC-01: closing the sign-in popup changes no mode');
      site.popup = 'approve';
      const popup = page.waitForEvent('popup');
      await menu(page, 'Edit page text'); await popup;
      await waitMode(page, 'edit');
      ok((await draft(page)).mode === 'edit' && requests.includes('/content.js') && await attr(page) === 'edit', 'AC-01: Edit mode starts after the sign-in exchange');
      // Hover outlines the heading that a click would edit.
      const word = page.locator('h1 .w').nth(1), wordBox = await word.boundingBox(), h1 = await page.locator('h1').boundingBox();
      await page.mouse.move(wordBox.x + 4, wordBox.y + wordBox.height / 2);
      const line = await until(() => page.evaluate(() => { const o = document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.content-outline:not(.editing)'); return !o.hidden && o.getBoundingClientRect(); }), 3000, 'hover outline');
      ok(Math.abs(line.x + 3 - h1.x) < 2 && Math.abs(line.width - 6 - h1.width) < 2 && Math.abs(line.y + 3 - h1.y) < 2, 'AC-01: hovering a word span outlines its heading');
      // A plain click on the word puts the caret there, and typing changes the heading as typed.
      await page.mouse.click(wordBox.x + 1, wordBox.y + wordBox.height / 2);
      ok(JSON.stringify(await editable(page)) === '["h1"]' && await page.locator('h1').getAttribute('contenteditable') === 'plaintext-only', 'AC-02: clicking a word span makes its heading editable as plain text');
      await page.keyboard.type('Z');
      const typed = await text(page, 'h1');
      ok(/^Cloud Z?t?Z?ools for growing teams$/.test(typed) && typed.includes('Z'), `AC-01: the caret is at the click point and typing shows on the page (${typed})`);
      await page.keyboard.press('Escape');
      ok(await text(page, 'h1') === 'Cloud tools for growing teams' && !(await pageDraft(page, '/')) && !(await editable(page)).length, 'AC-02: Escape restores the text from before editing');
      await edit(page, 'h1', 'Cloud tools for teams of every size');
      const saved = (await pageDraft(page, '/')).edits[0];
      ok(saved.before === 'Cloud tools for growing teams' && saved.after === 'Cloud tools for teams of every size' && saved.tag === 'h1' && saved.landmark === 'main' && saved.source['data-astro-source-file'] === 'src/pages/index.astro' && !(await editable(page)).length, 'AC-02, AC-06: Enter commits the text with its tag, landmark and source hints');
      // The uppercase heading records its source-case text.
      await edit(page, 'h2.eyebrow', 'Built for every team');
      const upper = (await pageDraft(page, '/')).edits.find(e => e.tag === 'h2');
      ok(upper.before === 'Built for teams' && upper.after === 'Built for every team' && await page.evaluate(() => getComputedStyle(document.querySelector('h2.eyebrow')).textTransform) === 'uppercase', 'AC-02: the uppercase heading records its source-case text');
      // Form fields, iframes, SVG and the reporter are not selectable.
      for (const selector of ['#email', 'iframe', '.feature svg', '.logo svg']) { await page.locator(selector).first().evaluate(el => el.scrollIntoView({ block: 'center' })); await page.locator(selector).first().click({ force: true }); ok(!(await editable(page)).length, `AC-02: ${selector} cannot be selected`); }
      await bar(page).locator('.content-status').click(); ok(!(await editable(page)).length, 'AC-02: the reporter cannot be selected');
      // Blur commits; returning to the original text removes the edit.
      await page.locator('.feature h3').first().click(); await page.keyboard.press('Control+A'); await page.keyboard.type('Quick setup');
      await page.locator('footer').click({ position: { x: 8, y: 8 } });
      ok((await pageDraft(page, '/')).edits.some(e => e.after === 'Quick setup') && !(await editable(page)).length, 'AC-02: blur commits');
      await edit(page, '.feature h3', 'Fast setup');
      ok(!(await pageDraft(page, '/')).edits.some(e => e.before === 'Fast setup'), 'AC-02: returning to the original text removes the edit');
      // Pasted formatted text arrives as plain text.
      await page.evaluate(() => { const strong = document.querySelector('.lede strong'); getSelection().selectAllChildren(strong); });
      await page.keyboard.press(`${MOD === 'Meta' && name !== 'webkit' && !name.startsWith('ipad') ? 'Meta' : 'Control'}+C`);
      await page.locator('.feature h3').nth(1).click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Control+V');
      const pasted = await page.evaluate(() => ({ html: document.querySelector('.feature:nth-child(2) h3').innerHTML, text: document.querySelector('.feature:nth-child(2) h3').textContent }));
      if (pasted.text.includes('one secure place')) ok(!/<strong|<b>|style=/.test(pasted.html), `AC-02: pasted formatted text arrives as plain text (${pasted.html})`);
      else notes.push(`clipboard paste unavailable in this headless browser; pasted ${JSON.stringify(pasted.text)}`);
      await page.keyboard.press('Escape');
      await c.close();
    });

    // AC-03: plain clicks edit link and button labels; Ctrl+click (⌘-click) uses the page; middle clicks open tabs.
    await step('AC-03 links, controls and host listeners', async () => {
      const c = await context(), page = await open(c, '/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      const counts = () => page.evaluate(() => ({ ...hostCounts })), start = await counts(), pricing = page.locator('nav a').nth(1);
      await pricing.click();
      ok(page.url() === origin + '/' && JSON.stringify(await editable(page)) === '["a"]' && (await counts()).linkClicks === start.linkClicks, 'AC-03: a plain click on link text edits it, without navigating or running the host handler');
      await page.keyboard.type('xy');
      const typed = await counts();
      ok(typed.windowKeys === start.windowKeys && typed.documentKeys === start.documentKeys && typed.windowCaptureKeys === start.windowCaptureKeys && (await pricing.textContent()).includes('xy'), `AC-03: host key handlers on window and document do not fire while typing (${JSON.stringify(typed)})`);
      await page.keyboard.press('Escape');
      ok(await pricing.textContent() === 'Pricing' && !(await pageDraft(page, '/')), 'Escape restores the link text');
      await page.locator('#start').click();
      ok(JSON.stringify(await editable(page)) === '["button#start"]' && (await counts()).buttonClicks === start.buttonClicks && await text(page, '.cta-result') === '', 'AC-03: a plain click on a button label edits it without running the host handler');
      await page.keyboard.type(' '); await page.keyboard.press('Escape');
      await page.locator('.signup button').click(); await page.keyboard.press('Enter');
      ok((await counts()).submits === 0 && (await counts()).buttonClicks === start.buttonClicks, 'AC-03: Space and Enter in a label and the form submit button run nothing on the page');
      await page.keyboard.press('Escape');
      const tab = c.waitForEvent('page', { timeout: 5000 }).catch(() => null);
      await page.evaluate(() => document.addEventListener('auxclick', event => { window.auxPrevented = event.defaultPrevented; }));
      await page.locator('nav a', { hasText: 'About' }).click({ button: 'middle' });
      let second = await tab, simulated = false;
      if (second && !(await until(() => second.url().endsWith('/about/'), 5000).catch(() => false))) { notes.push(`middle click opened a tab that stayed at ${second.url()}`); await second.close(); second = null; }
      const aux = await page.evaluate(() => window.auxPrevented);
      if (aux === undefined) notes.push('middle click: this browser fired no auxclick under automation');
      ok(aux !== true, 'AC-03: the middle click keeps the browser default');
      if (!second) { simulated = true; second = await c.newPage(); await second.goto(origin + '/about/'); }
      // Playwright's WebKit build follows a middle-clicked link in the same tab; the widget leaves middle clicks to the browser.
      if (page.url() !== origin + '/') { notes.push(`middle click: the browser followed the link in the same tab (${page.url()})`); await page.goto(origin + '/'); await waitMode(page, 'edit'); }
      await second.bringToFront(); await waitMode(second, 'edit');
      ok(new URL(second.url()).pathname === '/about/' && page.url() === origin + '/' && !(await editable(page)).length, `AC-03: a middle click opens a new tab in Edit mode${simulated ? ' (this browser opened no tab for a synthetic middle click, so the new tab was opened directly)' : ''}`);
      if (simulated) notes.push('middle click: no tab opened by the automation; a directly opened tab started in Edit mode');
      await second.close(); await page.bringToFront();
      await Promise.all([page.waitForURL(origin + '/faq/'), page.locator('nav a', { hasText: 'FAQ' }).click({ modifiers: [MOD] })]);
      await waitMode(page, 'edit');
      ok(await pressed(page) === 'edit', `AC-03: ${MOD}+click on a link opens it in the current tab, in Edit mode`);
      await page.locator('#q2').click({ modifiers: [MOD] });
      const opened = { visible: await page.locator('#a2').isVisible(), counts: await counts(), editable: await editable(page) };
      ok(opened.visible && opened.counts.accordion === 1 && !opened.editable.length, `AC-03: ${MOD}+click on an accordion button runs the host handler and opens the item (${JSON.stringify(opened)})`);
      await mode(page, 'preview');
      await Promise.all([page.waitForURL(origin + '/'), page.locator('nav a', { hasText: 'Home' }).click()]);
      await waitMode(page, 'preview');
      ok(await attr(page) === 'preview', 'AC-03: in Preview a plain click on a link navigates');
      // Holding Ctrl (⌘) hides the outline and shows a hint over links; the bar repeats it. Last in this step, because
      // headless Edge stops delivering later input to the page after a held Control key moves over a link.
      await mode(page, 'edit');
      const home = await page.locator('nav a').first().boundingBox();
      await page.keyboard.down(MOD); await page.mouse.move(home.x + 6, home.y + home.height / 2); await page.mouse.move(home.x + 8, home.y + home.height / 2);
      const hint = await until(() => page.evaluate(() => { const root = document.querySelector('[data-bugreporter]').shadowRoot, h = root.querySelector('.content-hint'); return !h.hidden && root.querySelector('.content-outline:not(.editing)').hidden && h.textContent; }), 3000, 'link hint');
      await page.keyboard.up(MOD);
      const click = profile.apple ? '⌘-click' : 'Ctrl+click';
      ok(hint === `${click} to open` && (await status(page)).includes(`${click} opens links`), `AC-03: holding ${MOD} over a link hides the outline and shows "${hint}", and the bar repeats the hint`);
      await c.close();
    });

    // AC-04 and AC-06: persistence across reloads, pages, tabs and a browser restart; modes, the attribute and the event.
    await step('AC-04 persistence, AC-06 attribute and event', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'bugreporter-content-'));
      const persistent = async () => { const c = await profile.type.launchPersistentContext(dir, { headless: true, ...profile.launch, ...profile.options }); await c.addInitScript(init, { KEY, touchPoints: profile.touchPoints }); track(c); for (const p of c.pages()) live.add(p); return c; };
      let c = await persistent(), page = c.pages()[0] || await c.newPage();
      page.setDefaultTimeout(15000); await page.goto(origin + '/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      ok((await draft(page)).mode === 'edit' && !Object.keys((await draft(page)).pages).length, 'AC-04: the mode is stored before any edit');
      await page.reload(); await waitMode(page, 'edit');
      await page.goto(origin + '/pricing/'); await waitMode(page, 'edit');
      const tab = await c.newPage(); await tab.goto(origin + '/faq/'); await waitMode(tab, 'edit'); await tab.close();
      ok(true, 'AC-04: Edit mode chosen before any edit persists across reload, navigation and a new tab');
      await edit(page, 'h1', 'Pricing that grows with your team');
      await edit(page, '.fine', 'Prices exclude tax.');
      await page.goto(origin + '/about/'); await waitMode(page, 'edit');
      await edit(page, 'main h2', 'What we stand for');
      await page.reload(); await waitMode(page, 'edit');
      ok(await text(page, 'main h2') === 'What we stand for', 'AC-04: a reload keeps the edit');
      await page.goto(origin + '/pricing/'); await waitMode(page, 'edit');
      ok(await text(page, 'h1') === 'Pricing that grows with your team', 'AC-04: full navigation shows the other page\'s edit');
      await page.goBack(); await waitMode(page, 'edit');
      ok(await text(page, 'main h2') === 'What we stand for', 'AC-04: history navigation shows the edit');
      await c.close();
      c = await persistent(); page = c.pages()[0] || await c.newPage(); page.setDefaultTimeout(15000);
      await page.goto(origin + '/about/'); await waitMode(page, 'edit');
      ok(await text(page, 'main h2') === 'What we stand for', 'AC-04: edits survive a browser restart with the same profile');
      // The event reports changes; at load a host reads the attribute, because its listener may not exist yet.
      const seen = (await page.evaluate(() => window.motionEvents || [])).length;
      await mode(page, 'preview'); ok(await text(page, 'main h2') === 'What we stand for' && await attr(page) === 'preview', 'AC-04, AC-06: Preview shows the edits and sets the attribute');
      await mode(page, 'original'); ok(await text(page, 'main h2') === 'What we believe' && !(await attr(page)), 'AC-04, AC-06: Original shows the live text without the attribute');
      await mode(page, 'edit'); ok(await text(page, 'main h2') === 'What we stand for' && await attr(page) === 'edit', 'AC-04, AC-06: the edits return in Edit');
      const events = (await page.evaluate(() => window.motionEvents)).slice(seen);
      ok(JSON.stringify(events) === '["preview","original","edit"]', `AC-06: bugreporter:content-mode fires on each mode change (${events})`);
      await page.locator('[data-bugreporter] [data-off]').click();
      await until(() => bar(page).isHidden(), 5000, 'bar hidden');
      ok(await page.locator('[data-bugreporter] .count').textContent() === '3' && await page.locator('[data-bugreporter] .count').isVisible() && await text(page, 'main h2') === 'What we believe' && !(await attr(page)) && (await page.evaluate(() => window.motionEvents)).at(-1) === 'off', 'AC-04, AC-06: Off hides the bar, shows the unsent count and removes the edits');
      ok((await launcherMenu(page)).includes('Resume page edits'), 'AC-04: the menu offers Resume page edits');
      await page.getByRole('menuitem', { name: 'Resume page edits', exact: true }).click(); await waitMode(page, 'edit');
      const other = await c.newPage(); await other.goto(origin + '/about/'); await waitMode(other, 'edit');
      await edit(page, '.closing', 'We are hiring engineers.');
      await until(async () => await text(other, '.closing') === 'We are hiring engineers.', 5000, 'storage event in the second tab');
      ok(true, 'AC-04: a second tab shows the edit after the storage event');
      await other.close();
      await settleShots(page, '/about/');
      // A note and a file for two pages, so Clear page has something to leave behind.
      await page.locator('[data-bugreporter] [data-send]').click();
      const review = page.getByRole('dialog', { name: 'Review changes' }); await review.waitFor();
      const pdf = name => ({ name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') });
      for (const [section, name] of [[review.locator('[data-page$="/about"]'), 'about.pdf'], [review.locator('[data-page$="/pricing"]'), 'pricing.pdf']]) { await section.locator('[data-note]').fill(`Note for ${name}`); await section.locator('[data-files]').setInputFiles(pdf(name)); await section.locator('.attachment-list li').waitFor(); }
      await review.getByRole('button', { name: 'Back to editing' }).click();
      ok((await pageDraft(page, '/about/')).note === 'Note for about.pdf' && (await idb(page)).filter(r => r.files).length === 2, 'per-page notes and files are stored');
      const list = await panel(page);
      await list.locator('li', { hasText: 'We are hiring engineers.' }).getByRole('button', { name: 'Undo change' }).click();
      ok(await text(page, '.closing') === 'Want to join us? We are hiring engineers and support staff.', 'AC-04: Undo restores the element');
      await list.locator('li', { hasText: 'Prices exclude tax.' }).getByRole('button', { name: 'Undo change' }).click();
      ok((await pageDraft(page, '/pricing/')).stale === true && (await list.textContent()).includes('Screenshots out of date'), 'AC-04: reverting an edit on another page marks its screenshots out of date');
      const captureIds = (await pageDraft(page, '/about/')).captures.map(x => x.id);
      await list.getByRole('button', { name: 'Clear page', exact: true }).click();
      await page.getByRole('dialog', { name: 'Clear this page?' }).getByRole('button', { name: 'Clear page', exact: true }).click();
      await until(async () => !(await pageDraft(page, '/about/')), 3000, 'page cleared');
      const left = await idb(page);
      await list.getByRole('button', { name: 'Done' }).click();
      ok(await text(page, 'main h2') === 'What we believe' && (await pageDraft(page, '/pricing/')).edits.length === 1 && !left.some(r => r.key.endsWith(`files:${origin}/about`) || captureIds.some(id => r.key.endsWith(id))) && left.some(r => r.key.endsWith(`files:${origin}/pricing`)), 'AC-04: Clear page removes only this page\'s edits, captures, note and files');
      // A localStorage write failure keeps the edit in memory and says so.
      await page.evaluate(k => { const set = Storage.prototype.setItem; window.__setItem = set; Storage.prototype.setItem = function(key, value) { if (key === k) throw new DOMException('Full', 'QuotaExceededError'); return set.call(this, key, value); }; }, CONTENT);
      await edit(page, '.closing', 'We are hiring designers.');
      ok((await status(page)).includes('cannot be saved') && await text(page, '.closing') === 'We are hiring designers.' && !(await pageDraft(page, '/about/')), 'AC-04: a failed localStorage write shows the cannot-save message and keeps the edit in memory');
      await page.evaluate(() => { Storage.prototype.setItem = window.__setItem; });
      await page.reload(); await waitMode(page, 'edit');
      await list.page().locator('[data-bugreporter] [data-changes]').click();
      const again = page.getByRole('dialog', { name: 'Page edits' });
      await again.getByRole('button', { name: 'Clear all', exact: true }).click();
      await page.getByRole('dialog', { name: 'Clear all edits?' }).getByRole('button', { name: 'Clear all', exact: true }).click();
      await until(async () => !Object.keys((await draft(page)).pages).length && !(await idb(page)).length, 5000, 'Clear all');
      ok(true, 'AC-04: Clear all leaves no stored edits, captures or files');
      await page.keyboard.press('Escape');
      await edit(page, '.closing', 'We are hiring writers.');
      await settleShots(page, '/about/');
      // With the bar showing and reporting not enabled in this tab, the launcher opens the existing dialog, which has Sign out.
      await page.locator('[data-bugreporter] .launcher').click();
      await page.getByRole('dialog', { name: 'Enable bug reporting' }).getByRole('button', { name: 'Sign out', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: 'Clear 1 edit and sign out?' }); await confirm.waitFor();
      await confirm.getByRole('button', { name: 'Clear and sign out' }).click();
      await until(async () => !(await draft(page)) && !(await idb(page)).length && !(await page.evaluate(k => localStorage.getItem(k), KEY)), 5000, 'sign-out cleared storage');
      ok(await text(page, '.closing') === 'Want to join us? We are hiring engineers and support staff.' && await bar(page).isHidden(), 'AC-04: confirmed sign-out leaves no stored edits, captures or files');
      await c.close(); await rm(dir, { recursive: true, force: true }).catch(() => {});
    });

    // AC-05: matching by text, Not found, Live, markup, a page that rewrites once and one that keeps rewriting.
    await step('AC-05 reapplying', async () => {
      resetApi();
      const c = await context(), page = await open(c, '/changing/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      await edit(page, '#once', 'Welcome back, team');
      await edit(page, '#always', 'Your dashboard is up to date');
      await page.locator('.late-item').waitFor();
      await edit(page, '.late-item', 'Reports arrive every Friday');
      await page.locator('.bold strong').click();
      await page.evaluate(() => { const t = document.querySelector('.bold strong').firstChild; getSelection().setBaseAndExtent(t, t.length, t, t.length); });
      await page.keyboard.type(' and on budget'); await page.keyboard.press('Enter');
      const marked = (await pageDraft(page, '/changing/')).edits.find(e => e.beforeHtml);
      ok(marked?.afterHtml.includes('<strong>ship on time and on budget</strong>') && marked.after === 'Teams that plan together ship on time and on budget more often.', 'AC-05: an edit inside strong records its markup');
      await settleShots(page, '/changing/');
      await page.evaluate(([k, base]) => {
        const d = JSON.parse(localStorage.getItem(k)), p = d.pages[base + '/changing'], at = new Date().toISOString();
        p.edits.find(e => e.after === 'Welcome back, team').selector = 'main > h1.renamed';
        p.edits.push({ id: 'e-gone', target: 'text', selector: 'main > p.gone', tag: 'p', landmark: 'main', heading: '', source: {}, before: 'This sentence was removed from the page', after: 'This sentence is new', editedAt: at });
        p.edits.push({ id: 'e-live', target: 'text', selector: 'main > p.live', tag: 'p', landmark: 'main', heading: '', source: {}, before: 'Monthly reports cost extra', after: 'Monthly reports are now free', editedAt: at });
        localStorage.setItem(k, JSON.stringify(d));
      }, [CONTENT, origin]);
      await page.goto(origin + '/changing/?rewrite=1'); await waitMode(page, 'edit');
      await until(async () => await text(page, '#once') === 'Welcome back, team', 3000, 'text match');
      ok(true, 'AC-05: an edit reapplies by text when its selector breaks');
      ok(await page.evaluate(() => document.querySelector('.bold strong')?.textContent) === 'ship on time and on budget', 'AC-05: the edit inside strong keeps its markup');
      await until(async () => await text(page, '.late-item') === 'Reports arrive every Friday', 4000, 'late text');
      ok(true, 'late-rendered text still matches');
      await page.waitForTimeout(2500);
      ok(await text(page, '#once') === 'Welcome back, team', 'AC-05: a page that rewrites text once is corrected');
      const d = await until(async () => { const p = await pageDraft(page, '/changing/'); return p.edits.find(e => e.after === 'Your dashboard is up to date').status === 'page-changed' && p; }, 6000, 'page-changed label');
      ok(await text(page, '#always') === 'Your dashboard is ready', 'AC-05: a page that keeps rewriting gets The page changed this text, and keeps its own text');
      ok(d.edits.find(e => e.id === 'e-gone').status === 'not-found' && d.edits.find(e => e.id === 'e-live').status === 'live' && d.edits.length === 6, 'AC-05: a missing original gives Not found and shown new text gives Live; both edits stay');
      const labels = await (await panel(page)).textContent();
      ok(['Not found on this page', 'Live', 'The page changed this text'].every(l => labels.includes(l)), 'AC-05: each label is shown in the panel');
      await page.keyboard.press('Escape');
      await page.locator('[data-bugreporter] [data-send]').click();
      const review = page.getByRole('dialog', { name: 'Review changes' }); await review.waitFor();
      await review.getByRole('button', { name: 'Send changes' }).click();
      await page.getByRole('dialog', { name: 'Changes sent' }).waitFor();
      const body = api.posts.at(-1).body;
      ok(api.violations.length === 0 && body.edits.find(e => e.id === 'e-gone')?.status === 'not-found' && !body.edits.some(e => e.id === 'e-live') && body.edits.find(e => e.after === 'Your dashboard is up to date')?.status === 'page-changed', 'AC-05: Not found edits are sent with their status and Live edits are left out');
      await c.close();
    });

    // AC-07: capture pairs, boxes, images and paint.
    await step('AC-07 screenshots and boxes', async () => {
      resetApi();
      const c = await context(), page = await open(c, '/about/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      await edit(page, '.header-note', 'Free for 60 days');
      await edit(page, 'h1', 'A small team with a big idea');
      await page.locator('.closing').scrollIntoViewIfNeeded();
      await edit(page, '.closing', 'We are hiring engineers and writers.');
      // Sample every frame from the last commit until the capture is stored: the page must never paint the original text.
      await page.evaluate(() => { window.paints = []; window.sampling = true; const read = () => { window.paints.push(['.header-note', 'h1', '.closing'].map(s => document.querySelector(s).textContent.replace(/\s+/g, ' ').trim())); if (window.sampling) requestAnimationFrame(read); }; requestAnimationFrame(read); });
      const t0 = Date.now();
      await settleShots(page, '/about/');
      const elapsed = Date.now() - t0;
      ok(elapsed < 5000, `AC-07: a capture pair is stored within five seconds (${elapsed} ms)`);
      const paints = await page.evaluate(() => { window.sampling = false; return window.paints; });
      ok(paints.length > 10 && paints.every(([note, h1, closing]) => note === 'Free for 60 days' && h1 === 'A small team with a big idea' && closing === 'We are hiring engineers and writers.'), `AC-07: the page never paints the original text during a capture (${paints.length} frames sampled)`);
      const p = await pageDraft(page, '/about/'), record = (await idb(page)).find(r => r.key.endsWith('capture:' + p.captures[0].id));
      ok(p.captures.length === 1 && p.edits.every(e => e.capture === p.captures[0].id && e.box) && record?.after > 0 && record?.before > 0, `AC-07: all three edits point to one stored before and after pair`);
      const rects = () => page.evaluate(() => ['.header-note', 'h1', '.closing'].map(s => { const el = document.querySelector(s), r = el.getBoundingClientRect(), fixed = Boolean(el.closest('.site-header')); return { x: r.left + (fixed ? 0 : scrollX), y: r.top + (fixed ? 0 : scrollY), w: r.width, h: r.height, page: document.documentElement.clientWidth }; }));
      const edits = ['Free for 60 days', 'A small team with a big idea', 'We are hiring engineers and writers.'].map(t => p.edits.find(e => e.after === t));
      const fits = (box, r, s) => box.x <= r.x * s + 1 && box.y <= r.y * s + 1 && box.x + box.w >= (r.x + r.w) * s - 1 && box.y + box.h >= (r.y + r.h) * s - 1 && Math.abs(box.x - Math.max(0, (r.x - 4) * s)) <= 2 && Math.abs(box.y - Math.max(0, (r.y - 4) * s)) <= 2 && box.w <= (r.w + 8) * s + 3 && box.h <= (r.h + 8) * s + 3;
      const after = await rects(), scale = record.width / after[0].page;
      ok(edits.every((e, i) => fits(e.box.after, after[i], scale)), `AC-07: each after box contains its element's rectangle in Edit mode, widened by about 4 px and scaled (${scale.toFixed(3)}): ${JSON.stringify(edits.map((e, i) => [e.box.after, after[i]]))}`);
      const compare = side => page.evaluate(async ([key, side]) => {
        const editor = await import('/editor.js');
        const record = await new Promise(resolve => { const r = indexedDB.open('bugreporter'); r.onsuccess = () => { const q = r.result.transaction('content').objectStore('content').get(key); q.onsuccess = () => { resolve(q.result); r.result.close(); }; }; });
        const [now] = await editor.renderPage(node => node.hasAttribute?.('data-bugreporter'), 30000, { maxBytes: 3 * 1024 * 1024 - 131072 });
        const stored = await createImageBitmap(new Blob([record[side]], { type: 'image/png' })), fresh = new Image(); fresh.src = now.url; await fresh.decode();
        const w = stored.width, h = Math.min(stored.height, fresh.naturalHeight), data = source => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(source, 0, 0, source.width || source.naturalWidth, h * (source.width || source.naturalWidth) / w, 0, 0, w, h); return g.getImageData(0, 0, w, h).data; };
        const a = data(stored), b = data(fresh); let differ = 0;
        for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 90) differ++;
        return { stored: [stored.width, stored.height], fresh: [fresh.naturalWidth, fresh.naturalHeight], differ: differ / (w * h) };
      }, [`${KEY}|capture:${p.captures[0].id}`, side]);
      const afterMatch = await compare('after');
      ok(afterMatch.differ < 0.01 && Math.abs(afterMatch.stored[1] - afterMatch.fresh[1]) <= 2, `AC-07: the after image matches a render taken in Edit mode (${JSON.stringify(afterMatch)})`);
      await mode(page, 'original');
      const before = await rects();
      ok(edits.every((e, i) => fits(e.box.before, before[i], record.beforeWidth / before[0].page)), `AC-07: each before box contains its element's rectangle in Original mode: ${JSON.stringify(edits.map((e, i) => [e.box.before, before[i]]))}`);
      const beforeMatch = await compare('before');
      ok(beforeMatch.differ < 0.01 && Math.abs(beforeMatch.stored[1] - beforeMatch.fresh[1]) <= 2, `AC-07: the before image matches a render taken in Original mode (${JSON.stringify(beforeMatch)})`);
      // Save the pair for visual inspection.
      const pair = await page.evaluate(async key => { const record = await new Promise(resolve => { const r = indexedDB.open('bugreporter'); r.onsuccess = () => { const q = r.result.transaction('content').objectStore('content').get(key); q.onsuccess = () => { resolve(q.result); r.result.close(); }; }; }); const url = blob => new Promise(resolve => { const f = new FileReader(); f.onload = () => resolve(f.result); f.readAsDataURL(new Blob([blob], { type: 'image/png' })); }); return [await url(record.after), await url(record.before)]; }, `${KEY}|capture:${p.captures[0].id}`);
      await writeFile(file(`${name}-about-after.png`), Buffer.from(pair[0].split(',')[1], 'base64')); await writeFile(file(`${name}-about-before.png`), Buffer.from(pair[1].split(',')[1], 'base64'));
      await mode(page, 'edit');
      // Accordion: an edit in a closed item keeps its earlier capture; captures nobody uses are deleted.
      await page.goto(origin + '/faq/'); await waitMode(page, 'edit');
      await page.locator('#q1').click({ modifiers: [MOD] }); await page.locator('#a1').waitFor();
      await edit(page, '#a1 p', 'Yes. Change plans at any time from your account page.');
      await settleShots(page, '/faq/');
      const first = (await pageDraft(page, '/faq/')).edits[0].capture;
      await page.locator('#q1').click({ modifiers: [MOD] }); await page.locator('#q2').click({ modifiers: [MOD] }); await page.locator('#a2').waitFor();
      await edit(page, '#a2 p', 'Data is stored in the region you choose.');
      await settleShots(page, '/faq/', 2);
      const two = await pageDraft(page, '/faq/');
      ok(two.edits[0].capture === first && two.edits[1].capture !== first && two.captures.length === 2, 'AC-07: after an edit in a second accordion item, the first edit still points to the earlier capture');
      await edit(page, '#a2 p', 'Data is stored in the region you pick.');
      const three = await until(async () => { const p = await pageDraft(page, '/faq/'); return p.edits[1].capture !== two.edits[1].capture && p.shotAt > two.shotAt && !(p.changedAt > p.shotAt) && p; }, 10000, 'third capture');
      const faqKeys = (await idb(page)).filter(r => r.pageKey === origin + '/faq').map(r => r.key);
      ok(three.captures.length === 2 && faqKeys.length === 2 && !faqKeys.some(k => k.endsWith(two.edits[1].capture)), 'AC-07: captures that no edit references are deleted');
      await c.close();
    });

    // AC-08: failed renders, the 3 MiB budget, the four-capture cap and the 20-page limit.
    await step('AC-08 failures and limits', async () => {
      const c = await context(), page = await open(c, '/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      await page.waitForTimeout(2500); // past the two-second settle point, which retries pending captures on its own
      await page.evaluate(() => { window.__serialize = XMLSerializer.prototype.serializeToString; XMLSerializer.prototype.serializeToString = function() { throw new Error('Synthetic render failure'); }; });
      await edit(page, '.lede', 'Northwind keeps your files and chat in one place.');
      await until(async () => await status(page) === 'No screenshot' && await page.locator('[data-bugreporter] [data-shot]').isVisible(), 10000, 'No screenshot with Retry');
      ok((await pageDraft(page, '/')).edits.length === 1 && await text(page, '.lede') === 'Northwind keeps your files and chat in one place.', 'AC-08: a forced render failure shows No screenshot with Retry and keeps the edit');
      await page.evaluate(() => { XMLSerializer.prototype.serializeToString = window.__serialize; });
      await page.locator('[data-bugreporter] [data-shot]').click();
      await settleShots(page, '/');
      ok(await page.locator('[data-bugreporter] [data-shot]').isHidden(), 'AC-08: Retry after the failure stores a capture');
      await page.goto(origin + '/noise/'); await waitMode(page, 'edit');
      await edit(page, 'h1', 'Photos from all our offices');
      await settleShots(page, '/noise/');
      const big = (await idb(page)).find(r => r.pageKey === origin + '/noise'), height = await page.evaluate(() => document.documentElement.scrollHeight);
      const noise = await page.evaluate(async key => { const record = await new Promise(resolve => { const r = indexedDB.open('bugreporter'); r.onsuccess = () => { const q = r.result.transaction('content').objectStore('content').get(key); q.onsuccess = () => { resolve(q.result); r.result.close(); }; }; }); return new Promise(resolve => { const f = new FileReader(); f.onload = () => resolve(f.result); f.readAsDataURL(new Blob([record.after], { type: 'image/png' })); }); }, big.key);
      await writeFile(file(`${name}-noise-after.png`), Buffer.from(noise.split(',')[1], 'base64'));
      ok(big.after <= 3 * MiB && big.before <= 3 * MiB && big.afterHeight < height, `AC-08: an image that would pass 3 MiB is scaled to fit (${big.after} bytes, ${big.width}x${big.afterHeight} for a ${height}px page)`);
      await page.goto(origin + '/faq/'); await waitMode(page, 'edit');
      for (let i = 1; i <= 5; i++) {
        if (i > 1) await page.locator(`#q${i - 1}`).click({ modifiers: [MOD] });
        await page.locator(`#q${i}`).click({ modifiers: [MOD] }); await page.locator(`#a${i}`).waitFor();
        const shotAt = (await pageDraft(page, '/faq/'))?.shotAt || '';
        await edit(page, `#a${i} p`, `Answer ${i} rewritten.`);
        await until(async () => { const p = await pageDraft(page, '/faq/'); return p.shotAt > shotAt && !(p.changedAt > p.shotAt); }, 10000, `capture ${i}`);
      }
      const faq = await pageDraft(page, '/faq/');
      ok(faq.captures.length === 4 && faq.edits[0].dropped && !faq.edits[0].capture && faq.edits.slice(1).every(e => e.capture), 'AC-08: a fifth capture drops the oldest retained capture');
      ok((await (await panel(page)).locator('li', { hasText: 'Answer 1 rewritten.' }).textContent()).includes('Not visible in the screenshots'), 'AC-08: the dropped capture\'s edit is labeled Not visible in the screenshots');
      await page.keyboard.press('Escape');
      await page.evaluate(([k, base]) => { const d = JSON.parse(localStorage.getItem(k)); d.pages = {}; for (let i = 1; i <= 20; i++) d.pages[`${base}/p/${i}`] = { reportId: crypto.randomUUID(), url: `${base}/p/${i}`, title: `Page ${i}`, note: '', captures: [], edits: [{ id: `e${i}`, target: 'text', selector: 'h1', tag: 'h1', before: 'Old', after: 'New', editedAt: new Date().toISOString() }] }; localStorage.setItem(k, JSON.stringify(d)); }, [CONTENT, origin]);
      await page.goto(origin + '/about/'); await waitMode(page, 'edit');
      await page.locator('h1').click();
      await until(async () => (await status(page)).includes('You have unsent edits on 20 pages. Send them before editing another page.'), 3000, '20-page message');
      ok(!(await editable(page)).length, 'AC-08: editing a 21st page asks the editor to send first');
      await c.close();
    });

    // AC-09: one review, three reports, Sent edits, alsoShows and supersedes.
    await step('AC-09 review and sending', async () => {
      resetApi();
      const c = await context(), page = await open(c, '/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      const details = await panel(page), title = 'Northwind Cloud · Tools for every team';
      await details.getByRole('button', { name: 'Page title and description' }).click();
      await details.locator('[data-detail="title"]').fill(title); await details.locator('[data-detail="title"]').press('Tab');
      await details.locator('[data-detail="meta-description"]').fill('Files, chat and plans for growing teams.'); await details.locator('[data-detail="meta-description"]').press('Tab');
      await details.getByRole('button', { name: 'Done' }).click();
      await until(async () => await page.title() === title, 3000, 'title applied');
      ok(await page.title() === title && await page.evaluate(() => document.querySelector('meta[name=description]').content) === 'Files, chat and plans for growing teams.', 'the page title and meta description edits apply');
      await edit(page, 'h1', 'Cloud tools for teams of every size');
      await edit(page, '.lede', 'Northwind keeps your files and plans in one place.');
      await settleShots(page, '/');
      await Promise.all([page.waitForURL(origin + '/pricing/'), page.locator('nav a', { hasText: 'Pricing' }).click({ modifiers: [MOD] })]); await waitMode(page, 'edit');
      await edit(page, 'h1', 'Pricing that grows with your team');
      await edit(page, '.fine', 'Prices exclude tax.');
      await settleShots(page, '/pricing/');
      await Promise.all([page.waitForURL(origin + '/about/'), page.locator('nav a', { hasText: 'About' }).click({ modifiers: [MOD] })]); await waitMode(page, 'edit');
      await edit(page, 'main h2', 'What we stand for');
      await page.locator('[data-bugreporter] [data-send]').click();
      const review = page.getByRole('dialog', { name: 'Review changes' }); await review.waitFor();
      const sections = review.locator('section.content-page');
      ok(await sections.count() === 3 && JSON.stringify(await sections.locator('.content-path').allTextContents()) === '["/","/pricing/","/about/"]', 'AC-09: the review has a section per page, in the order first edited');
      const listed = await sections.nth(0).locator('.content-list li').evaluateAll(items => items.map(li => [li.querySelector('.number').textContent, li.querySelector('ins').textContent]));
      ok(JSON.stringify(listed) === JSON.stringify([['1', title], ['2', 'Files, chat and plans for growing teams.'], ['3', 'Cloud tools for teams of every size'], ['4', 'Northwind keeps your files and plans in one place.']]), `AC-09: numbered edits, title and description first and then boxes from top to bottom (${JSON.stringify(listed)})`);
      const shot = sections.nth(0).locator('img[data-shot]').first(), toggle = sections.nth(0).getByRole('button', { name: 'Before' }).first(), afterSrc = await shot.getAttribute('src');
      await toggle.click();
      ok(await shot.getAttribute('src') !== afterSrc && await toggle.getAttribute('aria-pressed') === 'true' && (await shot.getAttribute('alt')).startsWith('Before'), 'AC-09: the Before toggle shows the before image');
      await toggle.click();
      await sections.nth(0).locator('[data-note]').fill('Please update the home page.');
      await sections.nth(1).locator('[data-files]').setInputFiles({ name: 'pricing-notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') });
      await sections.nth(1).locator('.attachment-list li').waitFor();
      await page.screenshot({ path: file(`${name}-review.png`) });
      await review.getByRole('button', { name: 'Send changes' }).click();
      const sent = page.getByRole('dialog', { name: 'Changes sent' }); await sent.waitFor();
      const bodies = api.posts.map(x => x.body);
      ok(bodies.length === 3 && !api.violations.length && bodies.every(b => b.kind === 'content' && b.changeSetId === bodies[0].changeSetId) && new Set(bodies.map(b => b.clientReportId)).size === 3, `AC-09: three valid content reports share one changeSetId (${JSON.stringify(api.violations)})`);
      ok(bodies[0].description === 'Please update the home page.' && bodies[1].attachments[0]?.name === 'pricing-notes.pdf' && !bodies[0].attachments.length && bodies.map(b => b.edits.length).join() === '4,2,1' && bodies[0].pageTitle === 'Northwind Cloud · Cloud tools for growing teams', 'AC-09: each report carries its own page\'s edits, note and files');
      ok(bodies[0].edits.find(e => e.after === 'Northwind keeps your files and plans in one place.')?.element.heading === 'Cloud tools for growing teams', 'the nearest heading is recorded as its source text, though that heading was edited too');
      ok(bodies.every(b => b.captures.length >= 1) && bodies[0].edits[0].target === 'title' && bodies[0].edits[1].target === 'meta-description' && bodies[0].edits.slice(0, 2).every(e => !e.box && !e.element) && bodies[0].edits.slice(2).every(e => e.box && e.element.selector), 'AC-09: captures and boxes for text edits, none for the title');
      const pixels = await page.evaluate(async bodies => {
        const results = [];
        for (const b of bodies) for (const capture of b.captures) for (const side of ['after', 'before']) {
          const image = new Image(); image.src = capture[side]; await image.decode();
          const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight; const g = canvas.getContext('2d', { willReadFrequently: true }); g.drawImage(image, 0, 0);
          for (const e of b.edits.filter(e => e.box?.capture === capture.id)) { const r = e.box[side]; results.push([...g.getImageData(r.x + 1, Math.round(r.y + r.h / 2), 1, 1).data.slice(0, 3)], [...g.getImageData(Math.round(r.x + r.w / 2), r.y + r.h - 2, 1, 1).data.slice(0, 3)]); }
        }
        return results;
      }, bodies);
      ok(pixels.length >= 12 && pixels.every(([r, g, b]) => Math.abs(r - 0xdd) < 40 && Math.abs(g - 0x60) < 40 && Math.abs(b - 0x25) < 40), `AC-07: the outline color is at each box in both images (${pixels.length} samples)`);
      await writeFile(file(`${name}-report-body.json`), JSON.stringify(bodies[0], (k, v) => typeof v === 'string' && v.startsWith('data:image/png;base64,') ? `data:image/png;base64,… (${png(v).width}x${png(v).height}, ${png(v).bytes} bytes)` : k === 'data' ? `… (${v.length} base64 characters)` : v, 2));
      const references = await sent.locator('li').allTextContents();
      ok(references.length === 3 && ['R-1', 'R-2', 'R-3'].every(id => references.some(r => r.includes(id))) && await sent.getByRole('link', { name: 'Open your reports' }).count() === 1, 'AC-09: one confirmation lists the three references and links to the inbox');
      await page.screenshot({ path: file(`${name}-sent.png`) });
      await sent.getByRole('button', { name: 'Done' }).click();
      const d = await draft(page);
      ok(Object.values(d.pages).every(p => p.edits.every(e => e.sent?.reportId && e.sent.changeSetId === bodies[0].changeSetId && e.sent.version === '2026.10.25-a') && !p.captures.length && !p.note) && d.mode === 'edit' && !d.sending, 'AC-09: edits are Sent, captures and notes are deleted, and the mode is unchanged');
      ok(!(await idb(page)).length && await text(page, 'main h2') === 'What we stand for', 'AC-09: stored captures and files are deleted, and the edits stay applied');
      const sentList = await panel(page);
      await sentList.locator('li[data-edit] .content-pick').first().click();
      ok(await sentList.locator('.content-index .content-tag.sent').count() === 7 && (await sentList.locator('.content-detail a.content-tag.sent').getAttribute('href')).includes('reportId=R-'), 'AC-09: the panel lists the edits as Sent, and a selected edit links to its report');
      await sentList.getByRole('button', { name: 'Done' }).click();
      await page.goto(origin + '/'); await waitMode(page, 'edit');
      await edit(page, 'h1', 'Cloud tools for every team');
      const superseding = (await pageDraft(page, '/')).edits.find(e => e.after === 'Cloud tools for every team');
      ok(superseding.supersedes?.reportId === 'R-1' && superseding.before === 'Cloud tools for growing teams', 'AC-09: editing a sent element records supersedes, with the live text as the original');
      const undo = await panel(page);
      await undo.locator('li', { hasText: 'Cloud tools for every team' }).getByRole('button', { name: 'Undo change' }).click();
      ok(await text(page, 'h1') === 'Cloud tools for teams of every size', 'AC-09: reverting the new edit brings back the sent wording');
      await undo.getByRole('button', { name: 'Done' }).click();
      await edit(page, 'h1', 'Cloud tools for every team');
      await edit(page, '.feature h3', 'Quick setup');
      await settleShots(page, '/');
      await page.locator('[data-bugreporter] [data-send]').click();
      await page.getByRole('dialog', { name: 'Review changes' }).getByRole('button', { name: 'Send changes' }).click();
      await page.getByRole('dialog', { name: 'Changes sent' }).getByRole('button', { name: 'Done' }).click();
      const last = api.posts.at(-1).body;
      ok(!api.violations.length && last.alsoShows.includes('R-1') && last.edits.some(e => e.supersedes?.reportId === 'R-1') && last.edits.length === 2, 'AC-09: a new edit on a sent page goes into a new report that lists the earlier one in alsoShows');
      ok(!(await pageDraft(page, '/')).edits.some(e => e.after === 'Cloud tools for teams of every size') && await text(page, 'h1') === 'Cloud tools for every team', 'AC-09: once the new edit is sent, the superseded edit leaves the draft');
      await c.close();
    });

    // AC-10: partial failure, the lock across reloads, lost acknowledgements, Stop sending, expired tokens and reporting off.
    await step('AC-10 failures while sending', async () => {
      resetApi();
      const c = await context(), page = await open(c, '/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      for (const [path, selector, value] of [['/', 'h1', 'Cloud tools for any team'], ['/pricing/', 'h1', 'Pricing for teams of any size'], ['/about/', 'main h2', 'What we stand for']]) { if (path !== '/') { await page.goto(origin + path); await waitMode(page, 'edit'); } await edit(page, selector, value); await settleShots(page, path); }
      api.fail = [undefined, 'error'];
      await page.locator('[data-bugreporter] [data-send]').click();
      const review = page.getByRole('dialog', { name: 'Review changes' }); await review.waitFor();
      await review.getByRole('button', { name: 'Send changes' }).click();
      await review.getByText('1 of 3 pages were sent', { exact: false }).waitFor();
      const keys = (await draft(page)).sending.pages;
      ok(await review.getByRole('button', { name: 'Retry' }).isVisible() && await review.getByRole('button', { name: 'Stop sending' }).isVisible() && keys.length === 2 && (await pageDraft(page, '/')).edits[0].sent?.reportId === 'R-1', 'AC-10: when the second page fails, the first is stored and sent, with Retry and Stop sending');
      await review.getByRole('button', { name: 'Close Review changes' }).click();
      ok(await page.locator('[data-bugreporter] [data-mode="edit"]').isDisabled(), 'AC-10: editing is locked');
      await page.reload(); await waitMode(page, 'edit');
      await until(async () => (await status(page)).includes('Sending stopped. 1 of 3 pages sent.'), 4000, 'lock after reload');
      ok(await page.getByRole('button', { name: 'Retry sending' }).isVisible() && await page.getByRole('button', { name: 'Stop sending' }).isVisible() && await page.locator('[data-bugreporter] [data-mode="edit"]').isDisabled(), 'AC-10: the lock, Retry and Stop sending survive a reload');
      api.fail = ['lost'];
      await page.getByRole('button', { name: 'Retry sending' }).click();
      await until(async () => (await status(page)).includes('Synthetic lost acknowledgement.'), 8000, 'lost acknowledgement');
      const second = keys[0], secondId = (await draft(page)).pages[second].reportId;
      ok(api.reports.has(secondId) && (await draft(page)).sending.pages[0] === second, 'the second page was stored but its acknowledgement was lost');
      await page.getByRole('button', { name: 'Retry sending' }).click();
      await page.getByRole('dialog', { name: 'Changes sent' }).waitFor();
      ok(api.responses.some(r => r.clientReportId === secondId && r.replayed) && [...api.reports.values()].filter(r => r.body.clientReportId === secondId).length === 1 && api.reports.size === 3 && !(await draft(page)).sending, 'AC-10: Retry sends the rest; after a lost acknowledgement it is replayed and one report is stored');
      await page.getByRole('dialog', { name: 'Changes sent' }).getByRole('button', { name: 'Done' }).click();
      // Stop sending.
      await edit(page, '.closing', 'We are hiring writers.'); await settleShots(page, '/about/');
      const before = (await pageDraft(page, '/about/')).reportId;
      api.fail = ['error'];
      await page.locator('[data-bugreporter] [data-send]').click();
      await review.getByRole('button', { name: 'Send changes' }).click();
      await review.getByRole('button', { name: 'Stop sending' }).click();
      const stopped = await pageDraft(page, '/about/');
      ok(!(await draft(page)).sending && stopped.reportId !== before && !stopped.edits.find(e => e.after === 'We are hiring writers.').sent && await page.locator('[data-bugreporter] [data-mode="edit"]').isEnabled(), 'AC-10: Stop sending unlocks editing and keeps the edits unsent with a new report ID');
      // An expired token: reconnect, then send, with the edits kept.
      api.fail = ['expired'];
      const exchanges = api.exchanges;
      await page.locator('[data-bugreporter] [data-send]').click();
      await review.getByRole('button', { name: 'Send changes' }).click();
      await review.getByRole('button', { name: 'Reconnect and send' }).waitFor();
      ok((await pageDraft(page, '/about/')).edits.some(e => e.after === 'We are hiring writers.' && !e.sent), 'AC-10: an expired token keeps the edits');
      const popup = page.waitForEvent('popup');
      await review.getByRole('button', { name: 'Reconnect and send' }).click(); await popup;
      await page.getByRole('dialog', { name: 'Changes sent' }).waitFor();
      ok(api.exchanges === exchanges + 1 && (await pageDraft(page, '/about/')).edits.every(e => e.sent), 'AC-10: an expired token leads to reconnecting, then sending');
      await page.getByRole('dialog', { name: 'Changes sent' }).getByRole('button', { name: 'Done' }).click();
      // Reporting turned off.
      await edit(page, '.closing', 'We are hiring designers.'); await settleShots(page, '/about/');
      api.fail = ['disabled'];
      await page.locator('[data-bugreporter] [data-send]').click();
      await review.getByRole('button', { name: 'Send changes' }).click();
      await review.getByText('Bug reporting is turned off for this website.', { exact: false }).waitFor();
      ok((await pageDraft(page, '/about/')).edits.some(e => e.after === 'We are hiring designers.' && !e.sent) && await bar(page).isHidden(), 'AC-10: reporting turned off shows the existing message and keeps the edits');
      await review.getByRole('button', { name: 'Stop sending' }).click();
      await c.close();
    });

    // AC-18: site updates clear sent edits that shipped or lost their original text, and nothing else.
    await step('AC-18 site updates', async () => {
      resetApi(); Object.assign(site, { version: 'a', replace: [] });
      const c = await context(), page = await open(c, '/about/');
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      await edit(page, 'h1', 'A small team with a big idea');
      await edit(page, '.lede', 'Northwind started in 2018 in a spare room in Leeds.');
      await edit(page, 'main h2', 'What we stand for');
      await settleShots(page, '/about/');
      await page.locator('[data-bugreporter] [data-send]').click();
      await page.getByRole('dialog', { name: 'Review changes' }).getByRole('button', { name: 'Send changes' }).click();
      await page.getByRole('dialog', { name: 'Changes sent' }).getByRole('button', { name: 'Done' }).click();
      await edit(page, 'section:nth-of-type(3) h2', 'Our story');
      await edit(page, '.closing', 'We are hiring.');
      await settleShots(page, '/about/');
      await page.reload(); await waitMode(page, 'edit'); await page.waitForTimeout(2600);
      ok((await pageDraft(page, '/about/')).edits.length === 5 && !(await status(page)).includes('removed'), 'AC-18: a reload on the same version clears nothing');
      Object.assign(site, { version: 'b', replace: [['A small team with a simple idea', 'A small team with a big idea'], [/Northwind started in 2019[^<]*/, 'Northwind began as a side project.'], ['Our story so far', 'Our history'], ['Want to join us? We are hiring engineers and support staff.', 'We are hiring.']] });
      await page.reload(); await waitMode(page, 'edit');
      await until(async () => (await status(page)).includes('2 sent changes are now on the site and were removed from your edits.'), 6000, 'site update notice');
      const d = await pageDraft(page, '/about/');
      ok(d.edits.length === 3 && d.edits.some(e => e.after === 'What we stand for' && e.sent) && await text(page, 'main h2') === 'What we stand for', 'AC-18: sent edits that shipped or lost their original are cleared, and one whose original remains stays applied');
      ok(d.edits.find(e => e.after === 'Our story')?.status === 'not-found' && d.edits.find(e => e.after === 'We are hiring.')?.status === 'live', 'AC-18: unsent edits stay, as Not found and Live');
      await page.locator('[data-bugreporter] [data-send]').click();
      const review = page.getByRole('dialog', { name: 'Review changes' }); await review.waitFor();
      const section = await review.locator('section.content-page').textContent();
      ok(section.includes('already shows on the site (Live) and is left out of this report') && !(await review.locator('.content-list ins').allTextContents()).includes('We are hiring.') && section.includes('Not found on this page'), 'AC-18: the review leaves the Live edit out, with a note');
      await review.getByRole('button', { name: 'Back to editing' }).click();
      // Without data-version nothing is cleared, and a shipped sent edit shows Live.
      const list = await panel(page);
      await list.getByRole('button', { name: 'Clear all', exact: true }).click(); await page.getByRole('dialog', { name: 'Clear all edits?' }).getByRole('button', { name: 'Clear all', exact: true }).click();
      await until(async () => !Object.keys((await draft(page)).pages).length, 3000, 'Clear all');
      Object.assign(site, { version: 'none', replace: [] });
      await page.reload(); await waitMode(page, 'edit');
      await edit(page, 'h1', 'A small team with a big idea'); await settleShots(page, '/about/');
      await page.locator('[data-bugreporter] [data-send]').click();
      await page.getByRole('dialog', { name: 'Review changes' }).getByRole('button', { name: 'Send changes' }).click();
      await page.getByRole('dialog', { name: 'Changes sent' }).getByRole('button', { name: 'Done' }).click();
      site.replace = [['A small team with a simple idea', 'A small team with a big idea']];
      await page.reload(); await waitMode(page, 'edit');
      const shipped = await until(async () => { const p = await pageDraft(page, '/about/'); return p?.edits[0]?.status === 'live' && p; }, 6000, 'Live label without data-version');
      ok(shipped.edits.length === 1 && shipped.edits[0].sent && (await (await panel(page)).textContent()).includes('Live'), 'AC-18: without data-version nothing is cleared, and a shipped sent edit shows Live');
      Object.assign(site, { version: 'a', replace: [] });
      await c.close();
    });

    // The edit bar keeps one width in every mode. The panel lists every change with Undo and Go to change, and Go to change
    // scrolls to a change on this page or opens its page and scrolls there.
    await step('Panel and bar', async () => {
      const c = await context(), page = await open(c, '/about/');
      await page.setViewportSize({ width: 1180, height: 520 });
      await menu(page, 'Edit page text'); await waitMode(page, 'edit');
      const widths = [];
      for (const m of ['preview', 'original', 'edit']) { await page.locator(`[data-bugreporter] [data-mode="${m}"]`).click(); await waitMode(page, m); widths.push(Math.round((await bar(page).boundingBox()).width)); }
      ok(new Set(widths).size === 1, `the edit bar keeps one width in every mode (${widths})`);
      ok(await page.evaluate(() => { const r = document.querySelector('[data-bugreporter]').shadowRoot; return r.querySelector('.content-status').getBoundingClientRect().bottom <= r.querySelector('.content-modes').getBoundingClientRect().top + 1; }), 'the status line has its own row above the controls');
      await edit(page, '.closing', 'Want to join us? We are hiring.');
      await page.goto(origin + '/pricing/'); await waitMode(page, 'edit');
      await edit(page, '.fine', 'Prices include tax.');
      const inView = (sel) => page.evaluate(s => { const r = document.querySelector(s).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }, sel);
      // The highlight: a thick border around the change that appears once the scroll has stopped, a zoom in and out, and
      // at the end normal size with no border.
      const spotState = sel => page.evaluate(q => { const sp = document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.content-spot'), el = document.querySelector(q), r = el.getBoundingClientRect(), b = sp.getBoundingClientRect(); return { shown: !sp.hidden && Number(getComputedStyle(sp).opacity) > .5, around: b.left < r.left && b.right > r.right && b.top < r.top && b.bottom > r.bottom, zooming: el.getAnimations().some(a => a.playState === 'running'), y: scrollY, settled: sp.hidden && !el.getAnimations().length && getComputedStyle(el).transform === 'none' }; }, sel);
      async function highlighted(sel, label, shot) {
        const during = await until(async () => { const st = await spotState(sel); return st.shown && st.around && await inView(sel) ? st : null; }, 8000, label);
        if (shot) await page.screenshot({ path: file(shot) });
        await page.waitForTimeout(250);
        const later = await spotState(sel);
        ok(later.y === during.y, `${label}: the border appears after the scroll has finished`);
        ok(during.zooming || later.zooming, `${label}: the change zooms in and out inside a thick border`);
        await until(async () => (await spotState(sel)).settled, 5000, `${label} ends`);
        ok(true, `${label}: it ends at normal size with no border`);
      }
      await page.evaluate(() => scrollTo(0, 0));
      ok(!(await inView('.fine')), 'the pricing change starts below the fold');
      let list = await panel(page);
      await list.locator('li[data-edit]').nth(1).waitFor();
      const listed = { pages: await list.locator('.content-index h4').count(), items: await list.locator('li[data-edit]').allTextContents() };
      ok(listed.pages === 1 && listed.items.length === 2, `the panel lists this page's change and the other page's (${JSON.stringify(listed)})`);
      await list.locator('li', { hasText: 'Prices include tax.' }).locator('.content-pick').click();
      await page.screenshot({ path: file(`${name}-panel.png`) });
      ok(await list.locator('.content-detail del').textContent() === 'Prices exclude tax and are shown in US dollars.' && await list.locator('.content-detail ins').textContent() === 'Prices include tax.', 'a selected change shows its original and new text on the right');
      ok(await list.locator('li', { hasText: 'Prices include tax.' }).getByRole('button', { name: 'Undo change' }).textContent() === 'Undo' && await list.locator('li', { hasText: 'Prices include tax.' }).getByRole('button', { name: 'Go to change' }).count() === 1, 'each change has icon-only Undo and Go to change buttons with labels');
      await list.locator('li', { hasText: 'Prices include tax.' }).getByRole('button', { name: 'Go to change' }).click();
      await until(async () => await list.isHidden(), 3000, 'Go to change closes the panel');
      await highlighted('.fine', 'Go to change on this page', `${name}-goto.png`);
      list = await panel(page);
      await Promise.all([page.waitForURL(origin + '/about/'), list.locator('li', { hasText: 'We are hiring.' }).getByRole('button', { name: 'Go to change' }).click()]);
      await waitMode(page, 'edit');
      await until(async () => await text(page, '.closing') === 'Want to join us? We are hiring.', 8000, 'the other page applies its edits');
      await highlighted('.closing', 'Go to change on another page');
      ok(!(await page.evaluate(k => sessionStorage.getItem(k + ':goto'), KEY)), 'Go to change on another page clears its marker');
      await c.close();
    });

    // Page text editing is a website setting, off by default: with it off the launcher works as before and stored edits are not applied.
    await step('Website setting off', async () => {
      api.editing = false;
      const c = await context({}, { signedIn: false }), page = await open(c, '/');
      await page.waitForTimeout(500);
      await page.locator('[data-bugreporter] .launcher').click();
      await page.getByRole('dialog', { name: 'Enable bug reporting' }).waitFor();
      ok(await page.getByRole('menuitem', { name: 'Edit page text' }).count() === 0, 'with editing off for the website, the launcher opens the reporting dialog directly and offers no Edit page text');
      await page.keyboard.press('Escape');
      await page.evaluate(([k, url]) => localStorage.setItem(k, JSON.stringify({ v: 1, mode: 'edit', sending: null, pages: { [url]: { reportId: 'r-off', url: url + '/', title: '', note: '', captures: [], edits: [{ id: 'e-off', target: 'text', selector: 'h1', tag: 'h1', before: 'Cloud tools for growing teams', after: 'Edited while off', editedAt: new Date().toISOString() }] } } })), [CONTENT, origin]);
      await page.reload(); await page.locator('[data-bugreporter] .launcher').waitFor(); await page.waitForTimeout(1500);
      ok(!(await attr(page)) && await text(page, 'h1') === 'Cloud tools for growing teams' && await bar(page).isHidden() && await page.locator('[data-bugreporter] .count').isHidden(), 'stored edits are kept but not applied while editing is off');
      api.editing = true;
      await page.reload(); await waitMode(page, 'edit');
      ok(await attr(page) === 'edit' && await text(page, 'h1') === 'Edited while off', 'turning editing back on applies the stored edits again');
      await c.close();
    });

    // AC-14: without a fine pointer there is no Edit page text.
    if (profile.touch) await step('AC-14 no fine pointer', async () => {
      const c = await context(profile.touch), page = await open(c, '/');
      ok(!(await page.evaluate(() => matchMedia('(any-pointer: fine)').matches)), 'the touch configuration has no fine pointer');
      await page.locator('[data-bugreporter] .launcher').tap();
      await page.getByRole('dialog', { name: 'Enable bug reporting' }).waitFor();
      ok(await page.getByRole('menuitem', { name: 'Edit page text' }).count() === 0, 'AC-14: without a fine pointer the launcher opens the reporting dialog and offers no Edit page text');
      await page.getByRole('button', { name: 'Enable reporting', exact: true }).tap();
      await page.locator('[data-bugreporter] .launcher[aria-label="Bug reporting options"]').waitFor();
      ok((await launcherMenu(page)).join('|') === 'Report a bug|Reporting session|Sign out', 'AC-14: the active menu has no Edit page text without a fine pointer');
      await c.close();
    });
  } finally { await browser.close(); }
  summary.push({ browser: name, checks, errors, notes });
  assert.deepEqual(errors, [], `${name}: page errors`);
}

try {
  for (const name of requested) await run(name);
  console.log(JSON.stringify(summary, null, 2));
} finally { await new Promise(resolve => server.close(resolve)); }
