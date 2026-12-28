import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
// Emulated phone, iPad, and Android runs against the local fixture services (`npm run dev` with fixture mode).
// Real API, SQLite storage, popup sign-in, both screenshot sources, and inbox retrieval. Emulation is not a real device.
const { webkit, chromium, devices } = createRequire(new URL('../widget/package.json', import.meta.url))('playwright');
const service = 'http://127.0.0.1:4320', host = 'http://127.0.0.1:4322';
const iPadOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const profiles = {
  iphone: { type: webkit, options: devices['iPhone 15'] },
  ipad: { type: webkit, options: { ...devices['iPad (gen 7)'], viewport: { width: 820, height: 1180 }, userAgent: iPadOS }, init: () => Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { configurable: true, get: () => 5 }) },
  pixel: { type: chromium, options: devices['Pixel 7'], launch: { channel: 'chrome' } }
};
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = bytes => { let c = 0xffffffff; for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length); out.write(type, 4, 'ascii'); data.copy(out, 8); out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
// A synthetic portrait phone screenshot: a blue status band over grey rows.
function portraitPng(width = 1179, height = 2556) {
  const rows = [];
  for (let y = 0; y < height; y++) { const row = Buffer.alloc(1 + width * 3); const [r, g, b] = y < 160 ? [40, 88, 207] : (y >> 6) % 2 ? [217, 223, 230] : [255, 255, 255]; for (let x = 0; x < width; x++) row.set([r, g, b], 1 + x * 3); rows.push(row); }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const pngSize = bytes => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });
