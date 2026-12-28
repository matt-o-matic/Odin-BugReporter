import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

test('closed reporter stays clickable above site modals, popovers and late overlays', async () => {
  const bundle = await build({ entryPoints: ['src/layer.js'], bundle: true, format: 'iife', globalName: 'ReporterLayer', write: false });
  const browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'chrome' } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<dialog id="site"><input aria-label="Site input"><button onclick="this.closest(\'dialog\').close()">Close site</button></dialog><dialog id="late">Late dialog</dialog><div id="cover" popover="manual" style="position:fixed;inset:0;width:100vw;height:100vh;margin:0">Site popover</div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
      const host = document.createElement('div'); host.id = 'reporter';
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<style>button{pointer-events:auto;position:fixed;right:20px;bottom:20px;width:48px;height:48px}dialog{pointer-events:auto}dialog::backdrop{background:#0004}</style><button>Bug</button>';
      window.clicks = 0; window.siteClicks = 0;
      document.addEventListener('click', () => window.siteClicks++);
      root.querySelector('button').onclick = () => window.clicks++;
      window.fixtureRoot = root;
      ReporterLayer.mountReporterLayer(host, root);
    });
    assert.equal(await page.locator('#reporter').evaluate(host => host.shadowRoot), null);
    await page.evaluate(() => document.querySelector('#site').showModal());
    await page.waitForFunction(() => document.querySelector('#reporter').parentElement.id === 'site');
    await page.mouse.click(956, 756);
    assert.equal(await page.evaluate(() => clicks), 1, 'native modal does not make launcher inert');
    assert.equal(await page.evaluate(() => siteClicks), 0, 'reporter click does not reach site handlers');
    await page.getByRole('textbox', { name: 'Site input' }).fill('Host still usable');
    await page.evaluate(() => document.querySelector('#cover').showPopover());
    await page.waitForFunction(() => document.elementFromPoint(956, 756)?.id === 'reporter');
    await page.mouse.click(956, 756);
    assert.equal(await page.evaluate(() => clicks), 2, 'later full-screen popover does not cover launcher');
    await page.evaluate(() => {
      const dialog = document.createElement('dialog'); dialog.innerHTML = '<textarea>Keep this draft</textarea>';
      dialog.addEventListener('close', () => dialog.remove());
      fixtureRoot.append(dialog); dialog.showModal();
      document.querySelector('#late').showModal();
    });
    await page.waitForFunction(() => fixtureRoot.querySelector('textarea') === fixtureRoot.activeElement);
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('textarea')?.value), 'Keep this draft', 'late site dialog preserves reporter draft');
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('dialog')?.matches(':modal')), true);
    await page.evaluate(() => document.querySelector('#site').remove());
    await page.waitForFunction(() => document.querySelector('#reporter')?.parentElement.id === 'late' && fixtureRoot.querySelector('dialog')?.matches(':modal'));
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('textarea')?.value), 'Keep this draft', 'removing the host modal does not discard the draft');
    await page.evaluate(() => fixtureRoot.querySelector('dialog').close());
    await page.waitForFunction(() => document.querySelector('#reporter').parentElement.id === 'late');
    await page.mouse.click(956, 756);
    assert.equal(await page.evaluate(() => clicks), 3, 'launcher returns above the current site dialog');
    await page.evaluate(() => { document.querySelector('#late').remove(); document.querySelector('#cover').hidePopover(); });
    await page.waitForFunction(() => document.querySelector('#reporter').parentElement === document.documentElement);
    await page.mouse.click(956, 756);
    assert.equal(await page.evaluate(() => clicks), 4, 'launcher survives removal of its modal parent');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
