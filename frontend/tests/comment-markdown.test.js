import test from 'node:test';
import assert from 'node:assert/strict';
import { getSchema } from '@tiptap/core';
import { commentMarkdown, editorExtensions } from '../src/comment-markdown.js';
import { markdownHtml } from '../src/markdown.js';

const schema = getSchema(editorExtensions());
const { parse, serialize } = commentMarkdown(schema);
const text = (value, marks) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const doc = (...content) => schema.nodeFromJSON({ type: 'doc', content });
const paragraph = (...content) => ({ type: 'paragraph', content });
const br = { type: 'hardBreak' };
const NBSP = String.fromCharCode(160);
const bold = { type: 'bold' }, italic = { type: 'italic' }, strike = { type: 'strike' }, code = { type: 'code' };
const link = href => ({ type: 'link', attrs: { href, target: '_blank', rel: 'noopener noreferrer nofollow', class: null, title: null } });
// Long runs: COMMENT_FUZZ_RUNS=30000 COMMENT_FUZZ_SEED=11 node --test tests/comment-markdown.test.js
const RUNS = Number(process.env.COMMENT_FUZZ_RUNS) || 3000, SEED = Number(process.env.COMMENT_FUZZ_SEED) || 7;

// The stored Markdown reads back as the same document, so a reopened draft sends what was typed.
function roundTrip(value) {
  const markdown = serialize(value);
  assert.deepEqual(parse(markdown).toJSON(), value.toJSON(), markdown);
  assert.equal(serialize(parse(markdown)), markdown);
  return markdown;
}
// The visible text, which must never change.
const visible = node => node.textContent.split(NBSP).join(' ').replace(/\s/g, '');

test('plain text that looks like Markdown stays text', () => {
  const lines = ['404. Not Found', '500) Internal Server Error', '- not a list', '+ not a list', '# not a heading', '> not a quote', '---', '===', '| A | B |', '```', '~~~', '1. one'];
  roundTrip(doc(...lines.map(line => paragraph(text(line)))));
  // After a line break, too, where some of these would interrupt the paragraph.
  roundTrip(doc(paragraph(...lines.flatMap((line, i) => i ? [br, text(line)] : [text(line)]))));
  const markdown = roundTrip(doc(paragraph(text('Kept <div>as typed</div> & &lt; *not bold* file_name a_b_c'))));
  assert.match(markdownHtml(markdown), /Kept &lt;div&gt;as typed&lt;\/div&gt; &amp; &amp;lt; \*not bold\* file_name a_b_c/);
});

test('everyday formatting round trips', () => {
  for (const markdown of ['**Fixed** in *2.4*', 'See [docs](https://example.com/a%20b) and <https://example.com/x_y>', '~~old~~ new',
    'Run `npm test` now', '**before `code` after**', 'a***b***c', '**ab*cd***', '- one\n- two', '3. three\n4. four', '> quoted\\\n> more',
    '## Steps', '```js\nconst a = 1;\n```', '***', 'Line one\\\nline two'])
    assert.equal(serialize(parse(markdown)), markdown);
});

test('inline code keeps its spaces and backticks', () => {
  for (const value of [' a', 'a ', ' a ', NBSP + 'a' + NBSP, '`', 'a `b` c', '``x', ' `x` ']) roundTrip(doc(paragraph(text('x '), text(value, [code]), text(' y'))));
});

test('code blocks keep their code inside quotes and lists, and with any language', () => {
  for (const markdown of ['> ```\n> a  b\n> ```\n\nAfter', '- x\n\n  ```\n  a  b\n  ```\n- y', '~~~a`b\na  b\n~~~', '````\nbefore\n```\nafter\n````'])
    assert.equal(serialize(parse(markdown)), markdown);
});

test('links keep their address and their label', () => {
  for (const href of ['https://example.com/a%20b', 'https://example.com/wiki/Foo_(bar)', 'https://example.com/a)b', 'mailto:someone@example.com'])
    roundTrip(doc(paragraph(text('docs', [link(href)]))));
  assert.match(serialize(doc(paragraph(text('x', [link('https://example.com/a' + NBSP + 'b c')])))), /a%C2%A0b%20c\)/);
  assert.equal(parse('[https://example.com/a%20b](https://example.com/a%20b)').textContent, 'https://example.com/a%20b');
  assert.match(markdownHtml('<https://example.com/a%20b>'), />https:\/\/example\.com\/a%20b</);
});

test('neighbouring lists stay apart and rules stay rules', () => {
  for (const markdown of ['- a\n\n\n+ b', '1. a\n\n\n1) b', 'Text\n\n***']) assert.equal(serialize(parse(markdown)), markdown);
});

test('formatting Markdown cannot hold is taken off only where it goes wrong', () => {
  // Bold or strikethrough on a full stop right after a letter would show its delimiters.
  assert.equal(serialize(doc(paragraph(text('d'), text('.', [bold]), text(' end')))), 'd. end');
  assert.equal(serialize(doc(paragraph(text('x'), text('.', [strike])))), 'x.');
  assert.equal(serialize(doc(paragraph(text('d'), text('.', [bold])), paragraph(text('keep', [bold])))), 'd.\n\n**keep**');
});

test('the text survives a document from another schema', () => {
  const other = getSchema(editorExtensions());
  const value = other.nodeFromJSON({ type: 'doc', content: [paragraph(text('prefix ')), paragraph(text('d'), text('.', [bold]))] });
  assert.equal(serialize(value), 'prefix\n\nd.');
});

test('a long formatted comment is written quickly', () => {
  const content = Array.from({ length: 2000 }, () => [text('word '), text('bold', [bold]), text(' '), text('code', [code]), text(' ')]).flat();
  const started = performance.now();
  serialize(doc(paragraph(...content)));
  assert.ok(performance.now() - started < 1000, `took ${Math.round(performance.now() - started)} ms`);
});

// Random paragraphs, headings, quotes, and lists of Markdown-significant characters with random
// formatting and line breaks: whatever happens to the formatting, the text never changes.
test('random formatted text keeps every visible character', () => {
  let seed = SEED;
  const random = n => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
  const chars = ['a', 'b', 'Z', '1', ' ', ' ', '*', '_', '`', '.', ')', '-', '+', '#', '>', '<', '&', '|', ':', '=', '\\', '[', ']', '(', '!', '~', 'é', NBSP];
  const markSets = [[], [], [bold], [italic], [bold, italic], [strike], [code], [bold, code], [link('https://example.com/x_(y)')]];
  for (let run = 0; run < RUNS; run++) {
    const content = [];
    for (let segment = 0, count = 1 + random(6); segment < count; segment++) {
      if (random(8) === 0 && content.length) { content.push(br); continue; }
      let value = '';
      for (let i = 0, length = 1 + random(5); i < length; i++) value += chars[random(chars.length)];
      content.push(text(value, markSets[random(markSets.length)]));
    }
    const block = [
      () => paragraph(...content),
      () => ({ type: 'heading', attrs: { level: 1 + random(3) }, content }),
      () => ({ type: 'blockquote', content: [paragraph(...content)] }),
      () => ({ type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(...content)] }] }),
    ][random(4)]();
    const value = doc(block), markdown = serialize(value);
    assert.equal(visible(parse(markdown)), visible(value), JSON.stringify(markdown));
  }
});

test('Markdown the editor cannot hold is refused', () => {
  assert.throws(() => parse('| A | B |\n|---|---|\n| 1 | 2 |'));
  // HTML is text, and an image is a link to it, as on display.
  const value = parse('<div>x</div> ![i](https://example.com/i.png)');
  assert.equal(value.textContent, '<div>x</div> !i');
});
