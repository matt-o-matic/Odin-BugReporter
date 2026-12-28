import MarkdownIt from 'markdown-it';
import { MarkdownParser, MarkdownSerializer } from 'prosemirror-markdown';
import { Transform } from '@tiptap/pm/transform';
import StarterKit from '@tiptap/starter-kit';
import Code from '@tiptap/extension-code';

// Converts between the comment editor's document and the Markdown stored for comments, with
// markdown-it reading and prosemirror-markdown writing. Text is escaped so any Markdown renderer
// shows it as typed. Anything the editor cannot hold (a table, for example) makes parse() throw so
// the caller can keep the text.
const tokenizer = new MarkdownIt('default', { html: false, breaks: true, linkify: false }).disable('image');
// A link's label is kept as written; markdown-it would otherwise decode %20 and the like in it.
tokenizer.normalizeLinkText = text => text;
const NBSP = String.fromCharCode(160);

const parseSpec = {
  blockquote: { block: 'blockquote' },
  paragraph: { block: 'paragraph' },
  list_item: { block: 'listItem' },
  bullet_list: { block: 'bulletList' },
  ordered_list: { block: 'orderedList', getAttrs: tok => ({ start: Number(tok.attrGet('start')) || 1 }) },
  heading: { block: 'heading', getAttrs: tok => ({ level: Number(tok.tag.slice(1)) }) },
  code_block: { block: 'codeBlock', noCloseToken: true },
  fence: { block: 'codeBlock', getAttrs: tok => ({ language: tok.info.trim() || null }), noCloseToken: true },
  hr: { node: 'horizontalRule' },
  hardbreak: { node: 'hardBreak' },
  // Comments keep single line breaks, as the display does.
  softbreak: { node: 'hardBreak' },
  em: { mark: 'italic' },
  strong: { mark: 'bold' },
  s: { mark: 'strike' },
  link: { mark: 'link', getAttrs: tok => ({ href: tok.attrGet('href'), title: tok.attrGet('title') || null }) },
  code_inline: { mark: 'code', noCloseToken: true },
};

