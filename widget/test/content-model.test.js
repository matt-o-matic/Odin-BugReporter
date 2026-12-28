import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, normalize, pageKey, parseDraft, emptyDraft, serializeDraft, unsentCount, editBlocked, clearsOnUpdate, numberEdits, buildReport, reportProblems, pngInfo } from '../src/content-model.js';

// A PNG header is enough for the size and dimension checks; nothing here decodes pixels.
function png(width, height, bytes = 64) {
  const head = Buffer.alloc(Math.max(bytes, 33));
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(head, 0); head.writeUInt32BE(13, 8); head.write('IHDR', 12); head.writeUInt32BE(width, 16); head.writeUInt32BE(height, 20);
  return 'data:image/png;base64,' + head.toString('base64');
}
const text = (id, before, after, extra = {}) => ({ id, target: 'text', selector: `#${id}`, tag: 'p', landmark: 'main', heading: 'Plans', source: { 'data-astro-source-file': 'src/pages/pricing.astro' }, before, after, editedAt: '2026-10-25T14:02:00Z', ...extra });
const box = (capture, y, x = 10) => ({ capture, box: { after: { x, y, w: 100, h: 20 }, before: { x, y, w: 90, h: 20 } } });
const environment = { pageUrl: 'https://dev-mkt.example/pricing?utm_source=x', appVersion: 'a', viewport: { width: 1366, height: 900 }, userAgent: 'test', capture: 'page', device: {} };

test('page keys drop the query, hash and trailing slash', () => {
  assert.equal(pageKey('https://dev-mkt.example/pricing/?utm_source=x#plans'), 'https://dev-mkt.example/pricing');
  assert.equal(pageKey('https://dev-mkt.example/'), 'https://dev-mkt.example');
  assert.equal(pageKey('https://dev-mkt.example/a//'), 'https://dev-mkt.example/a');
  assert.equal(normalize('  Simple\n\tpricing  for   every team '), 'Simple pricing for every team');
});

test('the draft parses defensively and is capped at 1 MiB', () => {
  assert.deepEqual(parseDraft('not json'), emptyDraft());
  assert.deepEqual(parseDraft(JSON.stringify({ v: 2, pages: {} })), emptyDraft());
  assert.equal(parseDraft(JSON.stringify({ v: 1, mode: 'edit', pages: {} })).mode, 'edit');
  const big = { ...emptyDraft(), pages: { 'https://x.example/a': { edits: [text('e1', 'a', 'b'.repeat(LIMITS.draft))] } } };
  assert.throws(() => serializeDraft(big), /1 MiB/);
  assert.ok(serializeDraft(emptyDraft()).length < 100);
});

test('at most 20 pages may have unsent edits, and 500 edits per page', () => {
  const draft = emptyDraft();
  for (let i = 1; i <= 20; i++) draft.pages[`https://x.example/${i}`] = { edits: [text(`e${i}`, 'a', 'b')] };
  draft.pages['https://x.example/sent'] = { edits: [text('s', 'a', 'b', { sent: { reportId: 'R-1' } })] };
  assert.equal(unsentCount(draft), 20);
  assert.match(editBlocked(draft, 'https://x.example/21'), /20 pages/);
  assert.match(editBlocked(draft, 'https://x.example/sent'), /20 pages/, 'a page with only sent edits counts as a new page');
  assert.equal(editBlocked(draft, 'https://x.example/1'), null);
  draft.pages['https://x.example/1'].edits = Array.from({ length: 500 }, (_, i) => text(`m${i}`, 'a', 'b'));
  assert.match(editBlocked(draft, 'https://x.example/1'), /500 unsent edits/);
});

test('a site update clears only sent edits whose original text is gone', () => {
  const sent = version => text('e', 'a', 'b', { sent: { reportId: 'R-1', version } });
  const table = [
    [text('e', 'a', 'b'), 'v2', false, false, 'unsent edits are never cleared'],
    [sent('v1'), 'v1', false, false, 'same version'],
    [sent('v1'), '', false, false, 'site without data-version'],
    [sent(''), 'v2', false, false, 'sent from a site without data-version'],
    [sent('v1'), 'v2', true, false, 'original text still on the page'],
    [sent('v1'), 'v2', false, true, 'shipped, or original text gone']
  ];
  for (const [edit, version, found, expected, label] of table) assert.equal(clearsOnUpdate(edit, version, found), expected, label);
});

test('numbering puts page details first, then boxes top to bottom, newest capture first, then edits without a box', () => {
  const edits = [text('low', 'a', 'b', box('c1', 900)), text('nobox', 'a', 'b'), { id: 'meta', target: 'meta-description', before: 'a', after: 'b' }, text('high', 'a', 'b', box('c1', 100)), { id: 'title', target: 'title', before: 'a', after: 'b' }, text('newer', 'a', 'b', box('c2', 500)), text('dropped', 'a', 'b', box('c0', 50))];
  assert.deepEqual(numberEdits(edits, ['c2', 'c1']).map(({ edit, number }) => `${number}:${edit.id}`), ['1:title', '2:meta', '3:newer', '4:high', '5:low', '6:nobox', '7:dropped']);
});

