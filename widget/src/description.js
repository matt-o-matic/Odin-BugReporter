import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';

const allowed = new Set(['p', 'br', 'strong', 'em', 'ul', 'ol', 'li']);
const discarded = new Set(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template']);

export function sanitizeDescription(html, doc = document) {
  const source = doc.createElement('template'); source.innerHTML = html;
  const output = doc.createElement('div');
  function copy(node, parent) {
    if (node.nodeType === 3) { parent.append(doc.createTextNode(node.textContent)); return; }
    if (node.nodeType !== 1) return;
    const name = node.localName;
    if (discarded.has(name)) return;
    const tag = ({ b: 'strong', i: 'em', div: 'p' })[name] || name;
    const target = allowed.has(tag) ? doc.createElement(tag) : parent;
    if (target !== parent) parent.append(target);
    for (const child of node.childNodes) copy(child, target);
  }
  for (const child of source.content.childNodes) copy(child, output);
  return output.innerHTML;
}

export function plainDescriptionHtml(text, doc = document) {
  const node = doc.createElement('p'); node.textContent = text;
  return node.outerHTML;
}

export function mountDescription(element, toolbar, report, changed) {
  const editor = new Editor({
    element,
    extensions: [StarterKit.configure({ blockquote: false, code: false, codeBlock: false, heading: false, horizontalRule: false, strike: false, link: false, underline: false, trailingNode: false })],
    content: sanitizeDescription(report.descriptionHtml || plainDescriptionHtml(report.description || '')),
    editorProps: {
      attributes: { role: 'textbox', 'aria-label': 'What went wrong?', 'aria-multiline': 'true', 'data-placeholder': 'What happened? List the steps to reproduce it, what you expected, and what you saw instead.', 'data-description': '' },
      transformPastedHTML: html => sanitizeDescription(html),
    },
    onUpdate: ({ editor }) => {
      report.description = editor.getText({ blockSeparator: '\n' });
      report.descriptionHtml = sanitizeDescription(editor.getHTML());
      changed();
    },
    onTransaction: ({ editor }) => {
      editor.view.dom.dataset.empty = String(editor.isEmpty);
      for (const button of toolbar.querySelectorAll('[data-format]')) button.setAttribute('aria-pressed', String(editor.isActive(button.dataset.format)));
    },
  });
  editor.view.dom.dataset.empty = String(editor.isEmpty);
  const commands = { bold: 'toggleBold', italic: 'toggleItalic', bulletList: 'toggleBulletList', orderedList: 'toggleOrderedList' };
  for (const button of toolbar.querySelectorAll('[data-format]')) {
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => editor.chain().focus()[commands[button.dataset.format]]().run();
  }
  return editor;
}
