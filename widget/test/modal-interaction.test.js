import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright';

for (const viewport of [{ width: 1000, height: 800 }, { width: 390, height: 844 }]) test(`real closed-shadow widget remains usable inside a site focus trap at ${viewport.width}px`, async () => {
  const bundles = await Promise.all(['widget', 'editor'].map(name => build({ entryPoints: [`src/${name}.js`], bundle: true, format: name === 'widget' ? 'iife' : 'esm', write: false })));
  const server = createServer((req, res) => {
    if (req.url.startsWith('/api/')) { res.setHeader('Content-Type', 'application/json'); return res.end(req.url.startsWith('/api/widget/status') ? '{"reportingEnabled":true}' : '{}'); }
    const index = req.url === '/widget.js' ? 0 : req.url === '/editor.js' ? 1 : -1;
    if (index >= 0) { res.setHeader('Content-Type', 'text/javascript'); return res.end(bundles[index].outputFiles[0].text); }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><html><body><main><input aria-label="Page input"></main>
      <section role="dialog" aria-modal="true" style="position:fixed;inset:80px;background:white;border:1px solid">
        <h1>Import employees workbook</h1><input aria-label="Workbook name"><button>Close import</button>
      </section><script>
        // Match Storefront's document-capture focus trap and sibling isolation.
        const surface = document.querySelector('section'), field = surface.querySelector('input');
        document.querySelector('main').inert = true;
        window.siteEscapes = 0;
        document.addEventListener('focusin', event => { if (!surface.contains(event.target)) field.focus(); }, true);
        document.addEventListener('keydown', event => {
          if (event.key === 'Escape') { window.siteEscapes++; event.preventDefault(); }
          if (event.key === 'Tab' && !surface.contains(document.activeElement)) { event.preventDefault(); field.focus(); }
        }, true);
        field.focus();
        const attach = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function(options) {
          const root = attach.call(this, options);
          if (this.hasAttribute('data-bugreporter')) window.fixtureRoot = root;
          return root;
        };
        sessionStorage.setItem('bugreporter:' + location.origin + ':project-a:site-a', JSON.stringify({token:'fixture-only',expiresAt:new Date(Date.now()+3600000).toISOString(),enabled:true}));
        navigator.mediaDevices.getDisplayMedia = async () => {
          window.captureCalls = (window.captureCalls || 0) + 1;
          const canvas = document.createElement('canvas'); canvas.width = 800; canvas.height = 600;
          const draw = () => { canvas.getContext('2d').fillRect(0,0,800,600); };
          draw(); const timer = setInterval(draw, 30), stream = canvas.captureStream(30), track = stream.getVideoTracks()[0], stop = track.stop.bind(track);
          track.getSettings = () => ({displaySurface:'browser',width:800,height:600});
          track.stop = () => { clearInterval(timer); stop(); }; return stream;
        };
      </script><script src="/widget.js" data-project="project-a" data-site="site-a"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'chrome' } : {}) });
  try {
    const page = await browser.newPage({ viewport, hasTouch: viewport.width < 500 });
    page.setDefaultTimeout(5000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.fixtureRoot?.querySelector('.launcher'));
    const click = async selector => {
      const point = await page.evaluate(selector => { const r = fixtureRoot.querySelector(selector).getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; }, selector);
      if (viewport.width < 500) await page.touchscreen.tap(point.x, point.y);
      else await page.mouse.click(point.x, point.y);
    };
    assert.equal(await page.locator('[data-bugreporter]').evaluate(host => host.shadowRoot), null);
    await click('.launcher');
    await page.waitForFunction(() => fixtureRoot.querySelector('.launcher').getAttribute('aria-expanded') === 'true');
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('.reporter-menu').hidden), false, 'site focus trap must not dismiss the menu');
    assert.equal(await page.evaluate(() => fixtureRoot.activeElement?.hasAttribute('data-report')), true);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => fixtureRoot.activeElement?.hasAttribute('data-session')), true);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => fixtureRoot.activeElement?.hasAttribute('data-signout')), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('.reporter-menu').hidden), true);
    assert.equal(await page.evaluate(() => siteEscapes), 0, 'Escape in the reporter must not close the host modal');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !fixtureRoot.querySelector('.reporter-menu').hidden);
    await click('[data-report]');
    await page.waitForFunction(() => fixtureRoot.querySelector('[contenteditable]'));
    // The preview image loads after the editor opens and pushes the description down; tap once layout has settled.
    await page.waitForFunction(() => fixtureRoot.querySelector('.preview img')?.naturalWidth > 0);
    await click('[contenteditable]');
    await page.keyboard.type('Import fails while this dialog is open.');
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('[contenteditable]').textContent), 'Import fails while this dialog is open.');
    await page.keyboard.press('ControlOrMeta+b'); await page.keyboard.type(' Bold detail'); await page.keyboard.press('ControlOrMeta+b');
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('[contenteditable] strong')?.textContent), ' Bold detail', 'editor keyboard commands still work');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => !!fixtureRoot.activeElement && fixtureRoot.querySelector('dialog').contains(fixtureRoot.activeElement)), true, 'Tab stays in the reporter rather than the host focus trap');
    await click('[data-close]');
    // The close event removes the dialog and restores launcher focus asynchronously.
    await page.waitForFunction(() => !fixtureRoot.querySelector('dialog'));
    await page.getByRole('textbox', { name: 'Workbook name' }).fill('Host input still works');
    await page.getByRole('textbox', { name: 'Workbook name' }).press('Escape');
    assert.equal(await page.evaluate(() => siteEscapes), 1, 'host keyboard handling is unchanged outside the reporter');
    await page.mouse.move(viewport.width-44,viewport.height-44); await page.mouse.down(); await page.mouse.move(viewport.width-144,viewport.height-144,{steps:8}); await page.mouse.up();
    assert.equal(await page.evaluate(() => fixtureRoot.querySelector('.reporter-menu').hidden), true, 'drag must not open the menu');
    await click('.launcher');
    await page.waitForFunction(() => !fixtureRoot.querySelector('.reporter-menu').hidden);
    assert.equal(await page.evaluate(() => captureCalls), 1, 'click and drag must not duplicate capture');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});
