<script setup>
import { nextTick, ref, useId, watch } from 'vue';
import { getSchema } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import Icon from './Icon.vue';
import { commentMarkdown, editorExtensions } from './comment-markdown.js';

// A rich text field whose value is Markdown. Typing Markdown (**bold**, - list, > quote, ```)
// formats as you type, and pasted plain text is read as Markdown when the editor can hold all of it.
const props = defineProps({ modelValue: { type: String, default: '' }, placeholder: { type: String, default: '' }, limit: { type: Number, default: 0 }, disabled: Boolean, autofocus: Boolean });
const emit = defineEmits(['update:modelValue']);
const labelId = useId(), linkId = useId();

const extensions = editorExtensions();
// Reads drafts before the editor exists; JSON content suits any schema. Saving uses a converter
// built on the editor's own schema, so the nodes it makes fit the editor's document.
const reader = commentMarkdown(getSchema(extensions));
let writer = null;
const converter = instance => (writer ||= commentMarkdown(instance.schema));
// Markdown the editor cannot hold, such as a table, opens as its plain lines.
function content(value) {
  if (!value) return null;
  try { return reader.parse(value).toJSON(); }
  catch { return { type: 'doc', content: value.split(/\r?\n/).map(line => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })) }; }
}

let current = props.modelValue;
const editor = useEditor({
  content: content(current),
  editable: !props.disabled,
  autofocus: props.autofocus ? 'end' : false,
  extensions,
  editorProps: {
    attributes: state => ({ role: 'textbox', 'aria-multiline': 'true', 'aria-labelledby': labelId, 'aria-placeholder': props.placeholder || null, 'data-placeholder': props.placeholder, 'data-empty': String(state.doc.childCount === 1 && !state.doc.textContent), class: 'rich-input markdown' }),
    // ProseMirror collapses runs of spaces in pasted HTML except where the element keeps them, as
    // a pre does. Inline code keeps its spaces; it cannot hold line breaks, so those become spaces.
    transformPastedHTML(html) {
      const pasted = document.createElement('template');
      pasted.innerHTML = html;
      // The editor has no tables, so a pasted table becomes a line per row with its cells
      // separated by |, rather than its text running together.
      for (const table of pasted.content.querySelectorAll('table')) {
        const rows = [...table.querySelectorAll('tr')].map(row => {
          const line = document.createElement('p');
          line.textContent = [...row.querySelectorAll('th,td')].map(cell => cell.textContent.trim()).join(' | ');
          return line;
        });
        table.replaceWith(...rows);
      }
      for (const code of pasted.content.querySelectorAll('code')) {
        if (code.closest('pre')) continue;
        code.textContent = code.textContent.replace(/\r?\n/g, ' ');
        code.style.whiteSpace = 'pre';
      }
      return pasted.innerHTML;
    },
    // Pasted Markdown is formatted unless it holds something the editor cannot, such as a table;
    // then the text is pasted as it is.
    handlePaste(view, event) {
      const text = event.clipboardData?.getData('text/plain');
      if (!text || event.clipboardData.getData('text/html') || editor.value.isActive('codeBlock') || editor.value.isActive('code')) return false;
      let pasted;
      try { pasted = converter(editor.value).parse(text); } catch { return false; }
      editor.value.commands.insertContent(pasted.toJSON().content);
      return true;
    },
  },
  onUpdate({ editor }) {
    current = editor.isEmpty ? '' : converter(editor).serialize(editor.state.doc);
    emit('update:modelValue', current);
  },
});
// The parent clears the field after sending.
watch(() => props.modelValue, value => {
  if (value === current || !editor.value) return;
  current = value;
  editor.value.commands.setContent(content(value), { emitUpdate: false });
});
// Disabling while a request runs must not rewrite the draft, or a retry would send different text.
watch(() => props.disabled, value => editor.value?.setEditable(!value, false));

