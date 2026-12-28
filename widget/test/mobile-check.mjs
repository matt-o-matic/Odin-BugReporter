import { chromium, webkit, devices } from 'playwright';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomFillSync } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import assert from 'node:assert/strict';

// Emulated phones and tablets plus the installed desktop Firefox. Capture is the real
// DOM render; the API is intercepted. Usage: node test/mobile-check.mjs [iphone|ipad|pixel|firefox]...
const service = 'http://127.0.0.1:4330';
const out = new URL('../../output/playwright/mobile/', import.meta.url), file = name => new URL(name, out).pathname.replace(/^\/(\w:)/, '$1');
await mkdir(out, { recursive: true });

function png(width, height, row) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) row(raw.subarray(y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1)), y);
  const chunk = (type, data) => { const head = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type), data]); head.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body)); return Buffer.concat([head, body, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}
const fill = color => row => { for (let i = 0; i < row.length; i += 3) row.set(color, i); };
const photo = png(80, 60, fill([90, 60, 30]));
// A phone-shaped native screenshot: colour bands with a dark status bar.
const portrait = png(1179, 2556, (row, y) => fill(y < 140 ? [30, 30, 30] : [[240, 240, 245], [40, 120, 220], [250, 250, 250], [220, 60, 60]][Math.floor(y / 600) % 4])(row));
const wide = png(40000, 200, row => { for (let x = 0; x < 40000; x++) row.set([x % 256, 80, 255 - (x % 256)], x * 3); });
const noisy = png(3600, 2400, row => randomFillSync(row));
await Promise.all([['portrait.png', portrait], ['wide.png', wide], ['noisy.png', noisy]].map(([name, data]) => writeFile(file(name), data)));

const fixture = driver => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mobile fixture</title>
<script>
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { return attachShadow.call(this, this.hasAttribute('data-bugreporter') ? { ...options, mode: 'open' } : options); };
  const key = 'bugreporter:${service}:project-a:site-a';
  if (!sessionStorage.getItem(key)) sessionStorage.setItem(key, JSON.stringify({ token: 'fixture-only', expiresAt: new Date(Date.now() + 3600000).toISOString(), enabled: true }));
  window.captureCalls = 0; window.hasGetDisplayMedia = Boolean(navigator.mediaDevices?.getDisplayMedia); window.fixtureErrors = [];
  if (navigator.mediaDevices) navigator.mediaDevices.getDisplayMedia = async () => { window.captureCalls++; throw new DOMException('Tab capture must not run here', 'NotAllowedError'); };
  addEventListener('error', e => fixtureErrors.push(e.message));
</script>
<script src="/widget.js" data-project="project-a" data-site="site-a" data-service="${service}"></script>
<style>body{margin:0;font:16px/1.25 system-ui}header{position:fixed;top:0;left:0;right:0;height:56px;background:rgb(200,30,30);color:#fff;z-index:5;font:20px/56px system-ui;padding:0 12px}main{padding:56px 0 48px}.band{height:400px;box-sizing:border-box}.sticky{position:sticky;top:56px;height:30px;background:rgb(60,60,60);z-index:4}.form{padding:20px 12px}.form input{display:block;width:200px;height:44px;box-sizing:border-box;font:20px system-ui;color:#000;background:#fff;border:1px solid #000;margin:0 0 12px}canvas,img{display:inline-block;vertical-align:top;margin-right:12px}.bar{position:fixed;left:0;right:0;bottom:0;height:48px;background:rgb(20,40,200);z-index:5}</style></head><body>
<header>Fixture header</header>
<main><section class="band" style="background:rgb(250,220,0)"></section><div><div class="sticky"></div><section class="band" style="background:rgb(0,200,200)"></section><section class="band form" style="background:rgb(220,0,220)"><input id="name" aria-label="Name"><canvas id="paint" width="100" height="60"></canvas><img id="photo" src="/photo.png" width="80" height="60" alt="Same-origin image"></section><section class="band" style="background:rgb(0,170,0)"></section><section class="band" style="background:rgb(255,140,0)"></section></div><section class="band" style="background:rgb(0,128,128)"></section></main><div class="bar"></div>
<script>
  const paint = document.querySelector('#paint').getContext('2d'); paint.fillStyle = 'rgb(10,120,60)'; paint.fillRect(0, 0, 100, 60);
  console.log('mobile fixture ready');
  const bands = [[56, 456, [250, 220, 0]], [486, 886, [0, 200, 200]], [886, 1286, [220, 0, 220]], [1286, 1686, [0, 170, 0]], [1686, 2086, [255, 140, 0]], [2086, 2486, [0, 128, 128]]];
  const docColor = y => bands.find(([top, bottom]) => y >= top && y < bottom)?.[2];
  window.fixture = {
    points() {
      const w = document.documentElement.clientWidth, h = document.documentElement.clientHeight, y = scrollY;
      return [{ name: 'fixed header', x: w - 12, y: 20, expect: [200, 30, 30] }, { name: 'stuck sticky bar', x: w - 12, y: 71, expect: [60, 60, 60] }, { name: 'band below header', x: w - 12, y: 120, expect: docColor(y + 120) }, { name: 'middle band', x: w - 60, y: Math.round(h / 2), expect: docColor(y + Math.round(h / 2)) }, { name: 'band above bar', x: w - 12, y: h - 100, expect: docColor(y + h - 100) }, { name: 'fixed bottom bar', x: w - 12, y: h - 24, expect: [20, 40, 200] }, { name: 'launcher spot shows bar only', x: w - 44, y: h - 44, expect: [20, 40, 200] }];
    },
    async sample(url) {
      const image = new Image(); image.src = url; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const g = canvas.getContext('2d', { willReadFrequently: true }); g.drawImage(image, 0, 0);
      const ratio = image.naturalWidth / document.documentElement.clientWidth, px = (x, y) => Array.from(g.getImageData(Math.round(x * ratio), Math.round(y * ratio), 1, 1).data.slice(0, 3));
      const centre = el => { const r = el.getBoundingClientRect(); return px(r.left + r.width / 2, r.top + r.height / 2); };
      const input = document.querySelector('#name').getBoundingClientRect(), data = g.getImageData(Math.round(input.left * ratio) + 4, Math.round(input.top * ratio) + 4, Math.round(input.width * ratio) - 8, Math.round(input.height * ratio) - 8).data;
      let dark = 0; for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 200) dark++;
      return { width: image.naturalWidth, height: image.naturalHeight, ratio, clientWidth: document.documentElement.clientWidth, clientHeight: document.documentElement.clientHeight, scrollY, points: this.points().map(p => ({ ...p, actual: px(p.x, p.y) })), inputDark: dark, canvas: centre(document.querySelector('#paint')), photo: centre(document.querySelector('#photo')) };
    }
  };
</script>${driver ? `<script>
  const until = (fn, ms = 30000) => new Promise((resolve, reject) => { const start = Date.now(), timer = setInterval(() => { let value; try { value = fn(); } catch {} if (value) { clearInterval(timer); resolve(value); } else if (Date.now() - start > ms) { clearInterval(timer); reject(new Error('Timed out: ' + fn)); } }, 50); });
  addEventListener('load', async () => {
    const result = { userAgent: navigator.userAgent };
    try {
      const root = await until(() => document.querySelector('[data-bugreporter]')?.shadowRoot?.querySelector('.launcher') && document.querySelector('[data-bugreporter]').shadowRoot);
      document.querySelector('#name').value = 'Typed by tester'; scrollTo(0, 700); await new Promise(r => setTimeout(r, 200));
      root.querySelector('.launcher').click(); await until(() => !root.querySelector('.reporter-menu').hidden); root.querySelector('[data-report]').click();
      const choice = await until(() => root.querySelector('dialog[aria-label="Add a screenshot"]'));
      const statuses = []; new MutationObserver(() => statuses.push(choice.querySelector('.capture-status')?.textContent)).observe(choice, { subtree: true, childList: true, characterData: true });
      [...choice.querySelectorAll('footer button')].find(b => b.textContent === 'Capture this page').click();
      const img = await until(() => { const i = root.querySelector('dialog[aria-label="Bug report editor"] .preview img'); return i?.src?.startsWith('data:image/png') && i; });
      Object.assign(result, { statuses, sample: await fixture.sample(img.src), inputValue: document.querySelector('#name').value });
      const description = root.querySelector('[data-description]'); description.focus(); description.querySelector('p').textContent = 'Captured from desktop Firefox';
      await new Promise(r => setTimeout(r, 100)); root.querySelector('[data-review]').click();
      const review = await until(() => root.querySelector('dialog[aria-label="Review before sending"]'), 5000).catch(() => { throw new Error('Review did not open: ' + root.querySelector('.error')?.textContent); });
      [...review.querySelectorAll('footer button')].find(b => b.textContent === 'Send report').click();
      await until(() => root.querySelector('dialog[aria-label="Report received"]'));
    } catch (error) { result.error = error.message; }
    Object.assign(result, { captureCalls, hasGetDisplayMedia, errors: fixtureErrors });
    await fetch('/firefox-result', { method: 'POST', body: JSON.stringify(result) });
  });
</script>` : ''}</body></html>`;

let finishFirefox, firefoxPayload;
const firefoxResult = new Promise(resolve => finishFirefox = resolve);
const server = createServer(async (req, res) => {
  const path = new URL(req.url, service).pathname;
  if (path === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(fixture(new URL(req.url, service).searchParams.get('driver'))); }
  if (path === '/photo.png') { res.setHeader('Content-Type', 'image/png'); return res.end(photo); }
  if (path === '/firefox-result') { let body = ''; for await (const chunk of req) body += chunk; finishFirefox(JSON.parse(body)); return res.end('ok'); }
  // The Firefox run cannot use Playwright interception, so this server answers its API calls.
  if (path.startsWith('/api/')) { let body = ''; for await (const chunk of req) body += chunk; res.setHeader('Content-Type', 'application/json'); if (path.endsWith('/reports')) { firefoxPayload = JSON.parse(body); return res.end(JSON.stringify({ report: { id: 'firefox-1' }, replayed: false })); } return res.end(JSON.stringify({ expiresAt: new Date(Date.now() + 3600000).toISOString(), identity: { id: 'fixture' }, reportingEnabled: true })); }
  try { const data = await readFile(new URL('../dist' + path, import.meta.url)); res.setHeader('Content-Type', 'text/javascript'); res.end(data); } catch { res.statusCode = 404; res.end(); }
});
await new Promise(resolve => server.listen(4330, '127.0.0.1', resolve));

const innerWidthOf = size => size.width;
const close = (a, b, tolerance = 14) => a && b && a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
const iPadOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';
const profiles = {
  iphone: { label: 'WebKit iPhone 15 at 390x844', type: webkit, options: { ...devices['iPhone 15'], viewport: { width: 390, height: 844 } }, touch: 'synthetic PointerEvent (pointerType touch)' },
  // Playwright WebKit reports maxTouchPoints 0; a real iPad reports 5 alongside its Mac user agent.
  ipad: { label: 'WebKit iPad (gen 7) with iPadOS Macintosh UA at 820x1180', type: webkit, options: { ...devices['iPad (gen 7)'], viewport: { width: 820, height: 1180 }, userAgent: iPadOS }, init: () => Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 5 }), touch: 'synthetic PointerEvent (pointerType touch)' },
  pixel: { label: 'Chromium Pixel 7', type: chromium, launch: { channel: 'chrome' }, options: devices['Pixel 7'], touch: 'CDP Input.dispatchTouchEvent' },
};
const requested = process.argv.slice(2).length ? process.argv.slice(2) : ['iphone', 'ipad', 'pixel', 'firefox'];
const summary = [];

async function runProfile(name) {
  const profile = profiles[name], browser = await profile.type.launch({ headless: true, ...profile.launch });
  const context = await browser.newContext(profile.options), page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const payloads = [];
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/reports')) { payloads.push(route.request().postDataJSON()); return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ report: { id: `${name}-${payloads.length}` }, replayed: false }) }); }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ expiresAt: new Date(Date.now() + 3600000).toISOString(), identity: { id: 'fixture' }, reportingEnabled: true }) });
  });
  const cdp = profile.type === chromium ? await context.newCDPSession(page) : null;
  // Synthetic WebKit pointers are not active pointers, so capture would throw NotFoundError. Real touches capture normally.
  if (!cdp) await page.addInitScript(() => { const capture = Element.prototype.setPointerCapture; Element.prototype.setPointerCapture = function(id) { try { capture.call(this, id); } catch (error) { if (error.name !== 'NotFoundError') throw error; } }; });
  if (profile.init) await page.addInitScript(profile.init);
  let checks = 0; const ok = (value, message) => { assert.ok(value, `${name}: ${message}`); checks++; };
  const shot = step => page.screenshot({ path: file(`${name}-${step}.png`) });
  const root = '[data-bugreporter]';
  const centre = async locator => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
  const tap = locator => locator.tap();
  // Chromium gets real touch input through CDP. WebKit has no touch-drag API, so it receives touch PointerEvents.
  async function drag(from, to, steps = 8) {
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from.x, y: from.y, id: 1 }] });
      for (let i = 1; i <= steps; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      // Emulated Chromium drops the click of a tap that follows a CDP touch drag within about 800 ms.
      await page.waitForTimeout(900);
    } else await page.evaluate(({ from, to, steps }) => {
      // The editor captures the pointer on its scene, so later events go there, as they would for a captured real touch.
      const shadow = document.querySelector('[data-bugreporter]').shadowRoot, target = shadow.elementFromPoint(from.x, from.y), captured = shadow.querySelector('.scene');
      const event = (type, x, y) => new PointerEvent(type, { bubbles: true, composed: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, width: 10, height: 10 });
      target.dispatchEvent(event('pointerdown', from.x, from.y));
      for (let i = 1; i <= steps; i++) captured.dispatchEvent(event('pointermove', from.x + (to.x - from.x) * i / steps, from.y + (to.y - from.y) * i / steps));
      captured.dispatchEvent(event('pointerup', to.x, to.y));
    }, { from, to, steps });
    await page.waitForTimeout(50);
  }
  // Two fingers: a0 and b0 land (a0 first, optionally moving to `lead` before b0 lands), then move to a1 and b1.
  async function pinch(a0, b0, a1, b1, lead) {
    const steps = 10, lerp = (p, q, t) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t }), start = lead || a0;
    if (cdp) {
      const send = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, i) => ({ x: p.x, y: p.y, id: i + 1 })) });
      await send('touchStart', [a0]);
      if (lead) for (let i = 1; i <= 4; i++) await send('touchMove', [lerp(a0, lead, i / 4)]);
      await send('touchStart', [start, b0]);
      for (let i = 1; i <= steps; i++) await send('touchMove', [lerp(start, a1, i / steps), lerp(b0, b1, i / steps)]);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(900);
    } else await page.evaluate(({ a0, b0, a1, b1, lead, start, steps }) => {
      const shadow = document.querySelector('[data-bugreporter]').shadowRoot, ws = shadow.querySelector('.workspace'), lerp = (p, q, t) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
      const event = (type, id, p) => new PointerEvent(type, { bubbles: true, composed: true, cancelable: true, pointerId: id, pointerType: 'touch', isPrimary: id === 7, clientX: p.x, clientY: p.y, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, width: 10, height: 10 });
      shadow.elementFromPoint(a0.x, a0.y).dispatchEvent(event('pointerdown', 7, a0));
      if (lead) for (let i = 1; i <= 4; i++) ws.dispatchEvent(event('pointermove', 7, lerp(a0, lead, i / 4)));
      shadow.elementFromPoint(b0.x, b0.y).dispatchEvent(event('pointerdown', 8, b0));
      for (let i = 1; i <= steps; i++) { ws.dispatchEvent(event('pointermove', 7, lerp(start, a1, i / steps))); ws.dispatchEvent(event('pointermove', 8, lerp(b0, b1, i / steps))); }
      ws.dispatchEvent(event('pointerup', 8, b1)); ws.dispatchEvent(event('pointerup', 7, a1));
    }, { a0, b0, a1, b1, lead, start, steps });
    await page.waitForTimeout(50);
  }
  const pageScale = () => page.evaluate(() => visualViewport.scale);
  const imageAt = p => page.evaluate(p => { const r = document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.scene').getBoundingClientRect(); return { x: (p.x - r.left) / r.width, y: (p.y - r.top) / r.height }; }, p);
  const zoomText = () => page.locator(`${root} [data-zoom]`).evaluate(s => s.selectedOptions[0].textContent);
  // A visible point on the screenshot with nothing within 40px, since touch input snaps to nearby targets.
  const emptyPoint = () => page.evaluate(() => {
    const shadow = document.querySelector('[data-bugreporter]').shadowRoot, scene = shadow.querySelector('.scene'), w = shadow.querySelector('.workspace').getBoundingClientRect(), r = scene.getBoundingClientRect();
    const left = Math.max(w.left, r.left) + 10, top = Math.max(w.top, r.top) + 10, right = Math.min(w.right, r.right) - 10, bottom = Math.min(w.bottom, r.bottom) - 10;
    for (let y = bottom; y > top; y -= 12) for (let x = right; x > left; x -= 12) if ([[0, 0], [-32, -32], [32, -32], [-32, 32], [32, 32], [0, -40], [0, 40], [-40, 0], [40, 0]].every(([dx, dy]) => shadow.elementFromPoint(x + dx, y + dy) === scene)) return { x, y };
  });
  const marks = () => page.locator('.marks [data-id]').count();
  const draftImage = () => page.evaluate(() => document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.preview img, .base')?.src);
  try {
    await page.goto(service);
    const launcher = page.getByRole('button', { name: 'Bug reporting options', exact: true });
    await launcher.waitFor();
    const facts = await page.evaluate(() => ({ coarse: matchMedia('(pointer: coarse)').matches, hover: matchMedia('(hover: hover)').matches, maxTouchPoints: navigator.maxTouchPoints, hasGetDisplayMedia }));
    const launcherStyle = await page.locator(`${root} .launcher`).evaluate(e => { const s = getComputedStyle(e); return { userSelect: s.userSelect || s.webkitUserSelect, webkitUserSelect: s.webkitUserSelect, callout: s.webkitTouchCallout, opacity: s.opacity, right: s.right }; });
    ok(launcherStyle.opacity === '0.3' && [launcherStyle.userSelect, launcherStyle.webkitUserSelect].includes('none') && launcherStyle.right === '20px', `launcher keeps 0.3 idle opacity, suppresses selection, and sits 20px plus the safe area from the edge (${JSON.stringify(launcherStyle)})`);
    await page.locator('#name').tap(); await page.keyboard.type('Typed by tester');
    await page.evaluate(() => { document.activeElement.blur(); scrollTo(0, 700); });
    await page.waitForTimeout(200);

    await tap(launcher);
    await page.getByRole('menu', { name: 'Bug reporting', exact: true }).waitFor();
    ok((await page.getByRole('menuitem').allTextContents()).join('|') === 'Report a bug|Reporting session|Sign out', 'launcher menu lists reporting, session controls and sign-out');
    await shot('menu');
    await tap(page.getByRole('menuitem', { name: 'Reporting session', exact: true }));
    await page.getByRole('dialog', { name: 'Reporting session' }).waitFor();
    ok(await page.getByRole('button', { name: 'End reporting', exact: true }).isVisible() && await page.getByRole('button', { name: 'Reload this tab', exact: true }).isVisible(), 'session controls reachable by touch without a right-click');
    await tap(page.getByRole('button', { name: 'Continue', exact: true }));

    await tap(launcher); await tap(page.getByRole('menuitem', { name: 'Report a bug', exact: true }));
    const choice = page.getByRole('dialog', { name: 'Add a screenshot' }); await choice.waitFor();
    ok(await page.evaluate(() => captureCalls) === 0, 'no tab capture is attempted');
    await shot('choice');
    // Simulated render failure: the next SVG serialization throws.
    await page.evaluate(() => { const original = XMLSerializer.prototype.serializeToString; XMLSerializer.prototype.serializeToString = function() { XMLSerializer.prototype.serializeToString = original; throw new Error('Synthetic render failure.'); }; });
    await tap(page.getByRole('button', { name: 'Capture this page', exact: true }));
    await choice.getByRole('alert').filter({ hasText: 'Use a screenshot instead' }).waitFor();
    ok(await page.getByRole('button', { name: 'Use a screenshot', exact: true }).isEnabled() && await page.evaluate(() => document.querySelector('[data-bugreporter]').shadowRoot.activeElement?.textContent) === 'Use a screenshot', 'render failure keeps the dialog usable and points to Use a screenshot');
    await shot('render-failure');
    const input = page.locator(`${root} [data-screenshot]`);
    ok(await input.getAttribute('accept') === 'image/*', 'screenshot input opens the image picker');
    await input.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
    await choice.getByRole('alert').filter({ hasText: 'notes.txt is not an image' }).waitFor();
    ok(true, 'non-image file is rejected with a clear message');
    await input.setInputFiles(file('wide.png'));
    await page.getByRole('dialog', { name: 'Bug report editor' }).waitFor();
    const wideDraft = await page.evaluate(async () => { const img = document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.preview img'); await new Promise(r => img.complete && img.naturalWidth ? r() : img.addEventListener('load', r, { once: true })); return { width: img.naturalWidth, height: img.naturalHeight, png: img.src.startsWith('data:image/png') }; });
    ok(wideDraft.png && wideDraft.width === 32767 && wideDraft.height === Math.round(200 * 32767 / 40000), `40000px image is scaled to 32767px wide (${wideDraft.width}x${wideDraft.height})`);
    await tap(page.getByRole('button', { name: 'Close report and keep draft' }));

    await tap(launcher); await tap(page.getByRole('menuitem', { name: 'Report a bug', exact: true }));
    await page.getByRole('dialog', { name: 'Unsent report' }).waitFor();
    await tap(page.getByRole('button', { name: 'Replace with new capture', exact: true }));
    await choice.waitFor();
    await page.locator(`${root} [data-screenshot]`).setInputFiles(file('noisy.png'));
    await page.getByRole('dialog', { name: 'Bug report editor' }).waitFor();
    const noisyDraft = await page.evaluate(async () => { const img = document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.preview img'); while (!img.src.startsWith('data:')) await new Promise(r => setTimeout(r, 50)); await img.decode(); return { width: img.naturalWidth, height: img.naturalHeight, bytes: Math.ceil((img.src.length - img.src.indexOf(',') - 1) * 3 / 4) }; });
    ok(noisyDraft.width < 3600 && Math.abs(noisyDraft.width / noisyDraft.height - 1.5) < .01 && noisyDraft.bytes <= 20 * 1024 * 1024, `image over 20 MiB as PNG is scaled down within the limit, keeping its shape (${noisyDraft.width}x${noisyDraft.height}, ${(noisyDraft.bytes / 1048576).toFixed(1)} MiB)`);
    await tap(page.getByRole('button', { name: 'Close report and keep draft' }));

    await tap(launcher); await tap(page.getByRole('menuitem', { name: 'Report a bug', exact: true }));
    await tap(page.getByRole('button', { name: 'Replace with new capture', exact: true }));
    await choice.waitFor();
    await page.evaluate(() => { const shadow = document.querySelector('[data-bugreporter]').shadowRoot, d = shadow.querySelector('dialog[aria-label="Add a screenshot"]'); window.statuses = []; new MutationObserver(() => statuses.push(d.querySelector('.capture-status').textContent)).observe(d, { subtree: true, childList: true, characterData: true }); });
    const started = Date.now();
    await tap(page.getByRole('button', { name: 'Capture this page', exact: true }));
    await page.getByRole('dialog', { name: 'Bug report editor' }).waitFor();
    const renderMs = Date.now() - started;
    ok((await page.evaluate(() => statuses)).includes('Capturing this page…'), 'progress shows while the page renders');
    const src = await page.waitForFunction(() => { const s = document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.preview img')?.src; return s?.startsWith('data:image/png') && s; }).then(h => h.jsonValue());
    const sample = await page.evaluate(src => fixture.sample(src), src);
    await writeFile(file(`${name}-page-capture.png`), Buffer.from(src.split(',')[1], 'base64'));
    ok(sample.scrollY === 700 && await page.locator('#name').inputValue() === 'Typed by tester', 'render leaves scroll position and form value unchanged');
    ok(Math.abs(sample.ratio - Math.min(await page.evaluate(() => devicePixelRatio), 2)) < .01 && sample.height === Math.round(sample.clientHeight * sample.ratio), `PNG is the viewport at min(devicePixelRatio, 2) (${sample.width}x${sample.height})`);
    for (const p of sample.points) ok(close(p.actual, p.expect), `${p.name} at (${p.x}, ${p.y}) is ${p.expect} in the render (got ${p.actual})`);
    ok(sample.inputDark > 60, `typed input value is drawn (${sample.inputDark} dark pixels)`);
    ok(close(sample.canvas, [10, 120, 60]), `canvas content is kept (${sample.canvas})`);
    ok(close(sample.photo, [90, 60, 30]), `same-origin image is kept (${sample.photo})`);
    await shot('side-panel');

    await page.getByRole('textbox', { name: 'What went wrong?' }).tap(); await page.keyboard.type('Checkout button is hidden behind the bottom bar.');
    await tap(page.getByRole('button', { name: 'Expand screenshot to annotate' }));
    const editorDialog = page.getByRole('dialog', { name: 'Bug report editor' });
    const layout = await editorDialog.evaluate(d => { const ws = d.querySelector('.workspace'), w = ws.getBoundingClientRect(), s = d.querySelector('.scene').getBoundingClientRect(), r = d.getBoundingClientRect(); return { dialog: [r.left, r.top, r.width, r.height], inner: [innerWidth, innerHeight], aside: getComputedStyle(d.querySelector('aside')).display, fits: s.left >= w.left && s.top >= w.top && s.right <= w.right && s.bottom <= w.bottom && ws.scrollHeight <= ws.clientHeight + 1 && ws.scrollWidth <= ws.clientWidth + 1, hint: d.querySelector('.hint').textContent, tooltip: getComputedStyle(d.querySelector('.control-tooltip')).display }; });
    ok(layout.dialog[0] === 0 && Math.abs(layout.dialog[2] - layout.inner[0]) < 1 && Math.abs(layout.dialog[3] - layout.inner[1]) < 2 && layout.aside === 'none', `annotation mode fills the screen and hides the description (${layout.dialog})`);
    ok(layout.fits, 'Fit shows the whole screenshot without scrolling');
    ok(!facts.coarse || layout.hint.includes('Tap a mark'), `touch wording on coarse pointers (coarse: ${facts.coarse})`);
    await shot('annotate');

    const scene = page.locator(`${root} .scene`); let box = await scene.boundingBox();
    const at = (fx, fy) => ({ x: box.x + box.width * fx, y: box.y + box.height * fy });
    await tap(page.getByRole('button', { name: 'Arrow', exact: true }));
    ok(await page.locator(`${root} [data-tool="arrow"] .control-tooltip`).evaluate(e => getComputedStyle(e).display) === 'none' || facts.hover, 'tooltip does not stick after a tap');
    await drag(at(.15, .15), at(.6, .3));
    ok(await marks() === 1, 'arrow drawn by touch');
    await tap(page.getByRole('button', { name: 'Highlight', exact: true }));
    await drag(at(.2, .5), at(.7, .65));
    ok(await marks() === 2, 'highlight drawn by touch');
    const before = await page.locator(`${root} .marks rect`).evaluate(r => ({ x: +r.getAttribute('x'), w: +r.getAttribute('width') }));
    await drag(at(.45, .58), at(.55, .62));
    const moved = await page.locator(`${root} .marks rect`).evaluate(r => ({ x: +r.getAttribute('x'), w: +r.getAttribute('width') }));
    ok(moved.x > before.x + 5 && Math.abs(moved.w - before.w) < 1, `highlight selected and moved by touch (x ${before.x.toFixed(0)} -> ${moved.x.toFixed(0)})`);
    const resizeHandle = await centre(page.getByRole('button', { name: 'Resize selected annotation' }));
    await drag(resizeHandle, { x: resizeHandle.x - 30, y: resizeHandle.y + 20 });
    const resized = await page.locator(`${root} .marks rect`).evaluate(r => +r.getAttribute('width'));
    ok(resized < moved.w - 5, `highlight resized by touch (${moved.w.toFixed(0)} -> ${resized.toFixed(0)})`);
    await tap(page.getByRole('button', { name: 'Text', exact: true }));
    const textPoint = at(.05, .35); await page.touchscreen.tap(textPoint.x, textPoint.y);
    const textbox = page.getByRole('textbox', { name: 'Text annotation' }); await textbox.waitFor();
    const narrow = await page.locator(`${root} .workspace`).evaluate(w => w.clientWidth < 600), textStart = await textbox.boundingBox();
    ok(!narrow || (textStart.width <= 181 && textStart.height <= 40), `narrow workspace starts a one-line text box (${textStart.width.toFixed(0)}x${textStart.height.toFixed(0)}, narrow: ${narrow})`);
    await page.keyboard.type('Hidden button');
    ok((await textbox.innerText()).includes('Hidden button'), 'text annotation typed after a tap');
    await page.keyboard.type(' sits behind the fixed bottom bar on the checkout page, so nobody can tap it');
    const grown = await textbox.evaluate(el => ({ height: el.getBoundingClientRect().height, clipped: el.scrollHeight > el.clientHeight + 1 }));
    const handleGap = await page.evaluate(() => { const shadow = document.querySelector('[data-bugreporter]').shadowRoot, h = shadow.querySelector('[data-handle="resize"]').getBoundingClientRect(), t = shadow.activeElement.getBoundingClientRect(); return Math.abs(h.top + h.height / 2 - t.bottom); });
    ok(handleGap < 3, `the resize handle follows the growing box (${handleGap.toFixed(1)}px from its bottom)`);
    ok(grown.height > textStart.height + 10 && !grown.clipped, `text box grows with its content instead of clipping (${textStart.height.toFixed(0)} -> ${grown.height.toFixed(0)}px)`);
    await shot('text-typing');
    // Simulate an on-screen keyboard: only the visual viewport shrinks.
    const keyboard = await page.evaluate(async () => {
      const shadow = document.querySelector('[data-bugreporter]').shadowRoot, real = visualViewport, d = shadow.querySelector('dialog[aria-label="Bug report editor"]');
      const height = Math.round(innerHeight * .5), fake = new EventTarget();
      for (const key of ['width', 'offsetLeft', 'offsetTop', 'scale', 'pageLeft', 'pageTop']) Object.defineProperty(fake, key, { get: () => real[key] });
      Object.defineProperty(fake, 'height', { get: () => height });
      // The editor subscribed to the real object; forward a resize from it with the fake values in place.
      const own = Object.getOwnPropertyDescriptor(window, 'visualViewport'), restore = () => own ? Object.defineProperty(window, 'visualViewport', own) : delete window.visualViewport;
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: fake });
      real.dispatchEvent(new Event('resize'));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rect = d.getBoundingClientRect(), text = shadow.activeElement.getBoundingClientRect();
      window.restoreKeyboard = async () => { restore(); real.dispatchEvent(new Event('resize')); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); };
      const el = shadow.activeElement, fontPx = parseFloat(getComputedStyle(el).fontSize) * el.getBoundingClientRect().width / el.offsetWidth;
      return { height, dialogBottom: rect.bottom, textTop: text.top, textBottom: text.bottom, fontPx, focused: el?.getAttribute('aria-label') };
    });
    // The keyboard itself is not drawn: everything below the returned height would be covered by it.
    await shot('text-keyboard');
    await page.evaluate(() => restoreKeyboard());
    ok(keyboard.dialogBottom <= keyboard.height + 1 && keyboard.textBottom > 0 && keyboard.textBottom <= keyboard.height && keyboard.focused === 'Text annotation' && keyboard.fontPx >= 15, `editor fits above a simulated keyboard, the end of the text box stays visible, and the text keeps its size (${JSON.stringify(keyboard)})`);
    const textFocused = () => page.evaluate(() => document.querySelector('[data-bugreporter]').shadowRoot.activeElement?.getAttribute('aria-label') === 'Text annotation');
    let outside = await emptyPoint(); await page.touchscreen.tap(outside.x, outside.y);
    ok(!await textFocused(), 'tapping outside ends text editing');
    const textMoveFrom = await centre(textbox), textLeft = await textbox.evaluate(el => parseFloat(el.style.left)), countBeforeMove = await page.locator(`${root} .text-mark`).count();
    await drag(textMoveFrom, { x: textMoveFrom.x + 30, y: textMoveFrom.y - 40 });
    ok(await textbox.evaluate(el => parseFloat(el.style.left)) > textLeft + 5 && !await textFocused() && await page.locator(`${root} .text-mark`).count() === countBeforeMove, 'dragging the text body moves it without editing');
    const textTap = await centre(textbox); await page.touchscreen.tap(textTap.x, textTap.y);
    await page.waitForFunction(() => document.querySelector('[data-bugreporter]').shadowRoot.activeElement?.getAttribute('aria-label') === 'Text annotation');
    await page.keyboard.type('!');
    ok((await textbox.innerText()).endsWith('tap it!'), `a tap edits the text with the caret at the end (${JSON.stringify(await textbox.innerText())})`);
    outside = await emptyPoint(); await page.touchscreen.tap(outside.x, outside.y);
    ok(!await textFocused(), 'tapping outside ends editing again');
    await tap(page.getByRole('button', { name: 'Text', exact: true }));
    outside = await emptyPoint(); await page.touchscreen.tap(outside.x, outside.y);
    await page.waitForFunction(() => document.querySelector('[data-bugreporter]').shadowRoot.querySelectorAll('.text-mark').length === 2);
    outside = await emptyPoint(); await page.touchscreen.tap(outside.x, outside.y);
    ok(await page.locator(`${root} .text-mark`).count() === 1, 'an empty text box is removed when editing ends');
    await tap(page.getByRole('button', { name: 'Select', exact: true }));
    await page.getByLabel('Zoom', { exact: true }).selectOption('2');
    const workspace = page.locator(`${root} .workspace`);
    const scroll0 = await workspace.evaluate(w => ({ top: w.scrollTop, left: w.scrollLeft, maxTop: w.scrollHeight - w.clientHeight }));
    const panFrom = await emptyPoint();
    ok(await page.evaluate(p => document.querySelector('[data-bugreporter]').shadowRoot.elementFromPoint(p.x, p.y)?.classList.contains('scene'), panFrom) && scroll0.maxTop > 0, 'zoomed screenshot overflows and the pan start is empty canvas');
    const marksBefore = await marks();
    await drag(panFrom, { x: panFrom.x - 60, y: panFrom.y - 150 });
    const scroll1 = await workspace.evaluate(w => ({ top: w.scrollTop, left: w.scrollLeft }));
    ok(scroll1.top > scroll0.top + 50 && await marks() === marksBefore, `dragging empty canvas pans the zoomed screenshot (scrollTop ${scroll0.top} -> ${scroll1.top})`);
    await shot('annotate-zoomed');
    await page.getByLabel('Zoom', { exact: true }).selectOption('1');
    await shot('annotate-marks');
    // Pinch on the screenshot while the first finger is already drawing an arrow.
    await tap(page.getByRole('button', { name: 'Arrow', exact: true }));
    const marksBeforePinch = await marks(), fitWidth = (await scene.boundingBox()).width, sceneBox = await scene.boundingBox();
    const c = { x: sceneBox.x + sceneBox.width / 2, y: sceneBox.y + sceneBox.height / 2 }, lead = { x: c.x - 50, y: c.y + 10 }, anchorPoint = { x: (lead.x + c.x + 30) / 2, y: (lead.y + c.y) / 2 };
    const anchor = await imageAt(anchorPoint);
    await pinch({ x: c.x - 30, y: c.y }, { x: c.x + 30, y: c.y }, { x: c.x - 100, y: c.y }, { x: c.x + 100, y: c.y }, lead);
    const pinched = { width: (await scene.boundingBox()).width, label: await zoomText(), scale: await pageScale(), marks: await marks(), at: await imageAt(c) };
    ok(Math.abs(pinched.width / fitWidth - 2.48) < .15 && /^2\d\d%$/.test(pinched.label), `two-finger pinch zooms the screenshot (${(pinched.width / fitWidth).toFixed(2)}x, label ${pinched.label})`);
    ok(pinched.scale === 1, `pinching the screenshot leaves the page unzoomed (visualViewport.scale ${pinched.scale})`);
    ok(pinched.marks === marksBeforePinch && await page.locator(`${root} [data-selection]`).inputValue() === '', 'the arrow the first finger started is discarded and nothing stays selected');
    ok(Math.abs(pinched.at.x - anchor.x) < .02 && Math.abs(pinched.at.y - anchor.y) < .02, `the point under the fingers stays under them (${JSON.stringify(anchor)} -> ${JSON.stringify(pinched.at)})`);
    await shot('pinch-250');
    await page.getByLabel('Zoom', { exact: true }).selectOption('1');
    const padBox = await page.locator(`${root} .workspace`).boundingBox(), fitBox = await scene.boundingBox(), padPoint = { x: (padBox.x + fitBox.x) / 2, y: fitBox.y + fitBox.height / 2 };
    ok(await page.evaluate(p => document.querySelector('[data-bugreporter]').shadowRoot.elementFromPoint(p.x, p.y)?.classList.contains('workspace'), padPoint), 'first pinch finger lands on the workspace padding');
    await pinch(padPoint, { x: fitBox.x + fitBox.width / 2, y: padPoint.y }, { x: padBox.x + 2, y: padPoint.y }, { x: fitBox.x + fitBox.width, y: padPoint.y });
    const padZoom = (await scene.boundingBox()).width / fitBox.width;
    ok(padZoom > 1.2 && await pageScale() === 1 && await marks() === marksBeforePinch, `a pinch that starts on the padding zooms the screenshot (${padZoom.toFixed(2)}x)`);
    await page.getByLabel('Zoom', { exact: true }).selectOption('1');
    await tap(page.getByRole('button', { name: 'Select', exact: true }));
    if (cdp) {
      // These two pinches zoomed the host page before the fix.
      const tools = await page.locator(`${root} .tools`).boundingBox(), ty = tools.y + 22, tx = tools.x + tools.width / 2;
      await pinch({ x: tx - 20, y: ty }, { x: tx + 20, y: ty }, { x: tx - 120, y: ty + 5 }, { x: tx + 120, y: ty + 5 });
      ok(await pageScale() === 1, 'a two-finger pinch on the toolbar does not zoom the page');
      await cdp.send('Input.synthesizePinchGesture', { x: tx, y: ty, scaleFactor: 2, gestureSourceType: 'touch' });
      await page.waitForTimeout(300);
      ok(await pageScale() === 1, 'a synthesized pinch over the toolbar does not zoom the page');
    }

    await tap(page.getByRole('button', { name: 'Back to report' }));
    const description = page.getByRole('textbox', { name: 'What went wrong?' });
    await description.tap();
    const descriptionKeyboard = await page.evaluate(async () => {
      const shadow = document.querySelector('[data-bugreporter]').shadowRoot, real = visualViewport, body = shadow.querySelector('.editor-body');
      body.scrollTop = 0;
      const height = Math.round(innerHeight * .45), fake = new EventTarget();
      for (const key of ['width', 'offsetLeft', 'offsetTop', 'scale']) Object.defineProperty(fake, key, { get: () => real[key] });
      Object.defineProperty(fake, 'height', { get: () => height });
      const own = Object.getOwnPropertyDescriptor(window, 'visualViewport'), restore = () => own ? Object.defineProperty(window, 'visualViewport', own) : delete window.visualViewport;
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: fake });
      const startTop = shadow.activeElement.getBoundingClientRect().top;
      real.dispatchEvent(new Event('resize'));
      await new Promise(r => setTimeout(r, 300));
      const top = shadow.activeElement.getBoundingClientRect().top;
      restore(); real.dispatchEvent(new Event('resize'));
      return { height, startTop, top, focused: shadow.activeElement.getAttribute('aria-label') };
    });
    ok(descriptionKeyboard.focused === 'What went wrong?' && descriptionKeyboard.top < descriptionKeyboard.height - 20, `description scrolls above a simulated keyboard (${JSON.stringify(descriptionKeyboard)})`);
    await tap(page.getByRole('button', { name: 'Review report' }));
    const review = page.getByRole('dialog', { name: 'Review before sending' }); await review.waitFor();
    ok(await review.locator('.review-image').evaluate(i => i.getBoundingClientRect().height <= innerHeight * .6 + 1), 'review image height is bounded');
    await shot('review');
    await tap(page.getByRole('button', { name: 'Send report', exact: true }));
    await page.getByRole('dialog', { name: 'Report received' }).waitFor();
    const sent = payloads.at(-1), env = sent.environment;
    ok(env.capture === 'page' && env.device && env.device.screen.width > 0 && env.device.devicePixelRatio > 0 && typeof env.device.maxTouchPoints === 'number' && 'orientation' in env.device && env.device.visualViewport?.width > 0 && env.pageUrl && env.userAgent && env.viewport.width > 0, `payload records capture: page and device facts (${JSON.stringify(env.device)})`);
    ok(sent.originalScreenshot === src && sent.screenshot !== src && sent.annotations.length === 3 && sent.annotations.some(m => m.type === 'text' && m.text.includes('Hidden button')), 'payload carries the page render and the touch annotations');
    ok(sent.logs.some(l => JSON.stringify(l).includes('mobile fixture ready')), 'logs are attached');
    await tap(page.getByRole('button', { name: 'Done', exact: true }));

    await tap(launcher); await tap(page.getByRole('menuitem', { name: 'Report a bug', exact: true }));
    await choice.waitFor();
    await page.locator(`${root} [data-screenshot]`).setInputFiles(file('portrait.png'));
    await page.getByRole('dialog', { name: 'Bug report editor' }).waitFor();
    await tap(page.getByRole('button', { name: 'Expand screenshot to annotate' }));
    const portraitFit = await editorDialog.evaluate(d => { const ws = d.querySelector('.workspace'), w = ws.getBoundingClientRect(), s = d.querySelector('.scene').getBoundingClientRect(), img = d.querySelector('.base'); return { natural: [img.naturalWidth, img.naturalHeight], fits: s.top >= w.top && s.bottom <= w.bottom && s.right <= w.right && ws.scrollHeight <= ws.clientHeight + 1 }; });
    ok(portraitFit.natural[0] === 1179 && portraitFit.natural[1] === 2556 && portraitFit.fits, `portrait screenshot keeps its pixels and Fit shows all of it (${portraitFit.natural})`);
    await scene.waitFor(); box = await scene.boundingBox();
    await tap(page.getByRole('button', { name: 'Arrow', exact: true }));
    await drag(at(.3, .3), at(.7, .5));
    ok(await marks() === 1, 'arrow drawn on the chosen screenshot');
    await shot('portrait-annotate');
    if (cdp) {
      // The tester zoomed the host page before reporting. Dialogs must map onto the visible area at normal size.
      await tap(page.getByRole('button', { name: 'Close report and keep draft' }));
      await page.waitForFunction(() => !document.querySelector('[data-bugreporter]').shadowRoot.querySelector('dialog'));
      const viewportSize = page.viewportSize();
      await cdp.send('Input.synthesizePinchGesture', { x: viewportSize.width * .6, y: viewportSize.height * .45, scaleFactor: 2, gestureSourceType: 'mouse' });
      await page.waitForTimeout(300);
      if (Math.abs(await pageScale() - 2) > .1) await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
      const mapped = selector => page.evaluate(selector => {
        const shadow = document.querySelector('[data-bugreporter]').shadowRoot, d = shadow.querySelector(selector), r = d.getBoundingClientRect(), v = visualViewport, close = d.querySelector('[data-close]').getBoundingClientRect();
        return { rect: [r.left, r.top, r.width, r.height], vv: [v.offsetLeft, v.offsetTop, v.width, v.height], scale: v.scale, closeSize: close.width * v.scale, inside: r.left >= v.offsetLeft - .5 && r.top >= v.offsetTop - .5 && r.right <= v.offsetLeft + v.width + .5 && r.bottom <= v.offsetTop + v.height + .5 };
      }, selector);
      await page.evaluate(() => { const shadow = document.querySelector('[data-bugreporter]').shadowRoot; shadow.querySelector('.launcher').click(); setTimeout(() => shadow.querySelector('[data-report]').click(), 100); });
      await page.getByRole('dialog', { name: 'Unsent report' }).waitFor();
      const unsent = await mapped('dialog[aria-label="Unsent report"]');
      ok(unsent.scale > 1.5 && (unsent.vv[0] > 0 || unsent.vv[1] > 0) && unsent.inside && Math.abs(unsent.closeSize - 44) < 1.5, `on a zoomed page a simple dialog sits inside the visible area at normal size (${JSON.stringify(unsent)})`);
      await shot('prezoomed-unsent');
      // On a zoomed page, CDP touch coordinates are CSS pixels from the visual viewport origin, and Playwright's actionability checks never settle; tap directly.
      const screenTap = async locator => { const p = await locator.evaluate(el => { const r = el.getBoundingClientRect(), v = visualViewport; return { x: r.left + r.width / 2 - v.offsetLeft, y: r.top + r.height / 2 - v.offsetTop }; }); await page.touchscreen.tap(p.x, p.y); };
      await screenTap(page.getByRole('button', { name: 'Resume draft', exact: true }));
      await page.getByRole('dialog', { name: 'Bug report editor' }).waitFor();
      const panel = await mapped('dialog[aria-label="Bug report editor"]');
      ok(panel.inside && Math.abs(panel.closeSize - 44) < 1.5, `the editor side panel is inside the visible area at normal size (${JSON.stringify(panel)})`);
      await screenTap(page.getByRole('button', { name: 'Expand screenshot to annotate' }));
      await page.waitForFunction(() => document.querySelector('[data-bugreporter]').shadowRoot.querySelector('.workspace')); await page.waitForTimeout(100);
      const full = await mapped('dialog[aria-label="Bug report editor"]');
      ok(full.rect.every((n, i) => Math.abs(n - full.vv[i]) < 1) && Math.abs(full.closeSize - 44) < 1.5, `full-screen annotation fills exactly the visible area (${JSON.stringify(full)})`);
      await shot('prezoomed-editor');
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
      await page.waitForFunction(() => visualViewport.scale === 1); await page.waitForTimeout(200);
      const reset = await mapped('dialog[aria-label="Bug report editor"]');
      ok(Math.abs(reset.rect[2] - innerWidthOf(viewportSize)) < 1 && reset.rect[0] === 0 && reset.rect[1] === 0, `the editor returns to full size when the page zoom is reset (${JSON.stringify(reset)})`);
    }
    await tap(page.getByRole('button', { name: 'Back to report' }));
    await page.getByRole('textbox', { name: 'What went wrong?' }).tap(); await page.keyboard.type('Native screenshot of the bug.');
    await tap(page.getByRole('button', { name: 'Review report' }));
    await review.waitFor();
    const reviewImage = await review.locator('.review-image').evaluate(i => ({ height: i.getBoundingClientRect().height, limit: innerHeight * .6, fit: getComputedStyle(i).objectFit }));
    ok(reviewImage.height <= reviewImage.limit + 1 && reviewImage.fit === 'contain', `tall review image is contained (${reviewImage.height.toFixed(0)}px <= ${reviewImage.limit.toFixed(0)}px)`);
    await shot('portrait-review');
    await tap(page.getByRole('button', { name: 'Send report', exact: true }));
    await page.getByRole('dialog', { name: 'Report received' }).waitFor();
    ok(payloads.at(-1).environment.capture === 'image' && payloads.at(-1).width === undefined, 'chosen screenshot submits with capture: image');
    await tap(page.getByRole('button', { name: 'Done', exact: true }));
    // Closing a dialog restores focus asynchronously; let that settle before typing into the host page.
    await page.waitForFunction(() => !document.querySelector('[data-bugreporter]').shadowRoot.querySelector('dialog')); await page.waitForTimeout(200);
    await page.locator('#name').fill('Host still usable');
    ok(await page.locator('#name').inputValue() === 'Host still usable', 'host page stays usable');
    ok(await page.evaluate(() => captureCalls) === 0, `zero getDisplayMedia calls (available: ${facts.hasGetDisplayMedia})`);
    ok(errors.length === 0 && (await page.evaluate(() => fixtureErrors)).length === 0, 'no page errors: ' + errors.join(', '));
    summary.push({ profile: profile.label, checks, touch: profile.touch, renderMs, capture: `${sample.width}x${sample.height}`, facts, launcherStyle });
  } finally { await browser.close(); }
}

async function runFirefox() {
  const exe = 'C:/Program Files/Mozilla Firefox/firefox.exe';
  try { await readFile(exe); } catch { summary.push({ profile: 'Installed desktop Firefox', skipped: 'not installed' }); return; }
  const profile = await mkdtemp(join(tmpdir(), 'bugreporter-firefox-profile-'));
  const child = spawn(exe, ['--headless', '--no-remote', '--profile', profile, '--window-size=1280,900', `${service}/?driver=firefox`], { windowsHide: true, stdio: 'ignore' });
  let timer, checks = 0; const ok = (value, message) => { assert.ok(value, `firefox: ${message}`); checks++; };
  try {
    const r = await Promise.race([firefoxResult, new Promise((_, reject) => timer = setTimeout(() => reject(Error('Firefox fixture timed out')), 60000))]);
    ok(!r.error, `driver completed (${r.error})`);
    ok(/Firefox\//.test(r.userAgent), 'actual Firefox runtime');
    ok(r.statuses.includes('Capturing this page…'), 'progress shows while the page renders');
    ok(r.sample.scrollY === 700 && r.inputValue === 'Typed by tester', 'render leaves scroll position and form value unchanged');
    for (const p of r.sample.points) ok(close(p.actual, p.expect), `${p.name} at (${p.x}, ${p.y}) is ${p.expect} in the render (got ${p.actual})`);
    ok(r.sample.inputDark > 60, `typed input value is drawn (${r.sample.inputDark} dark pixels)`);
    ok(close(r.sample.canvas, [10, 120, 60]), `canvas content is kept (${r.sample.canvas})`);
    ok(close(r.sample.photo, [90, 60, 30]), `same-origin image is kept (${r.sample.photo})`);
    ok(firefoxPayload?.environment.capture === 'page' && firefoxPayload.environment.device?.screen.width > 0, 'payload records capture: page and device facts');
    ok(r.captureCalls === 0, `zero getDisplayMedia calls (available: ${r.hasGetDisplayMedia})`);
    ok(r.errors.length === 0, 'no page errors: ' + r.errors.join(', '));
    await writeFile(file('firefox-page-capture.png'), Buffer.from(firefoxPayload.originalScreenshot.split(',')[1], 'base64'));
    summary.push({ profile: 'Installed desktop Firefox (headless, real runtime, self-driving fixture)', checks, capture: `${r.sample.width}x${r.sample.height}`, userAgent: r.userAgent });
  } finally { clearTimeout(timer); child.kill(); }
}

try {
  for (const name of requested) name === 'firefox' ? await runFirefox() : await runProfile(name);
  console.log(JSON.stringify({ api: 'intercepted fixture', capture: 'real DOM render; tab capture stubbed to count calls', screenshots: file(''), profiles: summary }, null, 2));
} finally { await new Promise(resolve => server.close(resolve)); }
