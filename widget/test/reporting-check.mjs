import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

// The installed script shows or hides its icon from Bug Reporter's per-website setting.
// Synthetic page and intercepted API; no reporting service is involved.
const service = 'http://127.0.0.1:4327';
const server = createServer(async (req, res) => {
  if (new URL(req.url, service).pathname === '/') { res.setHeader('Content-Type', 'text/html'); return res.end(`<!doctype html><html><head><title>Reporting toggle fixture</title><script src="/widget.js" data-project="project-a" data-site="site-a" data-service="${service}"></script></head><body><h1>Reporting toggle fixture</h1></body></html>`); }
  try { const data = await readFile(new URL('../dist' + new URL(req.url, service).pathname, import.meta.url)); res.setHeader('Content-Type', 'text/javascript'); res.end(data); } catch { res.statusCode = 404; res.end(); }
});
await new Promise(r => server.listen(4327, '127.0.0.1', r));
const browser = await chromium.launch({ channel: process.env.WIDGET_BROWSER || 'chrome', headless: true });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks++; }
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  let enabled = false, outage = false, statusCalls = 0, statusDelay = 0;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/widget/status') {
      statusCalls++;
      if (statusDelay) await new Promise(resolve => setTimeout(resolve, statusDelay));
      if (outage) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'UNAVAILABLE' } }) });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ reportingEnabled: enabled }) });
    }
    if (path === '/api/widget/activity' && !enabled) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'REPORTING_DISABLED', message: 'Bug reporting is turned off for this website.' } }) });
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ expiresAt: new Date(Date.now() + 3600000).toISOString(), identity: { id: 'fixture' } }) });
  });
  await page.addInitScript(({ service }) => {
    const attachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(options) { return attachShadow.call(this, this.hasAttribute('data-bugreporter') ? { ...options, mode: 'open' } : options); };
    // A connected tab with reporting enabled, as if the tester turned it on earlier.
    const key = `bugreporter:${service}:project-a:site-a`;
    if (!sessionStorage.getItem('fixture-seeded')) { sessionStorage.setItem('fixture-seeded', '1'); sessionStorage.setItem(key, JSON.stringify({ token: 'fixture-only', expiresAt: new Date(Date.now() + 3600000).toISOString(), enabled: true })); }
  }, { service });
  const launcher = page.locator('[data-bugreporter] .launcher');
  const visible = () => launcher.isVisible();
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const tabState = () => page.evaluate(service => JSON.parse(sessionStorage.getItem(`bugreporter:${service}:project-a:site-a`) || '{}'), service);

  // Off at load: the icon never appears, and the tab's reporting is ended.
  statusDelay = 300;
  await page.goto(service);
  ok(!(await visible()), 'hidden while the setting is unknown, so there is no flash');
  await page.waitForTimeout(500);
  ok(!(await visible()), 'hidden when reporting is off');
  ok(statusCalls === 1, 'one status check on load');
  ok((await tabState()).enabled !== true, 'a tab that had reporting enabled stops collecting');
  statusDelay = 0;

  // Turned on in Bug Reporter: the open page shows the icon without a reload or code change.
  enabled = true;
  await refresh();
  await launcher.waitFor({ state: 'visible' });
  ok(await page.getByRole('button', { name: 'Start bug reporting', exact: true }).isVisible(), 'icon restored; collection waits for the tester to enable it');

  // A failed check keeps the last answer.
  outage = true;
  await refresh();
  await page.waitForTimeout(300);
  ok(await visible(), 'an outage does not hide the icon');
  outage = false;

  // Turned off while open: the icon disappears on the next check.
  enabled = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await launcher.waitFor({ state: 'hidden' });
  ok(!(await visible()), 'hidden after turning off');

  // Reload while off keeps it hidden; on again restores it.
  await page.reload();
  await page.waitForTimeout(300);
  ok(!(await visible()), 'stays hidden after reload');
  enabled = true;
  await page.reload();
  await launcher.waitFor({ state: 'visible' });
  ok(await visible(), 'shows after reload when on');

  // Turned off between status checks: the server refuses enabling, and the icon hides at once.
  enabled = false;
  await page.getByRole('button', { name: 'Start bug reporting', exact: true }).click();
  await page.getByRole('button', { name: 'Enable reporting', exact: true }).click();
  await launcher.waitFor({ state: 'hidden' });
  ok(!(await visible()), 'a REPORTING_DISABLED refusal hides the icon without waiting for the next check');
  ok(await page.evaluate(service => JSON.parse(localStorage.getItem(`bugreporter:${service}:project-a:site-a`) || '{}').token, service) === 'fixture-only', 'the refusal keeps the connection for when reporting returns');
  console.log(`Reporting toggle browser checks passed: ${checks}.`);
} finally { await browser.close(); server.close(); }