const tools = [
  { name: 'bold', label: 'Bold', icon: 'bold', run: chain => chain.toggleBold() },
  { name: 'italic', label: 'Italic', icon: 'italic', run: chain => chain.toggleItalic() },
  { name: 'code', label: 'Inline code', icon: 'code', run: chain => chain.toggleCode() },
  { name: 'bulletList', label: 'Bullets', icon: 'bullets', run: chain => chain.toggleBulletList() },
  { name: 'orderedList', label: 'Numbered', icon: 'numbered', run: chain => chain.toggleOrderedList() },
  { name: 'blockquote', label: 'Quote', icon: 'quote', run: chain => chain.toggleBlockquote() },
  { name: 'codeBlock', label: 'Code block', icon: 'terminal', run: chain => chain.toggleCodeBlock() },
];
// ProseMirror learns of a selection made with the keyboard from the selectionchange event,
// which can arrive after a quick press on a toolbar button. The button reads it first, while the
// editor still has focus. These are ProseMirror internals; without them the button acts as before.
function readSelection() {
  const observer = editor.value?.view.domObserver;
  observer?.forceFlush?.();
  observer?.flush?.();
}
const format = tool => tool.run(editor.value.chain().focus()).run();

// The link field opens under the toolbar. Enter applies it; it never submits the outer form.
const link = ref(null), linkInput = ref(), linkError = ref('');
async function openLink() {
  linkError.value = '';
  link.value = editor.value.getAttributes('link').href || '';
  await nextTick();
  linkInput.value?.focus();
}
// Focus moves back at once. The focus command waits a frame, and removing the field first would
// leave focus on the page, losing a key typed in between.
function finishLink() { editor.value.view.focus(); link.value = null; linkError.value = ''; }
function applyLink() {
  let href = link.value.trim();
  if (!href) return removeLink();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) href = (/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(href) ? 'mailto:' : 'https://') + href;
  let url;
  try { url = new URL(href); } catch { url = null; }
  if (!url || !['http:', 'https:', 'mailto:'].includes(url.protocol)) { linkError.value = 'Enter a web address or an email address.'; return; }
  href = url.href;
  const chain = editor.value.chain().focus().extendMarkRange('link');
  if (editor.value.state.selection.empty && !editor.value.isActive('link')) chain.insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run();
  else chain.setLink({ href }).run();
  // Typing next continues after the link instead of replacing its text.
  editor.value.commands.setTextSelection(editor.value.state.selection.to);
  finishLink();
}
// ProseMirror cancels Escape, which would keep a dialog from closing. It needs no Escape itself.
function passEscape(event) { if (event.key === 'Escape') event.stopPropagation(); }
function removeLink() {
  editor.value.chain().extendMarkRange('link').unsetLink().run();
  // Typing next continues after the text instead of replacing it.
  editor.value.commands.setTextSelection(editor.value.state.selection.to);
  finishLink();
}
</script>

<template>
  <div class="rich-field">
    <span :id="labelId" class="field-label"><slot/></span>
    <div class="rich-editor" :class="{ disabled }">
      <div class="format-tools" role="group" aria-label="Text formatting">
        <button v-for="tool in tools" :key="tool.name" type="button" class="icon-button" :aria-label="tool.label" :aria-pressed="String(!!editor?.isActive(tool.name))" :disabled="disabled || !editor" @mousedown.prevent="readSelection" @click="format(tool)"><Icon :name="tool.icon"/><span class="control-tooltip" aria-hidden="true">{{ tool.label }}</span></button>
        <button type="button" class="icon-button" aria-label="Link" :aria-pressed="String(!!editor?.isActive('link'))" :aria-expanded="String(link !== null)" :aria-controls="linkId" :disabled="disabled || !editor" @mousedown.prevent="readSelection" @click="link === null ? openLink() : finishLink()"><Icon name="link"/><span class="control-tooltip" aria-hidden="true">Link</span></button>
      </div>
      <div v-if="link !== null" :id="linkId" class="link-field" @keydown.esc.stop.prevent="finishLink">
        <label>Link address<input ref="linkInput" v-model="link" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://example.com" :disabled="disabled" @keydown.enter.prevent="applyLink"></label>
        <div class="row wrap"><button type="button" :disabled="disabled" @click="applyLink">Apply</button><button v-if="editor?.isActive('link')" type="button" :disabled="disabled" @click="removeLink">Remove link</button><button type="button" @click="finishLink">Cancel</button></div>
        <p v-if="linkError" role="alert" class="small error-text">{{ linkError }}</p>
      </div>
      <EditorContent :editor="editor" @keydown.capture="passEscape"/>
    </div>
    <p v-if="limit && modelValue.length > limit" role="status" class="small error-text">Too long by {{ (modelValue.length - limit).toLocaleString() }} characters, counting formatting. Use at most {{ limit.toLocaleString() }}.</p>
  </div>
</template>