// Backslash-escapes what Markdown would read as formatting. At the start of a line, which is the
// start of a block or the text after a line break, it also escapes what would begin a list,
// quote, heading, rule, fence, or table. An underscore between letters or digits stays as it is.
const word = /[\p{L}\p{N}]/u;
function escapeText(text, lineStart) {
  let out = text.replace(/[`*\\~[\]_<>&]/g, (mark, index) => mark === '_' && word.test(text[index - 1] || '') && word.test(text[index + 1] || '') ? mark : '\\' + mark);
  if (lineStart) out = out.replace(/^(\s*)(?:([-+=#|:])|(\d+)([.)]))/, (all, space, mark, digits, dot) => space + (mark ? '\\' + mark : digits + '\\' + dot));
  return out;
}

// A link destination cannot hold whitespace or angle brackets, so those are percent-encoded as
// UTF-8. Parentheses and backslashes are escaped, which keeps the address as it was.
const destination = href => href.replace(/[\s<>]/gu, encodeURIComponent).replace(/[()\\]/g, '\\$&');

// A code span's backticks: one more than the longest run inside, and padding where markdown-it
// would otherwise strip a space from each end or merge a backtick into the delimiter.
function codeDelimiter(text) {
  const ticks = '`'.repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map(run => run[0].length)) + 1);
  const pad = /^`|`$/.test(text) || /^ [^]* $/.test(text) ? ' ' : '';
  return { open: ticks + pad, close: pad + ticks };
}

// A code block's fence: backticks, or tildes when the language holds a backtick, which a backtick
// fence's info string cannot. It is longer than any run of its character inside the code.
function fenceOf(node) {
  const char = (node.attrs.language || '').includes('`') ? '~' : '`';
  const runs = node.textContent.match(char === '`' ? /`{3,}/g : /~{3,}/g) || [];
  return char.repeat(Math.max(3, ...runs.map(run => run.length + 1)));
}

// Whether a list directly follows an odd number of lists of its kind. Lists side by side alternate
// their markers, as Markdown starts a new list only when the marker changes.
function alternate(node, parent, index) {
  let count = 0;
  while (index - count - 1 >= 0 && parent.child(index - count - 1).type === node.type) count++;
  return count % 2 === 1;
}

const serializer = new MarkdownSerializer({
  blockquote(state, node) { state.wrapBlock('> ', null, node, () => state.renderContent(node)); },
  codeBlock(state, node) {
    state.write(fenceOf(node) + (node.attrs.language || '') + '\n');
    state.text(node.textContent, false);
    // Written apart from the newline, so a block inside a quote or list gets its prefix here too.
    state.write('\n');
    state.write(fenceOf(node));
    state.closeBlock(node);
  },
  heading(state, node) {
    state.write('#'.repeat(node.attrs.level) + ' ');
    state.renderInline(node, false);
    // A heading's trailing #s after a space would be read as an optional closing sequence.
    state.out = state.out.replace(/(\s)(#+)$/, '$1\\$2');
    state.closeBlock(node);
  },
  // *** rather than ---: in a list item, "- ---" reads as one rule, and --- under text as a heading.
  horizontalRule(state, node) { state.write('***'); state.closeBlock(node); },
  // A bullet list uses - or +; * would make "* ***" a rule.
  bulletList(state, node, parent, index) {
    const bullet = alternate(node, parent, index) ? '+ ' : '- ';
    state.renderList(node, '  ', () => bullet);
  },
  orderedList(state, node, parent, index) {
    const start = node.attrs.start ?? 1, width = String(start + node.childCount - 1).length, mark = alternate(node, parent, index) ? ') ' : '. ';
    state.renderList(node, ' '.repeat(width + 2), i => String(start + i).padStart(width) + mark);
  },
  listItem(state, node) { state.renderContent(node); },
  paragraph(state, node) { state.renderInline(node); state.closeBlock(node); },
  hardBreak(state, node, parent, index) {
    for (let i = index + 1; i < parent.childCount; i++) if (parent.child(i).type !== node.type) { state.write('\\\n'); return; }
  },
  text(state, node, parent, index) {
    if (state.inAutolink) { state.text(node.text, false); return; }
    const lineStart = state.atBlockStart || (index > 0 && parent.child(index - 1).type.name === 'hardBreak');
    // Chrome types a non-breaking space after formatted text; outside code it is stored as a space.
    state.text(escapeText(node.text.split(NBSP).join(' '), lineStart), false);
  },
}, {
  italic: { open: '*', close: '*', mixable: true, expelEnclosingWhitespace: true },
  bold: { open: '**', close: '**', mixable: true, expelEnclosingWhitespace: true },
  strike: { open: '~~', close: '~~', mixable: true, expelEnclosingWhitespace: true },
  link: {
    // A link whose text is its own address is written <address>.
    open(state, mark, parent, index) {
      const node = parent.child(index), { href, title } = mark.attrs;
      state.inAutolink = !title && node.isText && node.text === href && /^(https?:|mailto:)[^\s<>]+$/i.test(href) &&
        (index === parent.childCount - 1 || !mark.isInSet(parent.child(index + 1).marks));
      return state.inAutolink ? '<' : '[';
    },
    close(state, mark) {
      const autolink = state.inAutolink, { href, title } = mark.attrs;
      state.inAutolink = undefined;
      return autolink ? '>' : '](' + destination(href) + (title ? ' "' + title.replace(/["\\]/g, '\\$&') + '"' : '') + ')';
    },
    mixable: true,
  },
  code: {
    open: (state, mark, parent, index) => codeDelimiter(parent.child(index).text || '').open,
    close: (state, mark, parent, index) => codeDelimiter(parent.child(index - 1).text || '').close,
    escape: false,
  },
}, { hardBreakNodeName: 'hardBreak', tightLists: true });

// Formatting the safety net may take off where Markdown would misread it. Inline code stays.
const FORMATTING = ['bold', 'italic', 'strike', 'link'];

export function commentMarkdown(schema) {
  const parser = new MarkdownParser(schema, tokenizer, parseSpec);
  const parse = markdown => parser.parse(markdown);
  const write = doc => serializer.serialize(doc).trim();
  // Whether the Markdown reads back with every visible character of the document.
  const sameText = (markdown, doc) => {
    try { return parse(markdown).textContent.replace(/\s/g, '') === doc.textContent.split(NBSP).join(' ').replace(/\s/g, ''); } catch { return false; }
  };
  const without = (doc, from, to) => {
    const change = new Transform(doc);
    for (const name of FORMATTING) change.removeMark(from, to, schema.marks[name]);
    return change.doc;
  };

  // Writes a document as Markdown. Some formatting has no Markdown form, such as bold on a full
  // stop right after a letter; written anyway, its delimiters would show as text. So the result is
  // read back, and where any visible character differs, the paragraphs that go wrong lose their
  // bold, italic, strikethrough, and links, then if need be the whole comment does. The text is
  // never lost or changed.
  function serialize(doc) {
    try {
      const markdown = write(doc);
      if (sameText(markdown, doc)) return markdown;
      let fixed = doc;
      doc.descendants((node, pos) => {
        if (!node.isTextblock || node.type.name === 'codeBlock') return true;
        const alone = schema.node('doc', null, [schema.node('paragraph', null, node.content)]);
        if (!sameText(write(alone), alone)) fixed = without(fixed, pos, pos + node.nodeSize);
        return false;
      });
      for (const attempt of [fixed, without(doc, 0, doc.content.size)]) {
        const written = write(attempt);
        if (sameText(written, attempt)) return written;
      }
    } catch {
      // Falls through to plain text.
    }
    const lines = [];
    doc.descendants(node => {
      if (node.type.name === 'codeBlock') { lines.push(fenceOf(node) + '\n' + node.textContent + '\n' + fenceOf(node)); return false; }
      if (!node.isTextblock) return true;
      lines.push(escapeText(node.textContent.split(NBSP).join(' ').trim(), true));
      return false;
    });
    return lines.join('\n\n');
  }
  // parse() throws when the Markdown holds something the editor has no place for.
  return { parse, serialize };
}

// The editor's extensions, shared so the editor and the tests build the same schema; each editor
// gets its own instances. Inline code may sit inside bold, italic, strikethrough, or a link, as
// Markdown allows; ranked after the other marks, it is written innermost.
export const editorExtensions = () => [
  StarterKit.configure({ underline: false, code: false, link: { openOnClick: false, autolink: true, defaultProtocol: 'https' } }),
  Code.extend({ excludes: '', priority: 50 }),
];
