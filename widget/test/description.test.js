import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';

test('rich descriptions retain formatting through writing, annotation, review and failed delivery', async () => {
  const bundle = await build({ entryPoints: ['src/editor.js'], bundle: true, format: 'iife', globalName: 'ReporterEditor', write: false });
  const browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'chrome' } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent('<div id="host"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => {
      const root = document.querySelector('#host').attachShadow({ mode: 'open' });
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 360;
      const report = window.report = { description: '', annotations: [], width: 640, height: 360, originalScreenshot: canvas.toDataURL(), logs: [], completeness: { bytes: 0, droppedEntries: 0, shortenedValues: 0 }, environment: {} };
      const context = { root, config: { projectId: 'test' }, activity: async () => {}, say: () => {}, valid: () => true, api: async (_, payload) => { window.payload = payload; throw new Error('Offline'); } };
      window.editor = new ReporterEditor.Editor(context, report);
    });
    const input = page.getByRole('textbox', { name: 'What went wrong?' });
    await input.fill('Save failed');
    await input.press('ControlOrMeta+a');
    await page.getByRole('button', { name: 'Bold', exact: true }).click();
    assert.match(await page.evaluate(() => report.descriptionHtml), /<strong>Save failed<\/strong>/);
    await page.getByRole('button', { name: 'Expand writing area' }).click();
    assert.ok((await input.boundingBox()).width > 1200);
    await input.press('ControlOrMeta+z');
    assert.doesNotMatch(await page.evaluate(() => report.descriptionHtml), /strong/);
    await input.press('ControlOrMeta+Shift+z');
    assert.match(await page.evaluate(() => report.descriptionHtml), /strong/);
    await input.press('Escape');
    assert.ok((await input.boundingBox()).width < 440);
    await page.getByRole('button', { name: 'Expand screenshot to annotate' }).click();
    assert.equal(await input.innerText(), 'Save failed');
    await page.getByRole('button', { name: 'Expand writing area' }).click();
    await input.press('ControlOrMeta+a');
    await input.evaluate(element => {
      const data = new DataTransfer();
      data.setData('text/html', '<p onclick="alert(1)"><em>Expected save</em><img src=x onerror="alert(1)"></p><script>alert(1)</script><ul><li>Actual error</li></ul>');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    const html = await page.evaluate(() => report.descriptionHtml);
    assert.match(html, /<em>Expected save<\/em>/);
    assert.match(html, /<ul>/);
    assert.doesNotMatch(html, /script|onclick|onerror|img|alert/);
    await page.getByRole('button', { name: 'Review report', exact: true }).click();
    assert.equal(await page.locator('.rich-description em').innerText(), 'Expected save');
    await page.getByRole('button', { name: 'Send report', exact: true }).click();
    await page.getByRole('button', { name: 'Retry send', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => payload.descriptionHtml), html);
    assert.match(await page.evaluate(() => payload.description), /Expected save\n+Actual error/);
    await page.getByRole('button', { name: 'Back to editing' }).click();
    assert.equal(await page.evaluate(() => report.descriptionHtml), html);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok((await input.boundingBox()).width <= 390);
    await page.evaluate(() => editor.descriptionEditor.commands.setContent('<p>' + 'a'.repeat(20001) + '</p>'));
    await page.getByRole('button', { name: 'Review report', exact: true }).click();
    assert.equal(await page.getByRole('dialog', { name: 'Review before sending' }).count(), 0);
    assert.match(await page.locator('.description-limit').innerText(), /too long/);
  } finally { await browser.close(); }
});