test('the request body follows the report contract and passes its limits', () => {
  const page = {
    reportId: 'r1', url: environment.pageUrl, title: 'Pricing', note: 'Please check the plans.',
    captures: [{ id: 'c1', capturedAt: '2026-10-25T14:00:00Z' }, { id: 'c2', capturedAt: '2026-10-25T14:05:00Z' }, { id: 'c3', capturedAt: '2026-10-25T14:06:00Z' }],
    edits: [
      { id: 'e0', target: 'title', before: 'Pricing', after: 'Plans and pricing', editedAt: '2026-10-25T14:01:00Z' },
      text('e1', 'Simple pricing', 'Pricing that grows', box('c1', 40)),
      text('e2', 'Old', 'New', { ...box('c2', 10), beforeHtml: '<strong>Old</strong>', afterHtml: '<strong>New</strong>' }),
      text('e3', 'Gone', 'Not here'),
      text('e4', 'Shipped', 'Already live', box('c3', 5)),
      text('e5', 'Sent', 'Sent wording', { sent: { reportId: 'R-1' } }),
      text('e6', 'Sent', 'Newer wording', { ...box('c2', 300), supersedes: { reportId: 'R-1', editId: 'e5' } })
    ]
  };
  const images = Object.fromEntries(['c1', 'c2', 'c3'].map((id, i) => [id, { capturedAt: page.captures[i].capturedAt, after: png(1366, 2000), before: png(1366, 1980) }]));
  const body = buildReport(page, { changeSetId: 'set-1', siteId: 'site-a', environment, statuses: { e3: 'not-found', e4: 'live' }, images, alsoShows: ['R-1', 'R-1'], attachments: [] });
  assert.deepEqual(Object.keys(body), ['kind', 'clientReportId', 'changeSetId', 'siteId', 'capturedAt', 'description', 'pageTitle', 'alsoShows', 'environment', 'captures', 'edits', 'attachments']);
  assert.equal(body.kind, 'content'); assert.equal(body.clientReportId, 'r1'); assert.deepEqual(body.alsoShows, ['R-1']);
  assert.deepEqual(body.captures.map(c => c.id), ['c2', 'c1'], 'newest first; a capture only a Live edit uses is left out');
  assert.equal(body.capturedAt, '2026-10-25T14:05:00Z');
  assert.deepEqual(body.edits.map(e => `${e.number}:${e.id}:${e.status}`), ['1:e0:applied', '2:e2:applied', '3:e6:applied', '4:e1:applied', '5:e3:not-found']);
  assert.ok(!body.edits[0].element && !body.edits[0].box && body.edits[1].beforeHtml === '<strong>Old</strong>' && body.edits[2].supersedes.editId === 'e5');
  assert.deepEqual(reportProblems(body), []);
});

test('the limits reject what the backend would reject', () => {
  const images = { c1: { capturedAt: '2026-10-25T14:00:00Z', after: png(800, 600), before: png(800, 600) } };
  const page = (edits, extra = {}) => ({ reportId: 'r', url: environment.pageUrl, title: 'T', note: '', captures: [{ id: 'c1', capturedAt: '2026-10-25T14:00:00Z' }], edits, ...extra });
  const problems = (edits, extra, options = {}) => reportProblems(buildReport(page(edits, extra), { changeSetId: 's', siteId: 'site-a', environment, statuses: {}, images, ...options }));
  assert.deepEqual(problems([text('e', 'a', 'b', box('c1', 10))]), []);
  assert.ok(problems([text('e', 'a', 'a')]).length, 'new text equal to the original');
  assert.ok(problems([text('e', 'a', 'b', { capture: 'c1', box: { after: { x: 750, y: 10, w: 100, h: 20 }, before: { x: 0, y: 0, w: 10, h: 10 } } })]).length, 'a box outside its image');
  assert.ok(problems(Array.from({ length: 501 }, (_, i) => text(`e${i}`, 'a', 'b'))).length, 'more than 500 edits');
  assert.ok(problems([text('e', 'a', 'b'.repeat(10001))]).length, 'new text over 10,000 characters');
  assert.ok(problems([text('e', 'a', 'b', { beforeHtml: 'x', afterHtml: 'y'.repeat(40001) })]).length, 'markup over 40,000 characters');
  assert.ok(problems([text('e', 'a', 'b', { selector: 's'.repeat(2001) })]).length, 'selector over 2,000 characters');
  assert.ok(problems([text('e', 'a', 'b')], {}, { alsoShows: Array.from({ length: 51 }, (_, i) => `R-${i}`) }).length === 0, 'alsoShows is trimmed to 50 when built');
  assert.ok(problems([text('e', 'a', 'b', box('c1', 10))], {}, { images: { c1: { ...images.c1, after: png(800, 600, 3 * 1024 * 1024 + 10) } } }).length, 'an image over 3 MiB');
  assert.ok(problems([text('e', 'a', 'b', box('c1', 10))], {}, { images: { c1: { ...images.c1, after: png(800, 40000) } } }).length, 'a side over 32,767 pixels');
  assert.ok(problems([text('e', 'a', 'b')], {}, { attachments: Array.from({ length: 21 }, (_, i) => ({ name: `${i}.pdf`, data: 'AA==' })) }).length, 'more than 20 files');
  const unreferenced = buildReport(page([text('e', 'a', 'b', box('c1', 10))]), { changeSetId: 's', siteId: 'site-a', environment, statuses: {}, images });
  unreferenced.edits[0].box = undefined; delete unreferenced.edits[0].box;
  assert.ok(reportProblems(unreferenced).some(p => p.startsWith('unreferenced capture')), 'a capture no box refers to');
  const detail = buildReport(page([{ id: 't', target: 'title', before: 'a', after: 'b' }]), { changeSetId: 's', siteId: 'site-a', environment, statuses: {}, images });
  detail.edits[0].element = { selector: 'title', tag: 'title' };
  assert.ok(reportProblems(detail).length, 'a title edit with an element');
  assert.deepEqual(pngInfo(png(12, 34)), { bytes: 64, width: 12, height: 34 });
});