const selected = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(profiles);
let checks = 0;
const check = (value, label) => { assert.ok(value, label); checks++; console.log(`PASS ${label}`); };
for (const name of selected) {
  const profile = profiles[name], directory = `output/playwright/mobile-acceptance/${name}`;
  await mkdir(directory, { recursive: true });
  const browser = await profile.type.launch({ headless: true, ...profile.launch });
  const context = await browser.newContext(profile.options);
  if (profile.init) await context.addInitScript(profile.init);
  // Playwright's WebKit does not pierce closed shadow roots. Open only the reporter's root, as widget/test/browser-check.mjs does.
  await context.addInitScript(() => { const attach = Element.prototype.attachShadow; Element.prototype.attachShadow = function(options) { return attach.call(this, this.hasAttribute('data-bugreporter') ? { ...options, mode: 'open' } : options); }; });
  const page = await context.newPage(), errors = [];
  // WebKit reports a security message when the page render checks the fixture's cross-origin frame. The frame stays
  // blank in the render, and the message is not a page error event, so report evidence does not include it.
  page.on('pageerror', e => { if (!/Synthetic startup error|from accessing a frame with origin "http:\/\/localhost:4323"/.test(e.message)) errors.push(e.message); });
  try {
    check((await context.request.post(`${service}/api/dev/login`, { data: { identityId: 'member-a' } })).ok(), `${name}: local identity sign-in`);
    await page.goto(host);
    await page.getByRole('button', { name: 'Start bug reporting', exact: true }).tap();
    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Connect and enable', exact: true }).tap();
    const popup = await popupPromise;
    await popup.getByRole('button', { name: 'Connect website', exact: true }).click();
    await page.getByRole('button', { name: 'Bug reporting options', exact: true }).waitFor();
    check(true, `${name}: popup sign-in handoff and enable`);
    // Build a page trail: an in-app route change, an in-page link, then a reload that keeps the trail but resets logs.
    await page.evaluate(() => { history.pushState({}, '', '/?step=cart'); location.hash = 'summary'; });
    await page.reload();
    await page.getByRole('button', { name: 'Bug reporting options', exact: true }).waitFor();
    await page.getByLabel('Delivery note').fill(`Typed on ${name}`);
    await page.getByRole('button', { name: 'Continue to checkout', exact: true }).tap();
    await page.evaluate(() => scrollTo(0, 180));
    const report = async (source, description, prepare) => {
      await page.getByRole('button', { name: 'Bug reporting options', exact: true }).tap();
      await page.getByRole('menuitem', { name: 'Report a bug', exact: true }).tap();
      const chooser = page.getByRole('dialog', { name: 'Add a screenshot', exact: true });
      await chooser.waitFor();
      await prepare(chooser);
      await page.getByRole('dialog', { name: 'Bug report editor', exact: true }).waitFor({ timeout: 30000 });
      check(await page.getByText(/^Pages visited · \d+$/).count() === 1, `${name}: side panel lists the pages visited (${source})`);
      const describe = page.getByRole('textbox', { name: 'What went wrong?' });
      await describe.tap(); await page.keyboard.type(description);
      check((await describe.innerText()).includes(description), `${name}: typed description (${source})`);
      await page.getByRole('button', { name: 'Expand screenshot to annotate' }).tap();
      await page.getByRole('button', { name: 'Highlight', exact: true }).tap();
      const box = await page.locator('.scene').boundingBox();
      // Drawing by touch is covered by widget/test/mobile-check.mjs; this run uses the mouse to place one mark.
      await page.mouse.move(box.x + box.width * .2, box.y + box.height * .3); await page.mouse.down();
      await page.mouse.move(box.x + box.width * .7, box.y + box.height * .45, { steps: 6 }); await page.mouse.up();
      await page.screenshot({ path: `${directory}/${source}-annotate.png` });
      await page.getByRole('button', { name: 'Back to report' }).tap();
      check((await describe.innerText()).includes(description), `${name}: description kept after annotating (${source})`);
      await page.getByRole('button', { name: 'Review report' }).tap();
      await page.waitForTimeout(1000); await page.screenshot({ path: `${directory}/${source}-review.png` });
      await page.getByRole('button', { name: 'Send report', exact: true }).tap();
      const received = page.getByRole('dialog', { name: 'Report received', exact: true });
      await received.waitFor();
      const id = (await received.locator('strong').innerText()).trim();
      await received.getByRole('button', { name: 'Done' }).tap();
      const detail = (await (await context.request.get(`${service}/api/projects/project-a/reports/${id}`)).json()).report;
      return { id, detail, original: Buffer.from(await (await context.request.get(`${service}${detail.originalImageUrl}`)).body()) };
    };
    const rendered = await report('page', `Mobile acceptance ${name} page render ${Date.now()}`, chooser => chooser.getByRole('button', { name: 'Capture this page', exact: true }).tap());
    const env = rendered.detail.environment;
    check(env.capture === 'page', `${name}: stored report records a page render`);
    check(env.device?.screen?.width > 0 && env.device.devicePixelRatio > 0 && typeof env.device.maxTouchPoints === 'number', `${name}: stored report has device facts`);
    check(name !== 'ipad' || (/Macintosh/.test(env.userAgent) && env.device.maxTouchPoints === 5), `${name}: iPad facts survive storage`);
    check(rendered.detail.annotations.some(mark => mark.type === 'highlight'), `${name}: highlight stored`);
    check(rendered.detail.logs.some(entry => JSON.stringify(entry).includes('Synthetic checkout failure')), `${name}: console evidence stored`);
    const steps = rendered.detail.trail.map(entry => `${entry.type} ${new URL(entry.url).pathname}${new URL(entry.url).search}${new URL(entry.url).hash}`);
    check(JSON.stringify(steps) === JSON.stringify(['start /', 'push /?step=cart', 'hash /?step=cart#summary', 'reload /?step=cart#summary']), `${name}: page trail survives reload in order (${steps.join(' → ')})`);
    const rendSize = pngSize(rendered.original), viewport = profile.options.viewport, ratio = Math.min(profile.options.deviceScaleFactor || 1, 2);
    check(Math.abs(rendSize.width - viewport.width * ratio) <= 2 && Math.abs(rendSize.height - env.viewport.height * ratio) <= 4, `${name}: page render matches the viewport (${rendSize.width}×${rendSize.height})`);
    await writeFile(`${directory}/page-original.png`, rendered.original);
    const chosen = await report('image', `Mobile acceptance ${name} chosen screenshot ${Date.now()}`, async chooser => {
      const filePromise = page.waitForEvent('filechooser');
      await chooser.getByRole('button', { name: 'Use a screenshot', exact: true }).tap();
      await (await filePromise).setFiles({ name: 'IMG_0001.PNG', mimeType: 'image/png', buffer: portraitPng() });
    });
    check(chosen.detail.environment.capture === 'image', `${name}: stored report records a chosen screenshot`);
    const chosenSize = pngSize(chosen.original);
    check(chosenSize.width === 1179 && chosenSize.height === 2556, `${name}: chosen screenshot kept at full size`);
    await page.getByRole('button', { name: 'Bug reporting options', exact: true }).tap();
    await page.getByRole('menuitem', { name: 'Reporting session', exact: true }).tap();
    const session = page.getByRole('dialog', { name: 'Reporting session', exact: true });
    await session.getByRole('button', { name: 'End reporting', exact: true }).tap();
    await page.getByRole('button', { name: 'Start bug reporting', exact: true }).waitFor();
    check(true, `${name}: End reporting reachable from the launcher menu by touch`);
    const returning = await context.newPage(), popups = [];
    returning.on('popup', popup => popups.push(popup));
    await returning.goto(host);
    await returning.getByRole('button', { name: 'Start bug reporting', exact: true }).tap();
    await returning.getByRole('button', { name: 'Enable reporting', exact: true }).tap();
    await returning.getByRole('button', { name: 'Bug reporting options', exact: true }).waitFor();
    check(popups.length === 0, `${name}: a new tab on the same site enables reporting without signing in again`);
    await returning.close();
    const inbox = await context.newPage();
    for (const [item, label] of [[rendered, 'Page render'], [chosen, 'Chosen by the tester']]) {
      await inbox.goto(`${service}/?projectId=project-a&reportId=${item.id}`);
      await inbox.locator('dd', { hasText: label }).first().waitFor();
      check(await inbox.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name}: inbox shows "${label}" without horizontal overflow`);
      await inbox.screenshot({ path: `${directory}/inbox-${item.detail.environment.capture}.png`, fullPage: true });
    }
    check(errors.length === 0, `${name}: no page errors ${errors.join('; ')}`);
  } finally { await browser.close(); }
}
console.log(`${checks} checks passed in ${selected.join(', ')}. Emulated devices, synthetic fixtures, real local API and storage.`);
