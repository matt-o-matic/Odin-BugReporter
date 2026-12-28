import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../../backend/src/app.js';
import { fixtureAdapter } from '../../backend/src/fixtures.js';
const { chromium, webkit } = createRequire(new URL('../../widget/package.json', import.meta.url))('playwright');
const origin = 'http://127.0.0.1:4332', directory = mkdtempSync(join(tmpdir(), 'reporter-trail-'));
const evidence = resolve('output/playwright/page-trail'); mkdirSync(evidence, { recursive: true });
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin, frontendDirectory: resolve('frontend/dist'), mailer: { async send() {} } });
const server = service.app.listen(4332, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=';
const site = 'http://127.0.0.1:4322';
const longUrl = `${site}/orders/${'archive/'.repeat(30)}details?${Array.from({ length: 40 }, (_, i) => `filter${i}=value-${i}-${'x'.repeat(12)}`).join('&')}`;
const at = minute => `2026-10-04T15:${String(minute).padStart(2, '0')}:00.000Z`;
const fullTrail = [
  { at: at(1), type: 'start', url: `${site}/`, title: 'Home' },
  { at: at(2), type: 'load', url: `${site}/cart`, title: 'Cart', referrer: `${site}/` },
  { at: at(3), type: 'push', url: longUrl, title: 'Order details with a very long address' },
  { at: at(4), type: 'replace', url: `${site}/orders?page=2` },
  { at: at(5), type: 'hash', url: `${site}/orders?page=2#line-7` },
  { at: at(6), type: 'pop', url: `${site}/cart`, title: 'Cart' },
  { at: at(7), type: 'back_forward', url: `${site}/`, title: 'Home' },
  { at: at(8), type: 'reload', url: `${site}/checkout`, title: 'Checkout' },
];
const labels = ['Reporting started', 'Opened', 'Went to', 'Address changed', 'In-page link', 'Back or forward in the app', 'Back or forward', 'Reloaded'];
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
const launched = [];
try {
  const seedBrowser = await chromium.launch({ headless: true }); launched.push(seedBrowser);
  const seed = await seedBrowser.newContext();
  await seed.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const session = await (await seed.request.get(origin + '/api/session')).json();
  const headers = { Origin: origin, 'X-CSRF-Token': session.csrfToken };
  const post = (id, description, extra = {}, completeness = {}) => seed.request.post(origin + '/api/projects/project-a/reports', { headers, data: { clientReportId: id, siteId: 'site-a', capturedAt: at(9), description, screenshot: png, annotations: [], logs: [], completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 2, ...completeness }, environment: { pageUrl: `${site}/checkout`, viewport: { width: 390, height: 844 }, userAgent: 'Synthetic' }, ...extra } });
  const create = async (...args) => { const response = await post(...args); assert.equal(response.status(), 201, await response.text()); return (await response.json()).report.id; };
  const reports = {
    full: await create('trail-full', 'Synthetic report with a page trail', { trail: fullTrail }, { droppedPages: 3 }),
    empty: await create('trail-empty', 'Synthetic report with an empty page trail', { trail: [] }),
    legacy: await create('trail-legacy', 'Synthetic older report without a page trail'),
  };
  const unsafeTrail = [{ at: at(1), type: 'load', url: 'javascript:alert(document.domain)', title: 'Script address' }, { at: at(2), type: 'push', url: 'data:text/html,<b>x</b>' }, { at: at(3), type: 'hash', url: ' JAVASCRIPT:alert(1)' }, { at: at(4), type: 'reload', url: `${site}/safe` }];
  const unsafe = await post('trail-unsafe', 'Synthetic report with non-web addresses in its trail', { trail: unsafeTrail });
  if (unsafe.status() === 201) reports.unsafe = (await unsafe.json()).report.id;
  else assert.equal(unsafe.status(), 400, 'the API either stores non-web addresses or rejects them');
  await seed.close();

  const browser = await chromium.launch({ headless: true }); launched.push(browser);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  const tabs = page.getByRole('group', { name: 'Report evidence' }), pagesTab = tabs.getByRole('button', { name: /^Pages/ });
  const open = async (id, query = '') => { await page.goto(`${origin}/?projectId=project-a&reportId=${id}${query}`); await page.getByRole('heading', { name: 'Report details' }).waitFor(); };
  for (const id of [reports.empty, reports.legacy]) {
    await open(id);
    assert.equal(await pagesTab.count(), 0, 'Pages tab shown for a report without a trail');
    await open(id, '&evidence=pages');
    assert.equal(await tabs.getByRole('button', { name: 'Screenshot' }).getAttribute('aria-pressed'), 'true', 'a pages link without a trail falls back to the screenshot');
  }

  await open(reports.full);
  assert.equal((await pagesTab.textContent()).trim(), 'Pages · 8');
  await pagesTab.click();
  await page.waitForURL(/evidence=pages/);
  const list = page.getByRole('list', { name: 'Pages visited' }), rows = list.locator(':scope > li');
  assert.equal(await rows.count(), 8);
  assert.deepEqual(await list.locator('.trail-head strong').allTextContents(), labels);
  assert.equal(await page.getByText('3 earlier pages were dropped', { exact: false }).count(), 1);
  assert.equal(await list.getByText('Reported here').count(), 1);
  assert.equal(await rows.last().getByText('Reported here').count(), 1, 'the last page carries the badge');
  assert.equal((await rows.nth(2).locator('.trail-url').textContent()).trim(), longUrl);
  assert.equal(await rows.nth(1).getByText(`Came from ${site}/`).count(), 1);
  assert.equal((await rows.nth(1).locator('.trail-title').textContent()).trim(), 'Cart');
  const link = rows.nth(2).locator('a');
  assert.equal(await link.getAttribute('href'), new URL(longUrl).href);
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.match(await rows.first().locator('time').textContent(), /2026/, 'the first row shows the date');
  assert.doesNotMatch(await rows.nth(1).locator('time').textContent(), /2026/, 'later rows on the same day show only the time');
  assert.equal(await rows.first().locator('time').getAttribute('datetime'), at(1));
  await page.screenshot({ path: join(evidence, 'desktop-1440x900-pages.png'), fullPage: true });

  // The tab survives reload and browser history.
  await page.reload();
  await list.waitFor();
  assert.equal(await pagesTab.getAttribute('aria-pressed'), 'true');
  await tabs.getByRole('button', { name: 'Console · 0' }).click();
  await page.waitForURL(/evidence=logs/);
  await page.goBack();
  await page.waitForURL(/evidence=pages/);
  await list.waitFor();
  assert.equal(await pagesTab.getAttribute('aria-pressed'), 'true');
  await page.goForward();
  await page.waitForURL(/evidence=logs/);
  await page.getByText('No console entries were captured.').waitFor();
  await page.goBack();
  await list.waitFor();

  if (reports.unsafe) {
    await open(reports.unsafe, '&evidence=pages');
    await list.waitFor();
    assert.equal(await list.locator(':scope > li').count(), 4);
    assert.deepEqual(await list.locator('a').evaluateAll(links => links.map(a => a.getAttribute('href'))), [`${site}/safe`], 'only the web address is a link');
    assert.equal(await page.locator('a[href^="javascript" i], a[href^="data" i], a[href^=" "]').count(), 0);
    assert.equal((await list.locator(':scope > li').first().locator('.trail-url').textContent()).trim(), 'javascript:alert(document.domain)');
  }
  assert.deepEqual(errors, []);
  await context.close();

  const runs = ['chromium-1440x900'];
  const engines = [['chromium', browser]];
  try { if (existsSync(webkit.executablePath())) { const w = await webkit.launch({ headless: true }); launched.push(w); engines.push(['webkit', w]); } } catch { /* Not installed. */ }
  for (const [engine, instance] of engines) for (const [width, height] of [[390, 844], [820, 1180], [768, 1024], [1180, 820], [1024, 1366], [844, 390]]) {
    const label = `${engine}-${width}x${height}`;
    const mobile = await instance.newContext({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, ...(engine === 'chromium' ? { isMobile: true } : {}) });
    await mobile.request.post(origin + '/api/dev/login', { data: { identityId: 'member-a' } });
    const view = await mobile.newPage(), viewErrors = []; view.on('pageerror', e => viewErrors.push(e.message));
    await view.goto(`${origin}/?projectId=project-a&reportId=${reports.full}&evidence=pages`);
    const trail = view.getByRole('list', { name: 'Pages visited' });
    await trail.waitFor();
    assert.equal(await overflow(view), false, label + ' page trail overflows');
    assert.ok((await view.getByRole('button', { name: /^Pages/ }).boundingBox()).height >= 43.5, label + ' Pages tab under 44px');
    const widest = await trail.locator('.trail-url').evaluateAll(items => Math.max(...items.map(item => item.scrollWidth - item.clientWidth)));
    assert.ok(widest <= 1, `${label} URL wider than its row by ${widest}px`);
    await trail.scrollIntoViewIfNeeded();
    await view.screenshot({ path: join(evidence, `${label}-pages.png`) });
    if (width === 390 || width === 820) await view.screenshot({ path: join(evidence, `${label}-pages-full.png`), fullPage: true });
    assert.deepEqual(viewErrors, [], label + ' page errors');
    await mobile.close();
    runs.push(label);
  }
  console.log(JSON.stringify({ result: 'passed', runs, nonWebAddresses: reports.unsafe ? 'stored by the API; rendered as text without href' : 'rejected by the API' }));
} finally { for (const browser of launched) await browser.close(); server.close(); service.close(); rmSync(directory, { recursive: true, force: true }); }
