import test from 'node:test';
import assert from 'node:assert/strict';
import { imagePoint, move, resize, bounds, History, arrowPath } from '../src/geometry.js';
import { wrapText, newTextLayout, textMetrics } from '../src/render.js';
test('coordinates agree at fit, zoom, and scrolled origins', () => {
  for (const scale of [.25, .5, 1, 2]) {
    const rect = { left: -130, top: 72, width: 1200 * scale, height: 800 * scale };
    assert.deepEqual(imagePoint(rect, 1200, 800, rect.left + 300 * scale, rect.top + 200 * scale), { x: 300, y: 200 });
  }
});
test('arrow move preserves vector and endpoint path', () => {
  const a = { type: 'arrow', x: 10, y: 20, x2: 80, y2: 100 }, b = move(a, 5, -10);
  assert.deepEqual(b, { type: 'arrow', x: 15, y: 10, x2: 85, y2: 90 }); assert.match(arrowPath(b), /^M 15 10 L 85 90/); assert.equal(a.x, 10);
});
test('pen resize scales every point relative to its bounds', () => {
  const p = { type: 'pen', points: [{ x: 10, y: 20 }, { x: 30, y: 60 }, { x: 50, y: 100 }] };
  assert.deepEqual(resize(p, 80, 40).points, [{ x: 10, y: 20 }, { x: 50, y: 40 }, { x: 90, y: 60 }]);
  assert.deepEqual(bounds(move(p, 5, 5)), { x: 15, y: 25, w: 40, h: 80 });
});
test('undo and redo isolate snapshots; editing after undo clears redo', () => {
  const h = new History(), original = [], one = [{ id: 'a' }], two = [{ id: 'a' }, { id: 'b' }];
  h.commit(original, one); h.commit(one, two); assert.deepEqual(h.undo(two), one); assert.deepEqual(h.redo(one), two);
  h.undo(two); h.commit(one, [{ id: 'c' }]); assert.equal(h.future.length, 0); one[0].id = 'changed'; assert.equal(h.past[0].length, 0);
});
test('text wrapping preserves content, blank lines and long words', () => {
  const c = { measureText(s) { return { width: s.length * 10 }; } };
  assert.deepEqual(wrapText(c, 'abcdef\n\nx y', 30), ['abc', 'def', '', 'x y']);
});
test('text wrapping breaks at spaces before splitting words', () => {
  const c = { measureText(s) { return { width: s.length * 10 }; } };
  assert.deepEqual(wrapText(c, 'the quick brown fox', 100), ['the quick', 'brown fox']);
  assert.deepEqual(wrapText(c, 'a abcdefgh', 50), ['a', 'abcde', 'fgh']);
  assert.deepEqual(wrapText(c, 'ab   cd', 40), ['ab', 'cd']);
});
test('new text stays readable at Fit and clamps to remaining image bounds', () => {
  for (const scale of [.25, .5, 1]) {
    const m = newTextLayout(scale, 4000, 3000);
    assert.equal(m.fontSize * scale, 18); assert.equal(m.lineHeight * scale, 24);
    assert.equal(m.w * scale, 260); assert.equal(m.h * scale, 96); assert.equal(m.padding * scale, 8);
    const resized = resize({ type: 'text', x: 10, y: 20, text: 'Readable', ...m }, m.w + 100, m.h + 20);
    assert.deepEqual(textMetrics(resized), textMetrics(m));
  }
  assert.deepEqual(newTextLayout(.5, 45, 30), { fontSize: 36, lineHeight: 48, padding: 16, w: 45, h: 30 });
  assert.deepEqual(textMetrics({}), { fontSize: 24, lineHeight: 30, padding: 10 });
});
