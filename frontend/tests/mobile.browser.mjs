import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium, webkit } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4332', directory = mkdtempSync(join(tmpdir(), 'reporter-mobile-'));
const evidence = resolve('output/playwright/mobile-inbox'); mkdirSync(evidence, { recursive: true });
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} } });
const server = service.app.listen(4332, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const ipadSafari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const iphoneSafari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const sizes = [[768, 1024], [820, 1180], [1180, 820], [1024, 1366], [390, 844], [844, 390]];
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
// Visible controls smaller than 44 CSS pixels, ignoring checkboxes inside their 44-pixel labels and inline text links.
const smallTargets = page => page.evaluate(() => [...document.querySelectorAll('button, a[href], input:not([type=checkbox]):not([type=file]), select, summary, label.selection-control')].filter(element => {
  const box = element.getBoundingClientRect(), style = getComputedStyle(element);
  if (!box.width || !box.height || style.visibility === 'hidden' || element.closest('[hidden], .sr-only')) return false;
  if (element.matches('a') && style.display === 'inline' && element.closest('p, dd, li, .sub')) return false;
  return box.width < 43.5 || box.height < 43.5;
}).map(element => `${element.tagName.toLowerCase()} "${(element.getAttribute('aria-label') || element.textContent).trim().slice(0, 40)}" ${Math.round(element.getBoundingClientRect().width)}x${Math.round(element.getBoundingClientRect().height)}`));
const properties = page => page.locator('aside.properties dl').last();
const fact = async (page, term) => { const terms = await properties(page).locator('dt').allTextContents(), index = terms.indexOf(term); return index < 0 ? null : (await properties(page).locator('dd').nth(index).textContent()).trim(); };
const inlineImage = page => page.locator('.image-button img').evaluate(img => ({ width: img.getBoundingClientRect().width, height: img.getBoundingClientRect().height, natural: [img.naturalWidth, img.naturalHeight], limit: innerHeight * .75, complete: img.complete }));
const browsers = [['chromium', chromium]];
let webkitNote = 'WebKit not installed; WebKit runs skipped.';
try { if (existsSync(webkit.executablePath())) { browsers.push(['webkit', webkit]); webkitNote = 'WebKit installed; iPad and iPhone sizes ran in WebKit too.'; } } catch { /* Not installed. */ }
const launched = [];
try {
  const seedBrowser = await chromium.launch({ headless: true }); launched.push(seedBrowser);
  const seed = await seedBrowser.newContext();
  const canvasPage = await seed.newPage();
  // Synthetic screenshots drawn in the browser so they are real PNGs of the intended sizes.
  const drawPng = (width, height, label) => canvasPage.evaluate(([width, height, label]) => {
    const canvas = Object.assign(document.createElement('canvas'), { width, height }), c = canvas.getContext('2d');
    c.fillStyle = '#ffffff'; c.fillRect(0, 0, width, height);
    c.fillStyle = '#2858cf'; c.fillRect(0, 0, width, Math.round(height * .06));
    c.fillStyle = '#d9dfe6'; for (let y = Math.round(height * .1); y < height * .9; y += Math.round(height * .08)) c.fillRect(width * .06, y, width * .88, height * .05);
    c.strokeStyle = '#d33'; c.lineWidth = Math.max(6, width / 100); c.strokeRect(width * .2, height * .45, width * .6, height * .1);
    c.fillStyle = '#202832'; c.font = `${Math.round(width / 14)}px sans-serif`; c.fillText(label, width * .08, height * .97);
    return canvas.toDataURL('image/png');
  }, [width, height, label]);
  const tall = await drawPng(1179, 2556, 'Synthetic portrait 1179x2556'), wide = await drawPng(1440, 900, 'Synthetic desktop 1440x900'), medium = await drawPng(780, 1688, 'Synthetic page render');
  await seed.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const session = await (await seed.request.get(origin + '/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token': session.csrfToken };
  const create = async (id, description, screenshot, environment) => {
    const response = await seed.request.post(origin + '/api/projects/project-a/reports', { headers, data: { clientReportId: id, siteId: 'site-a', capturedAt: '2026-10-04T12:00:00Z', description, screenshot, originalScreenshot: screenshot, annotations: [], logs: [{ level: 'error', args: ['Synthetic mobile error'] }], completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 40 }, environment: { pageUrl: 'http://127.0.0.1:4322/checkout', appVersion: 'synthetic-1.0', ...environment } } });
    assert.equal(response.status(), 201, await response.text());
    return (await response.json()).report.id;
  };
  const reports = {
    tall: await create('mobile-tall', 'Synthetic iPad report with a chosen tall screenshot', tall, { capture: 'image', viewport: { width: 1024, height: 1292 }, userAgent: ipadSafari, device: { screen: { width: 1024, height: 1366 }, devicePixelRatio: 2, maxTouchPoints: 5, orientation: 'portrait-primary', visualViewport: { width: 512, height: 646, scale: 2, offsetLeft: 120, offsetTop: 300 } } }),
    page: await create('mobile-page', 'Synthetic iPhone report rendered from the page', medium, { capture: 'page', viewport: { width: 390, height: 664 }, userAgent: iphoneSafari, device: { screen: { width: 390, height: 844 }, devicePixelRatio: 3, maxTouchPoints: 5, orientation: 'portrait-primary', visualViewport: { width: 390, height: 664, scale: 1, offsetLeft: 0, offsetTop: 0 } } }),
    legacy: await create('mobile-legacy', 'Synthetic older desktop report without capture details', wide, { viewport: { width: 1440, height: 900 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36' }),
    malformed: await create('mobile-malformed', 'Synthetic report with malformed device values', medium, { capture: 42, viewport: { width: 'wide', height: null }, userAgent: ipadSafari, device: { screen: 'big', devicePixelRatio: 'two', maxTouchPoints: -3, orientation: { value: 'portrait' }, visualViewport: { scale: 'NaN', width: null } } }),
    inherited: await create('mobile-inherited', 'Synthetic report with a prototype key as capture method', medium, { capture: 'constructor', viewport: [], userAgent: 12, device: 'tablet' }),
  };
  await seed.close();

  const checkDetails = async (page, label) => {
    await page.goto(`${origin}/?projectId=project-a&reportId=${reports.tall}`);
    await page.getByRole('heading', { name: 'Report details' }).waitFor();
    assert.equal(await fact(page, 'Screenshot'), 'Chosen by the testerPicked by the tester, so it may not match the page exactly.');
    assert.equal(await fact(page, 'Viewport'), '1024 × 1292');
    assert.equal(await fact(page, 'Screen'), '1024 × 1366 · pixel ratio 2');
    assert.equal(await fact(page, 'Touch'), 'Touch, 5 points');
    assert.equal(await fact(page, 'Orientation'), 'Portrait');
    assert.equal(await fact(page, 'Zoom'), '2×, showing 512 × 646');
    assert.match(await fact(page, 'Browser'), /Macintosh.*Touch device reporting as a Mac, likely an iPad\.$/);
    await page.locator('.image-button img').evaluate(img => img.decode());
    const image = await inlineImage(page);
    assert.deepEqual(image.natural, [1179, 2556]);
    assert.ok(image.height <= image.limit + 1, `${label} tall image ${image.height}px exceeds ${image.limit}px`);
    assert.equal(await overflow(page), false, label + ' tall detail overflows');
    await page.screenshot({ path: join(evidence, `${label}-detail-tall.png`) });
    await page.screenshot({ path: join(evidence, `${label}-detail-tall-full.png`), fullPage: true });
    await page.getByRole('button', { name: 'Zoom screenshot' }).click();
    const dialog = page.getByRole('dialog', { name: 'Screenshot' });
    await dialog.waitFor();
    const fit = await dialog.locator('.zoom-scroll img').evaluate(img => { const box = img.getBoundingClientRect(), frame = img.parentElement.getBoundingClientRect(), dialog = img.closest('dialog').getBoundingClientRect(); return { box: [box.width, box.height], frame: [frame.width, frame.height], dialog: [dialog.left, dialog.right, dialog.bottom], scroll: img.parentElement.scrollHeight - img.parentElement.clientHeight }; });
    assert.ok(fit.box[1] <= fit.frame[1] + 1 && fit.scroll <= 1, `${label} fit image scrolls: ${JSON.stringify(fit)}`);
    assert.ok(fit.dialog[0] >= 0 && fit.dialog[1] <= page.viewportSize().width && fit.dialog[2] <= page.viewportSize().height + 1, `${label} zoom dialog off screen: ${JSON.stringify(fit)}`);
    assert.equal(await overflow(page), false, label + ' zoom overflows');
    await page.screenshot({ path: join(evidence, `${label}-zoom-fit.png`) });
    await dialog.getByRole('button', { name: 'Actual size' }).click();
    assert.equal(Math.round(await dialog.locator('.zoom-scroll img').evaluate(img => img.getBoundingClientRect().width)), 1179);
    await page.screenshot({ path: join(evidence, `${label}-zoom-actual.png`) });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    await page.goto(`${origin}/?projectId=project-a&reportId=${reports.page}`);
    await page.getByRole('heading', { name: 'Report details' }).waitFor();
    assert.equal(await fact(page, 'Screenshot'), 'Page renderRebuilt from the page, so it may not match the screen exactly.');
    assert.equal(await fact(page, 'Screen'), '390 × 844 · pixel ratio 3');
    assert.equal(await fact(page, 'Zoom'), null, 'scale 1 has no zoom row');
    assert.doesNotMatch(await fact(page, 'Browser'), /likely an iPad/);

    await page.goto(`${origin}/?projectId=project-a&reportId=${reports.legacy}`);
    await page.getByRole('heading', { name: 'Report details' }).waitFor();
    assert.equal(await fact(page, 'Screenshot'), 'Browser tab capture');
    assert.equal(await fact(page, 'Viewport'), '1440 × 900');
    for (const term of ['Screen', 'Touch', 'Orientation', 'Zoom']) assert.equal(await fact(page, term), null, `legacy report shows ${term}`);
    await page.locator('.image-button img').evaluate(img => img.decode());
    const wideImage = await inlineImage(page), button = await page.locator('.image-button').evaluate(b => b.clientWidth);
    assert.ok(Math.abs(wideImage.width - button) <= 1, `${label} wide image does not fill the column`);
    const natural = wideImage.width * 900 / 1440;
    assert.ok(Math.abs(wideImage.height - Math.min(natural, wideImage.limit)) <= 1, `${label} wide image ${wideImage.height}px, expected ${Math.min(natural, wideImage.limit)}px`);
    assert.equal(await overflow(page), false, label + ' wide detail overflows');
    await page.screenshot({ path: join(evidence, `${label}-detail-wide.png`) });

    for (const id of [reports.malformed, reports.inherited]) {
      await page.goto(`${origin}/?projectId=project-a&reportId=${id}`);
      await page.getByRole('heading', { name: 'Report details' }).waitFor();
      const text = await properties(page).textContent();
      assert.doesNotMatch(text, /undefined|NaN|null|\[object|function/, 'malformed values leak: ' + text);
      for (const term of ['Screenshot', 'Viewport', 'Screen', 'Touch', 'Orientation', 'Zoom']) assert.equal(await fact(page, term), null, `malformed report shows ${term}`);
      assert.doesNotMatch(await fact(page, 'Browser'), /likely an iPad/);
    }
    await page.screenshot({ path: join(evidence, `${label}-detail-malformed.png`), fullPage: true });
  };

  const results = [];
  for (const [engine, type] of browsers) {
    const browser = await type.launch({ headless: true }); launched.push(browser);
    if (engine === 'chromium') {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
      const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
      await checkDetails(page, 'desktop-1440x900');
      // Hover still shows tooltips and hover backgrounds where a mouse exists.
      await page.goto(`${origin}/?projectId=project-a&reportId=${reports.tall}`);
      await page.getByRole('button', { name: 'Zoom screenshot' }).click();
      const close = page.getByRole('dialog').getByRole('button', { name: 'Close dialog' });
      await close.hover();
      assert.equal(await close.locator('.control-tooltip').evaluate(e => getComputedStyle(e).display), 'block');
      assert.equal(await close.evaluate(e => getComputedStyle(e).backgroundColor), 'rgb(237, 242, 249)');
      assert.deepEqual(errors, []);
      await context.close();
      results.push('chromium desktop 1440x900');
    }
    for (const [width, height] of sizes) {
      const label = `${engine}-${width}x${height}`;
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, ...(engine === 'chromium' ? { isMobile: true } : {}), userAgent: width < 600 || height < 600 ? iphoneSafari : ipadSafari });
      await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
      const page = await context.newPage(), errors = [], small = new Set(); page.on('pageerror', e => errors.push(e.message));
      const targets = async screen => { for (const item of await smallTargets(page)) small.add(`${screen}: ${item}`); };
      await page.goto(origin + '/?projectId=project-a');
      await page.locator('.report-link').first().waitFor();
      assert.equal(await page.evaluate(() => matchMedia('(hover: hover)').matches), false, label + ' reports hover');
      assert.equal(await overflow(page), false, label + ' inbox overflows');
      await targets('inbox');
      await page.screenshot({ path: join(evidence, `${label}-inbox.png`) });
      await page.getByRole('checkbox', { name: `Select report ${reports.tall}` }).tap();
      await page.getByText('1 selected').waitFor();
      assert.equal(await overflow(page), false, label + ' bulk toolbar overflows');
      await targets('bulk');
      await page.locator('summary[aria-label="Status: Any"]').tap();
      const options = page.locator('.filter-options').first();
      await options.waitFor();
      const box = await options.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${label} status filter options leave the screen`);
      assert.equal(await overflow(page), false, label + ' open filter overflows');
      await targets('filter');
      await page.screenshot({ path: join(evidence, `${label}-inbox-filter.png`) });
      await page.getByRole('heading', { name: 'Report inbox' }).tap();
      await page.getByRole('button', { name: 'New bug' }).tap();
      const newBug = page.getByRole('dialog', { name: 'New bug' });
      await newBug.waitFor();
      assert.ok(await newBug.evaluate(d => d.getBoundingClientRect().width <= innerWidth && d.getBoundingClientRect().left >= 0), label + ' New bug dialog wider than the screen');
      assert.equal(await overflow(page), false, label + ' New bug dialog overflows');
      await targets('new bug');
      await page.screenshot({ path: join(evidence, `${label}-new-bug.png`) });
      await page.keyboard.press('Escape');
      await newBug.waitFor({ state: 'hidden' });

      await checkDetails(page, label);
      // A tap must not leave a hover background or tooltip behind.
      await page.goto(`${origin}/?projectId=project-a&reportId=${reports.tall}`);
      await page.getByRole('button', { name: 'Zoom screenshot' }).tap();
      const dialog = page.getByRole('dialog', { name: 'Screenshot' });
      await dialog.getByRole('button', { name: 'Actual size' }).tap();
      const fitButton = dialog.getByRole('button', { name: 'Fit image' });
      assert.equal(await fitButton.evaluate(e => getComputedStyle(e).backgroundColor), 'rgb(255, 255, 255)', label + ' tapped button keeps hover background');
      const close = dialog.getByRole('button', { name: 'Close dialog' });
      await close.hover();
      assert.equal(await close.locator('.control-tooltip').evaluate(e => getComputedStyle(e).display), 'none', label + ' tooltip shows without hover');
      await targets('zoom');
      await close.tap();
      await dialog.waitFor({ state: 'hidden' });
      await targets('detail');

      await page.goto(origin + '/?projectId=project-a&view=settings');
      await page.getByRole('heading', { name: 'Project settings' }).waitFor();
      await page.locator('.snippet').first().waitFor();
      assert.equal(await overflow(page), false, label + ' settings overflows');
      await targets('settings');
      await page.screenshot({ path: join(evidence, `${label}-settings.png`), fullPage: true });
      assert.deepEqual(errors, [], label + ' page errors');
      assert.deepEqual([...small], [], label + ' controls under 44px');
      await context.close();
      results.push(label);
    }
  }
  console.log(JSON.stringify({ result: 'passed', runs: results, reports: Object.keys(reports), webkit: webkitNote }));
} finally { for (const browser of launched) await browser.close(); server.close(); service.close(); rmSync(directory, { recursive: true, force: true }); }
