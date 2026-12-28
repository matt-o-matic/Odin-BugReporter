import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

// Matching and the facts recorded with an edit need a real DOM.
test('edits find their element by selector, then by unique text, and record selector, landmark, heading and source hints', async () => {
  const bundle = await build({ entryPoints: ['src/content-model.js'], bundle: true, format: 'iife', globalName: 'ContentModel', write: false });
  const browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'chrome' } : {}) });
  try {
    const page = await browser.newPage();
    await page.setContent(`<header><nav><a class="active nav-link" href="/">Home</a></nav></header>
      <main data-astro-source-file="src/pages/pricing.astro" data-astro-source-loc="1:1">
        <section class="astro-j7pv25f6 is-open"><h2 data-astro-source-loc="41:7" data-astro-source-file="src/pages/pricing.astro">Plans</h2><p class="lede css-1x2y3z">Simple pricing for every team</p><p data-bugreporter-x="1">Twice</p><p>Twice</p></section>
        <section><h3>Questions</h3><ul><li>Unique answer</li><li data-test-sourcey="nope">Other</li></ul></section>
      </main><footer><p>Unique answer</p></footer>`);
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const result = await page.evaluate(() => {
      const M = ContentModel, edit = (selector, tag, before) => ({ selector, tag, before });
      const lede = document.querySelector('.lede'), li = document.querySelector('li'), selector = M.selectorFor(lede);
      return {
        bySelector: M.findElement(document, edit('main p.lede', 'p', 'Simple pricing for every team')) === lede,
        byText: M.findElement(document, edit('main > p.renamed', 'p', 'Simple pricing for every team')) === lede,
        wrongTextAtSelector: M.findElement(document, edit('main p.lede', 'p', 'Something else')),
        ambiguous: M.findElement(document, edit('#gone', 'p', 'Twice')),
        sameTextOtherTag: M.findElement(document, edit('#gone', 'li', 'Unique answer')) === li,
        live: M.showsText(document, edit('#gone', 'p', 'Old wording'), 'Simple pricing for every team'),
        selector, unique: document.querySelectorAll(selector).length === 1 && document.querySelector(selector) === lede,
        generated: /astro-|css-1x2y3z|is-open/.test(selector),
        stateClass: M.selectorFor(document.querySelector('nav a')),
        landmark: [M.landmark(lede), M.landmark(document.querySelector('nav a')), M.landmark(document.querySelector('footer p'))],
        heading: [M.nearestHeading(lede), M.nearestHeading(li), M.nearestHeading(document.querySelector('h3')), M.nearestHeading(lede, h => h.tagName === 'H2' ? 'Plans (source)' : h.textContent)],
        source: [M.sourceHints(document.querySelector('h2')), M.sourceHints(li), M.sourceHints(document.querySelector('footer p'))]
      };
    });
    assert.equal(result.bySelector, true, 'the selector, when its element still has the original text');
    assert.equal(result.byText, true, 'otherwise the only element of that tag with the original text');
    assert.equal(result.wrongTextAtSelector, null);
    assert.equal(result.ambiguous, null, 'two elements with the same text match neither');
    assert.equal(result.sameTextOtherTag, true, 'the tag narrows text matching');
    assert.equal(result.live, true, 'new text already shown is found for the Live label');
    assert.ok(result.unique && !result.generated, `a unique selector without generated or state class names: ${result.selector}`);
    assert.doesNotMatch(result.stateClass, /\.active/);
    assert.deepEqual(result.landmark, ['main', 'nav', 'footer']);
    assert.deepEqual(result.heading, ['Plans', 'Questions', 'Plans', 'Plans (source)']);
    assert.deepEqual(result.source, [{ 'data-astro-source-loc': '41:7', 'data-astro-source-file': 'src/pages/pricing.astro' }, { 'data-astro-source-file': 'src/pages/pricing.astro', 'data-astro-source-loc': '1:1' }, {}]);
  } finally { await browser.close(); }
});
