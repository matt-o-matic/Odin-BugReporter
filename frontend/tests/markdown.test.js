import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownHtml } from '../src/markdown.js';

test('formats Markdown in comments', () => {
  assert.equal(markdownHtml('**Fixed** in *2.4*'), '<p><strong>Fixed</strong> in <em>2.4</em></p>\n');
  assert.equal(markdownHtml('- one\n- two'), '<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n');
  assert.match(markdownHtml('> quoted reply'), /<blockquote>\n<p>quoted reply<\/p>\n<\/blockquote>/);
  assert.match(markdownHtml('```\nTypeError: x is undefined\n```'), /<pre><code>TypeError: x is undefined\n<\/code><\/pre>/);
});

test('keeps plain-text comments readable', () => {
  // Comments typed in a plain text box kept their single line breaks.
  assert.equal(markdownHtml('Chrome 141\nWindows 11'), '<p>Chrome 141<br>\nWindows 11</p>\n');
  assert.equal(markdownHtml('The <div> stays & shows'), '<p>The &lt;div&gt; stays &amp; shows</p>\n');
  // The editor escapes these characters; they read as typed.
  assert.equal(markdownHtml('a &lt; b \\*not bold\\*'), '<p>a &lt; b *not bold*</p>\n');
});

test('opens links in a new tab and refuses scripts and images', () => {
  assert.equal(markdownHtml('[docs](https://example.com/a)'), '<p><a href="https://example.com/a" target="_blank" rel="noopener noreferrer">docs</a></p>\n');
  assert.match(markdownHtml('See https://example.com'), /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">/);
  assert.doesNotMatch(markdownHtml('[x](javascript:alert(1))'), /<a/);
  assert.doesNotMatch(markdownHtml('![tracker](https://example.com/pixel.png)'), /<img/);
  assert.doesNotMatch(markdownHtml('<script>alert(1)</script>'), /<script/);
});
