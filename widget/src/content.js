import DOMPurify from 'dompurify';
import { icon, iconButtonContent } from '../../shared/icons.js';
import { LIMITS, normalize, pageKey, emptyDraft, parseDraft, serializeDraft, unsent, unsentCount, storedCount, editBlocked, clearsOnUpdate, findElement, showsText, sourceHints, landmark, nearestHeading, selectorFor } from './content-model.js';
import { measure, renderPair, boxFor, toBytes, storage } from './content-shots.js';
import { openReview, sendPages, stopSending, sentDialog } from './content-send.js';
import css from './content-style.js';

// Page edits: the edit bar and its modes, editing page text in place, the stored draft, reapplying edits on each
// load, page screenshots, and sending. widget.js loads this module only when the stored mode needs it.
export const esc = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const apple = /Macintosh|iPhone|iPad|iPod/.test(navigator.userAgent), modClick = apple ? '⌘-click' : 'Ctrl+click';
const uuid = () => crypto.randomUUID(), newId = prefix => prefix + crypto.randomUUID().slice(0, 8), now = () => new Date().toISOString();
const SKIP = 'script,style,template,iframe,canvas,video,audio,object,embed,select,textarea,input,option,head,noscript';
const BLOCK = /^(block|flow-root|list-item|table-cell|table-caption|flex|grid)$/;
const plaintext = (() => { const probe = document.createElement('div'); probe.contentEditable = 'plaintext-only'; return probe.contentEditable === 'plaintext-only'; })();
let ctx, storeKey, key, draft, mode = 'off', provisional = false, store, bar, outline, focusLine, spot, hint, observer, panel, editorModule;
let unsaved = false, notice = '', noticeTimer, deadline = Infinity, editing = null, pointer = null, frame = 0, shooting = null, again = false, shotTimer = null, sending = '', effective = 'off', persistQueued = false;
// Edit ID → { el, original nodes, rewrites, after, afterHtml } for text, or { meta, original } for the title and description.
const applied = new Map(), labels = new Map();

export const ui = () => editorModule ||= import(/* @vite-ignore */ new URL('./editor.js', import.meta.url).href).catch(error => { editorModule = null; throw error; });
const read = () => { try { return parseDraft(localStorage.getItem(storeKey)); } catch { return emptyDraft(); } };
const here = () => draft.pages[key], editsOf = page => page?.edits || [], findEdit = id => editsOf(here()).find(e => e.id === id);
// Edits show only where reporting and page text editing are both on. Until the first status check, this tab's last answer stands.
const on = () => ctx.reporting === null ? provisional : ctx.reporting === true && ctx.editing === true;
export const shown = () => Boolean(ctx && on() === true && mode !== 'off');
const applying = () => shown() && (mode === 'edit' || mode === 'preview');
export const locked = () => Boolean(draft?.sending);
export const shownCount = () => [...applied.keys()].filter(id => findEdit(id) && !findEdit(id).sent).length;
const reportUrl = id => `${ctx.config.service}/?projectId=${encodeURIComponent(ctx.config.projectId)}&reportId=${encodeURIComponent(id)}`;

export function start(context) {
  if (ctx) return;
  ctx = context; storeKey = `${ctx.key}:content`; key = pageKey(location.href); store = storage(`${ctx.key}|`);
  try { provisional = sessionStorage.getItem(`${ctx.key}:on`) === '1'; } catch {}
  draft = read(); mode = draft.mode || 'off';
  const style = document.createElement('style'); style.textContent = css; ctx.root.append(style);
  const layer = document.createElement('div');
  layer.innerHTML = `<div class="content-outline" hidden></div><div class="content-outline editing" hidden></div><div class="content-spot" hidden></div><div class="content-hint" hidden></div><div class="content-bar" role="toolbar" aria-label="Page edits" hidden><div class="content-modes" role="group" aria-label="Page edit mode"><button data-mode="edit" aria-pressed="false">Edit</button><button data-mode="preview" aria-pressed="false">Preview</button><button data-mode="original" aria-pressed="false">Original</button></div><p class="content-status" role="status" aria-live="polite"></p><button data-shot hidden aria-label="Retry screenshots">Retry</button><button data-retry hidden aria-label="Retry sending">Retry</button><button data-stop hidden>Stop sending</button><button data-changes aria-haspopup="dialog">Changes</button><button class="primary" data-send>Send changes</button><button data-off aria-label="Turn off page edits">${icon('close')}</button></div>`;
  ctx.root.append(...layer.children);
  [outline, focusLine, spot, hint, bar] = ['.content-outline:not(.editing)', '.content-outline.editing', '.content-spot', '.content-hint', '.content-bar'].map(s => ctx.root.querySelector(s));
  bar.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode));
  bar.querySelector('[data-off]').onclick = () => setMode('off');
  bar.querySelector('[data-changes]').onclick = () => openPanel().catch(error => say(error.message));
  bar.querySelector('[data-send]').onclick = () => review();
  bar.querySelector('[data-shot]').onclick = () => shoot();
  bar.querySelector('[data-retry]').onclick = () => retry();
  bar.querySelector('[data-stop]').onclick = () => { stopSending(app); refresh(); };
  observer = new MutationObserver(mutated);
  addEventListener('storage', synced);
  addEventListener('scroll', redraw, { capture: true, passive: true }); addEventListener('resize', redraw);
  addEventListener('pageshow', event => { if (event.persisted) synced(); });
  addEventListener('pagehide', () => commit());
  addEventListener('blur', () => { if (pointer) { pointer.mod = false; redraw(); } });
  const ready = () => { adopt(); observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true }); refresh(); arrive(false); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true }); else ready();
  // Late-rendered text can still match until two seconds after the load event; then each edit gets its label.
  const loaded = () => { const nav = performance.getEntriesByType?.('navigation')?.[0], at = nav?.loadEventEnd ? performance.timeOrigin + nav.loadEventEnd : Date.now(); deadline = at + 2000; setTimeout(settle, Math.max(0, deadline - Date.now())); };
  if (document.readyState === 'complete') loaded(); else addEventListener('load', loaded, { once: true });
}

// widget.js applied plain-text edits before this module arrived. Take them over so they can be restored.
function adopt() {
  for (const [id, el, original] of ctx.early.splice(0)) { const e = findEdit(id); if (e && el.isConnected && normalize(el.textContent) === e.after) { applied.set(id, { el, original, rewrites: [], after: e.after }); mark(e, 'applied'); } }
}

function write() {
  try { localStorage.setItem(storeKey, serializeDraft(draft)); unsaved = false; } catch { unsaved = true; }
  renderBar(); ctx.update();
}
// Labels are kept in the draft so a review sent from another page knows which edits were Live or not found.
function mark(e, status) {
  labels.set(e.id, status);
  if (status === 'pending' || e.status === status) return;
  e.status = status;
  if (!persistQueued) { persistQueued = true; queueMicrotask(() => { persistQueued = false; write(); renderPanel(); }); }
}
function say(message) { notice = message; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { notice = ''; renderBar(); }, 10000); renderBar(); }

// Makes the page match the mode: edits applied in Edit and Preview, the original text otherwise.
function refresh() {
  if (!document.body) return;
  const apply = applying(), next = shown() ? mode : 'off';
  if (apply) applyAll(); else restoreAll();
  if (apply) document.documentElement.setAttribute('data-bugreporter-editing', mode); else document.documentElement.removeAttribute('data-bugreporter-editing');
  if (next !== effective) { effective = next; document.dispatchEvent(new CustomEvent('bugreporter:content-mode', { detail: { mode: next } })); }
  if (mode !== 'edit' || !apply || locked()) { commit(); pointer = null; }
  if (!shown()) panel?.close();
  redraw(); renderBar(); renderPanel(); ctx.update();
}
export async function setMode(next) {
  if (!['edit', 'preview', 'original', 'off'].includes(next)) return;
  commit();
  // A switch away from Edit completes after the pending screenshot, so it shows the edits as made.
  if (mode === 'edit' && next !== 'edit') await flushShot().catch(() => {});
  mode = draft.mode = next;
  write(); refresh();
}
export function status() { refresh(); }

function applyAll() {
  const edits = editsOf(here()), covered = new Set(edits.filter(e => !e.sent && e.supersedes).map(e => e.supersedes.editId));
  for (const [id, a] of [...applied]) { const e = edits.find(x => x.id === id); if (a.el && a.el === editing?.el) continue; if (!e || covered.has(id) || e.after !== a.after || (e.afterHtml ?? null) !== (a.afterHtml ?? null)) restore(id); }
  for (const e of edits) if (!covered.has(e.id) && !applied.has(e.id) && e.id !== editing?.id) attach(e);
  observer?.takeRecords();
}
const metaTag = () => document.querySelector('meta[name="description" i]');
const detailText = target => normalize(target === 'title' ? document.title : metaTag()?.content);
function attach(e) {
  if (e.target !== 'text') {
    const meta = e.target === 'meta-description' ? metaTag() : null;
    if ((e.target === 'meta-description' && !meta) || detailText(e.target) !== e.before) return pend(e);
    applied.set(e.id, { meta, original: meta ? meta.content : document.title, after: e.after });
    if (meta) meta.content = e.after; else document.title = e.after;
    return mark(e, 'applied');
  }
  const el = findElement(document, e);
  if (!el || [...applied.values()].some(a => a.el === el) || el === editing?.el) return pend(e);
  const original = [...el.childNodes], result = put(el, e);
  applied.set(e.id, { el, original, rewrites: [], after: e.after, afterHtml: e.afterHtml });
  mark(e, result);
}
// Markup is set only when the element still has the recorded original markup, limited to that markup's tags and attributes.
function put(el, e) {
  if (e.afterHtml != null && el.innerHTML === e.beforeHtml) { el.innerHTML = clean(e.afterHtml, e.beforeHtml); return 'applied'; }
  const simplified = e.afterHtml != null && el.children.length > 0;
  el.textContent = e.after;
  return simplified ? 'formatting-simplified' : 'applied';
}
function clean(html, original) {
  const t = document.createElement('template'), tags = new Set(), attrs = new Set(); t.innerHTML = original;
  for (const node of t.content.querySelectorAll('*')) { tags.add(node.localName); for (const a of node.attributes) attrs.add(a.name); }
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: [...tags], ALLOWED_ATTR: [...attrs] });
}
const final = e => (e.target === 'text' ? showsText(document, e, e.after) : detailText(e.target) === e.after) ? 'live' : 'not-found';
const found = e => e.target === 'text' ? Boolean(findElement(document, e)) : detailText(e.target) === e.before;
function pend(e) { mark(e, Date.now() < deadline ? 'pending' : final(e)); }
function restore(id) {
  const a = applied.get(id); if (!a) return;
  applied.delete(id);
  if (a.el) { if (a.el.isConnected) a.el.replaceChildren(...a.original); }
  else if (a.meta) a.meta.content = a.original; else document.title = a.original;
}
function restoreAll() { for (const id of [...applied.keys()]) restore(id); observer?.takeRecords(); }

// The page rewrote an applied element: apply again up to three times in ten seconds, then leave it to the page.
function mutated(records) {
  if (!applying() || records.every(r => editing?.el.contains(r.target))) return;
  const edits = editsOf(here()), time = Date.now();
  for (const [id, a] of [...applied]) {
    const e = edits.find(x => x.id === id);
    if (!a.el || !e || a.el === editing?.el) continue;
    const connected = a.el.isConnected, text = connected ? normalize(a.el.textContent) : null;
    if (text === e.after) continue;
    if (connected && text !== e.before) { applied.delete(id); mark(e, 'page-changed'); continue; }
    a.rewrites = a.rewrites.filter(t => time - t < 10000);
    const el = connected ? a.el : findElement(document, e);
    if (!el || a.rewrites.length >= 3) { applied.delete(id); if (el) mark(e, 'page-changed'); else pend(e); continue; }
    a.rewrites.push(time); a.el = el; a.original = [...el.childNodes]; mark(e, put(el, e));
  }
  if (time < deadline) applyAll();
  observer.takeRecords(); redraw();
}

// Two seconds after load: label what was not found, and clear sent edits that the site has caught up with.
function settle() {
  deadline = 0;
  const page = here(); if (!page) { arrive(true); return; }
  if (applying()) applyAll();
  const covering = e => page.edits.find(n => n.supersedes?.editId === e.id && !n.sent), coveredFound = e => applied.has(covering(e)?.id);
  for (const e of page.edits) if (!applied.has(e.id) && !covering(e) && (labels.get(e.id) || 'pending') === 'pending') mark(e, found(e) ? (['live', 'not-found', 'pending', undefined].includes(e.status) ? 'applied' : e.status) : final(e));
  const cleared = page.edits.filter(e => clearsOnUpdate(e, ctx.config.appVersion, applied.has(e.id) || coveredFound(e) || found(e)));
  for (const e of cleared) { restore(e.id); page.edits.splice(page.edits.indexOf(e), 1); }
  if (cleared.length) { if (!page.edits.length) dropPage(key); say(`${cleared.length} sent ${cleared.length === 1 ? 'change is' : 'changes are'} now on the site and ${cleared.length === 1 ? 'was' : 'were'} removed from your edits.`); write(); refresh(); }
  if (needsShot()) scheduleShot(0);
  renderPanel(); arrive(true);
}

function synced(event) {
  if ((event && event.key !== storeKey && event.key !== null) || unsaved) return;
  const next = read();
  for (const [id, a] of [...applied]) { const e = editsOf(next.pages[key]).find(x => x.id === id); if (a.el && a.el === editing?.el) continue; if (!e || e.after !== a.after || (e.afterHtml ?? null) !== (a.afterHtml ?? null)) restore(id); }
  draft = next; mode = next.mode || 'off';
  refresh();
}
export function navigated() {
  const next = pageKey(location.href); if (!ctx || next === key) return;
  commit(); restoreAll(); labels.clear(); key = next; deadline = Date.now() + 2000; setTimeout(settle, 2000); refresh();
}

// The element a click would edit: the nearest block-level box, or a, button or label, that has text and no block-level text inside.
const display = el => getComputedStyle(el).display;
const block = el => BLOCK.test(display(el)) || /flex|grid/.test(el.parentElement ? display(el.parentElement) : '');
const leaf = el => { const all = el.querySelectorAll('*'); return all.length < 400 && ![...all].some(child => block(child) && normalize(child.textContent)); };
const ownText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.data.trim());
let picked = [null, null];
function pick(node) {
  if (editing?.el.contains(node)) return editing.el;
  if (picked[0] === node) return picked[1];
  let el = node?.nodeType === 1 ? node : node?.parentElement, result = null;
  if (el && !el.closest(SKIP) && !el.closest('[data-bugreporter]')) for (; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    if (el.closest('svg')) continue;
    if (el.isContentEditable) break;
    const text = normalize(el.textContent); if (!text) continue;
    if (text.length > LIMITS.text) break;
    const isBlock = block(el);
    if (isBlock || el.matches('a,button,label')) { if (leaf(el) || ownText(el)) { result = el; break; } if (isBlock) break; }
  }
  picked = [node, result];
  return result;
}

function begin(el) {
  const id = [...applied].find(([, a]) => a.el === el)?.[0], e = id && findEdit(id), blocked = !(e && !e.sent) && editBlocked(draft, key);
  if (blocked) { say(blocked); return; }
  editing = { el, id, nodes: [...el.childNodes].map(n => n.cloneNode(true)), prev: el.getAttribute('contenteditable') };
  el.setAttribute('contenteditable', plaintext ? 'plaintext-only' : 'true');
  observer.takeRecords(); redraw();
}
const markup = nodes => { const d = document.createElement('div'); d.append(...nodes.map(n => n.cloneNode(true))); return d.innerHTML; };
const editedMarkup = el => { const copy = el.cloneNode(true); while (copy.lastChild?.nodeName === 'BR') copy.lastChild.remove(); return copy.innerHTML; };
function end() { const { el, prev } = editing; editing = null; if (prev == null) el.removeAttribute('contenteditable'); else el.setAttribute('contenteditable', prev); redraw(); return el; }
function cancel() { if (!editing) return; const nodes = editing.nodes, el = end(); el.replaceChildren(...nodes); observer.takeRecords(); }
// Enter, blur, or a click elsewhere: record the change. The first edit to an element keeps its original text;
// returning to it removes the edit. Editing a sent edit starts a new edit that supersedes it.
function commit() {
  if (!editing) return;
  const { id, nodes } = editing, el = end(), text = normalize(el.textContent), start = normalize(nodes.map(n => n.textContent).join(''));
  if (text === start) { observer.takeRecords(); return; }
  if (!text || text.length > LIMITS.text) { el.replaceChildren(...nodes); observer.takeRecords(); say(text ? 'Keep the text under 10,000 characters.' : 'Text cannot be removed entirely. Type the new wording instead.'); return; }
  const e = id && findEdit(id), a = id && applied.get(id), time = now();
  let page = here();
  if (e && !e.sent) {
    if (text === e.before) { restore(id); page.edits.splice(page.edits.indexOf(e), 1); applyAll(); }
    else { e.after = a.after = text; e.editedAt = time; if (e.beforeHtml != null) { const html = editedMarkup(el); if (html.length <= LIMITS.html) e.afterHtml = a.afterHtml = html; else { delete e.beforeHtml; delete e.afterHtml; a.afterHtml = undefined; el.textContent = text; } } else el.textContent = text; }
  } else {
    const base = e?.sent ? e : null, original = a ? a.original : nodes, before = base ? base.before : start;
    if (text === before || text === base?.after) { el.replaceChildren(...nodes); observer.takeRecords(); return; }
    const beforeHtml = base ? base.beforeHtml : original.some(n => n.nodeType === 1) ? markup(original) : null, afterHtml = beforeHtml != null ? editedMarkup(el) : null;
    const withMarkup = beforeHtml != null && beforeHtml.length <= LIMITS.html && afterHtml.length <= LIMITS.html;
    const edit = { id: newId('e'), target: 'text', selector: base?.selector || selectorFor(el), tag: el.localName, landmark: base ? base.landmark : landmark(el), heading: base ? base.heading : nearestHeading(el, sourceText), source: base ? base.source : sourceHints(el), before, after: text, ...(withMarkup ? { beforeHtml, afterHtml } : {}), editedAt: time, ...(base ? { supersedes: { reportId: base.sent.reportId, editId: base.id } } : {}) };
    if (!withMarkup) el.textContent = text;
    page = ensurePage(); page.edits.push(edit);
    if (a) applied.delete(id);
    applied.set(edit.id, { el, original, rewrites: [], after: edit.after, afterHtml: edit.afterHtml });
    mark(edit, 'applied');
  }
  changed(page);
}
// An element showing an applied edit reads as its original text, which is what the site's source contains.
const sourceText = el => { const id = [...applied].find(([, a]) => a.el === el)?.[0]; return id && findEdit(id) ? findEdit(id).before : el.textContent; };
function ensurePage() { return draft.pages[key] ||= { reportId: uuid(), url: location.href, title: '', note: '', edits: [], captures: [] }; }
function changed(page) {
  observer.takeRecords();
  if (page?.edits.length) { const title = page.edits.find(e => e.target === 'title'); Object.assign(page, { url: location.href, title: (title ? title.before : document.title).slice(0, LIMITS.title), changedAt: now() }); }
  else if (page) dropPage(key);
  write(); scheduleShot(); renderPanel();
}
// A page with no edits left loses its note, files and screenshots too.
function dropPage(pk) {
  const page = draft.pages[pk]; if (!page) return;
  delete draft.pages[pk];
  store.del([...(page.captures || []).map(c => 'capture:' + c.id), 'files:' + pk]).catch(() => {});
}

// Window capture listeners from widget.js. In Edit mode a plain click edits text and never reaches the page;
// Ctrl+click (⌘-click on Apple devices) uses the page. Middle clicks keep the browser's default.
export function handle(e) {
  if (!e.isTrusted || !ctx || mode !== 'edit' || !applying() || locked()) return;
  const path = e.composedPath(), type = e.type, target = path[0];
  if (path.includes(ctx.host)) { if (type === 'pointermove') { pointer = null; redraw(); } return; }
  if (editing && path.includes(editing.el) && /^(key|beforeinput$|input$|paste$|drop$)/.test(type)) return typing(e);
  if (type.startsWith('key')) { if (pointer && ['Control', 'Meta'].includes(e.key)) { pointer.mod = type === 'keydown'; redraw(); } return; }
  if (/^(beforeinput|input|paste|drop)$/.test(type)) return;
  if (type === 'focusout') { if (e.target === editing?.el) commit(); return; }
  if (type === 'pointermove') { pointer = { x: e.clientX, y: e.clientY, target, mod: apple ? e.metaKey : e.ctrlKey }; redraw(); return; }
  if (type === 'submit') { e.preventDefault(); e.stopImmediatePropagation(); return; }
  if (type === 'auxclick' || type === 'contextmenu' || (!type.startsWith('touch') && e.button > 0)) return;
  const link = target.closest?.('a[href]');
  if (apple ? e.metaKey : e.ctrlKey) {
    if (/down$|start$/.test(type)) commit();
    if (link) { e.stopImmediatePropagation(); if (type === 'click') { e.preventDefault(); follow(link); } }
    return;
  }
  // A keyboard activation outside the text being edited still works.
  if (type === 'click' && !e.detail && !(editing && path.includes(editing.el))) return;
  e.stopImmediatePropagation();
  if (type === 'click') { e.preventDefault(); caret(e); }
  else if (type === 'pointerdown') { const el = pick(target); if (editing && editing.el !== el) commit(); if (el && !editing) begin(el); }
}
function typing(e) {
  e.stopImmediatePropagation();
  const type = e.type;
  if (type === 'keydown' && !e.isComposing) {
    if (e.key === 'Enter') { e.preventDefault(); const el = editing.el; commit(); el.blur?.(); }
    else if (e.key === 'Escape') { e.preventDefault(); const el = editing.el; cancel(); el.blur?.(); }
    else if (!plaintext && (e.ctrlKey || e.metaKey) && /^[biu]$/i.test(e.key)) e.preventDefault();
  }
  else if (type === 'keyup' && e.key === ' ') e.preventDefault();
  else if (type === 'beforeinput' && /^(format|insertParagraph|insertLineBreak)/.test(e.inputType)) e.preventDefault();
  else if (!plaintext && type === 'paste') { e.preventDefault(); document.execCommand('insertText', false, e.clipboardData?.getData('text/plain') || ''); }
  else if (!plaintext && type === 'drop') e.preventDefault();
}
// The caret goes where the pointer landed. Browsers usually do this themselves once the element is editable.
function caret(e) {
  if (!editing) return;
  const el = editing.el, selection = document.getSelection();
  if (document.activeElement !== el) el.focus({ preventScroll: true });
  if (selection.rangeCount && el.contains(selection.anchorNode)) return;
  const position = document.caretPositionFromPoint?.(e.clientX, e.clientY), range = position ? { node: position.offsetNode, offset: position.offset } : (r => r && { node: r.startContainer, offset: r.startOffset })(document.caretRangeFromPoint?.(e.clientX, e.clientY));
  if (range && el.contains(range.node)) selection.setBaseAndExtent(range.node, range.offset, range.node, range.offset);
  else { selection.selectAllChildren(el); selection.collapseToEnd(); }
}
async function follow(link) {
  const href = link.href, target = (link.getAttribute('target') || '').trim();
  if (target && target.toLowerCase() !== '_self') { window.open(href, target, target.toLowerCase() === '_blank' || /noopener|noreferrer/i.test(link.rel) ? 'noopener' : ''); return; }
  // Leaving the page: take its pending screenshot first, because pages are captured only while they are open.
  await flushShot().catch(() => {});
  location.assign(href);
}

// Outlines and the link hint live in the shadow root and follow the page on scroll.
function redraw() {
  if (frame || !bar) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const active = mode === 'edit' && applying() && !locked(), p = active ? pointer : null, link = p?.mod ? p.target?.closest?.('a[href]') : null;
    const hovered = p && !p.mod ? pick(p.target) : null;
    box(outline, hovered && hovered !== editing?.el ? hovered : null); box(focusLine, active ? editing?.el : null);
    hint.hidden = !link;
    if (link) { hint.textContent = `${modClick} to open`; hint.style.left = `${Math.min(innerWidth - 140, p.x + 14)}px`; hint.style.top = `${Math.max(0, p.y - 28)}px`; }
  });
}
function box(line, el) {
  line.hidden = !el?.isConnected; if (line.hidden) return;
  const r = el.getBoundingClientRect();
  Object.assign(line.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
}

function shotState() {
  const page = here();
  if (!page || !unsent(page).some(e => e.target === 'text')) return '';
  if (shooting || shotTimer) return 'busy';
  if (!page.captures?.length && (page.shotFailed || page.shotAt || page.stale)) return 'none';
  if (!page.captures?.length) return applying() ? '' : 'none';
  return page.stale || page.shotFailed || (page.changedAt || '') > (page.shotAt || '') ? 'stale' : '';
}
function renderBar() {
  if (!bar) return;
  bar.hidden = !shown();
  const lock = locked(), total = unsentCount(draft), shot = shotState(), s = draft.sending;
  bar.querySelectorAll('[data-mode]').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); b.disabled = b.dataset.mode === 'edit' && lock; });
  bar.querySelector('[data-changes]').textContent = `Changes · ${total}`;
  const send = bar.querySelector('[data-send]'); send.hidden = lock; send.disabled = !total || Boolean(sending);
  bar.querySelector('[data-retry]').hidden = bar.querySelector('[data-stop]').hidden = !lock || Boolean(sending);
  bar.querySelector('[data-shot]').hidden = lock || !applying() || !['none', 'stale'].includes(shot);
  const text = unsaved ? 'Your edits on this page cannot be saved. They are kept until you reload.'
    : sending || (lock ? `Sending stopped. ${s.reports?.length || 0} of ${s.total || s.pages.length} pages sent.${s.error ? ' ' + s.error.trim().replace(/([^.!?])$/, '$1.') : ''} Editing is locked until you retry or stop sending.` : '')
    || notice || (shot === 'busy' ? 'Updating screenshots' : shot === 'none' ? 'No screenshot' : shot === 'stale' ? 'Screenshots out of date' : '')
    || (mode === 'edit' ? `Click text to edit it. ${modClick} opens links and page controls.` : mode === 'preview' ? 'Preview: the page works normally and shows your edits.' : 'Original: the page without your edits.');
  const status = bar.querySelector('.content-status'); status.textContent = text; status.classList.toggle('problem', unsaved || (lock && !sending));
}

// The changes panel: every change on the left, grouped by page, each with Undo and Go to change; the selected
// change's details on the right. The page's title and description fields open on the right from the list.
let selected = null, focusAfter = null;
async function openPanel(show) {
  const { dialog } = await ui();
  commit();
  if (show) selected = show;
  if (panel) { renderPanel(); return; }
  panel = dialog(ctx, 'Page edits', '<div class="content-master"><nav class="content-index" aria-label="Changes"></nav><section class="content-detail" aria-label="Change details"></section></div>', [
    { label: 'Clear page', run: () => confirmClear('page') },
    { label: 'Clear all', run: () => confirmClear('all') },
    { label: 'Done', primary: true, run(d) { d.close(); } }
  ], 'simple content-panel');
  panel.addEventListener('close', () => { panel = null; });
  renderPanel();
}
const where = e => e.target === 'title' ? 'Page title' : e.target === 'meta-description' ? 'Meta description' : [e.tag, e.landmark && `in ${e.landmark}`, e.heading && `under "${e.heading}"`].filter(Boolean).join(' ');
export const LABELS = { live: 'Live', 'not-found': 'Not found on this page', 'formatting-simplified': 'Formatting simplified', 'page-changed': 'The page changed this text', pending: 'Looking for this text' };
export function statusOf(pk, e) { const label = pk === key ? labels.get(e.id) : null; return label && label !== 'pending' ? label : e.status || 'applied'; }
export const hiddenInShots = (page, e) => e.target === 'text' && !e.sent && (e.dropped || (!e.box && page.shotAt && page.shotAt > e.editedAt));
const pathOf = pk => { try { return new URL(pk).pathname || '/'; } catch { return pk; } };
function tagsFor(pk, page, e) {
  const status = pk === key ? labels.get(e.id) || statusOf(pk, e) : statusOf(pk, e), tags = [];
  if (e.sent) tags.push('<span class="content-tag sent">Sent</span>');
  if (LABELS[status]) tags.push(`<span class="content-tag warn">${LABELS[status]}</span>`);
  if (hiddenInShots(page, e)) tags.push('<span class="content-tag warn">Not visible in the screenshots</span>');
  return tags;
}
function changeItem(pk, page, e) {
  const on = selected?.pk === pk && selected?.id === e.id, tags = tagsFor(pk, page, e);
  return `<li class="content-item${on ? ' selected' : ''}" data-edit="${esc(e.id)}" data-page="${esc(pk)}"><button type="button" class="content-pick" aria-pressed="${on}"><span class="where">${esc(where(e))}</span><span class="content-new">${esc(e.after)}</span>${tags.length ? `<span class="content-tags">${tags.join(' ')}</span>` : ''}</button><button type="button" class="icon-button" data-undo aria-label="Undo change" ${locked() ? 'disabled' : ''}>${iconButtonContent('undo', 'Undo')}</button><button type="button" class="icon-button" data-goto aria-label="Go to change">${iconButtonContent('arrow', 'Go to change')}</button></li>`;
}
const findChange = sel => sel && sel !== 'details' ? editsOf(draft.pages[sel.pk]).find(e => e.id === sel.id) : null;
function renderPanel() {
  const index = panel?.querySelector('.content-index'), detail = panel?.querySelector('.content-detail'); if (!index) return;
  const page = here(), others = Object.entries(draft.pages).filter(([pk]) => pk !== key);
  if (selected !== 'details' && !findChange(selected)) { const first = editsOf(page)[0] || others[0]?.[1].edits[0]; selected = first ? { pk: first === editsOf(page)[0] ? key : others[0][0], id: first.id } : 'details'; }
  index.innerHTML = `<h3>This page</h3><p class="content-path">${esc(pathOf(key))}</p><ol class="content-items"><li class="content-item${selected === 'details' ? ' selected' : ''}"><button type="button" class="content-pick" data-details aria-pressed="${selected === 'details'}"><span class="content-new">Page title and description</span></button></li>${editsOf(page).map(e => changeItem(key, page, e)).join('')}</ol>${others.map(([pk, p]) => `<h4>${esc(p.title || pathOf(pk))}</h4><p class="content-path">${esc(pathOf(pk))}${p.stale ? ' · Screenshots out of date' : ''}</p><ol class="content-items">${p.edits.map(e => changeItem(pk, p, e)).join('')}</ol>`).join('')}`;
  index.querySelector('[data-details]').onclick = () => { selected = 'details'; focusAfter = '[data-details]'; renderPanel(); };
  index.querySelectorAll('li[data-edit]').forEach(li => {
    const pk = li.dataset.page, id = li.dataset.edit, at = `li[data-edit="${CSS.escape(id)}"] `;
    li.querySelector('.content-pick').onclick = () => { selected = { pk, id }; focusAfter = at + '.content-pick'; renderPanel(); };
    li.querySelector('[data-undo]').onclick = () => { const items = [...index.querySelectorAll('li[data-edit]')], next = items[items.indexOf(li) + 1] || items[items.indexOf(li) - 1]; if (selected?.id === id) selected = next ? { pk: next.dataset.page, id: next.dataset.edit } : null; focusAfter = next ? `li[data-edit="${CSS.escape(next.dataset.edit)}"] [data-undo]` : '[data-details]'; revert(pk, id); };
    li.querySelector('[data-goto]').onclick = () => goTo(pk, id);
  });
  renderDetail(detail);
  if (focusAfter) { index.querySelector(focusAfter)?.focus(); focusAfter = null; }
  panel.querySelectorAll('footer button').forEach(b => { if (/^Clear/.test(b.textContent)) b.disabled = locked() || (b.textContent === 'Clear page' ? !editsOf(page).length : !storedCount(draft)); });
}
// The right side. The title and description fields are drawn once while they show, so typing in them survives
// the panel redrawing for screenshots and labels.
function renderDetail(detail) {
  if (selected === 'details') {
    const editable = mode === 'edit' && applying() && !locked(), state = String(editable);
    if (detail.dataset.showing === 'details' && detail.dataset.editable === state) return;
    const meta = metaTag();
    detail.dataset.showing = 'details'; detail.dataset.editable = state;
    detail.innerHTML = `<h3>Page title and description</h3><p class="content-path">${esc(pathOf(key))}</p><div class="content-fields"><label>Page title<input data-detail="title" maxlength="${LIMITS.title}" ${editable ? '' : 'disabled'}></label>${meta ? `<label>Meta description<textarea data-detail="meta-description" maxlength="${LIMITS.text}" ${editable ? '' : 'disabled'}></textarea></label>` : '<p class="muted">This page has no meta description.</p>'}</div>${editable ? '' : '<p class="muted">Switch to Edit to change these.</p>'}`;
    detail.querySelector('[data-detail="title"]').value = document.title;
    if (meta) detail.querySelector('[data-detail="meta-description"]').value = meta.content;
    // Blur and Enter commit too, so a value set without a change event is not lost.
    detail.querySelectorAll('[data-detail]').forEach(field => { field.onchange = field.onblur = () => changeDetail(field.dataset.detail, field.value); field.onkeydown = e => { if (e.key === 'Enter' && field.localName === 'input') changeDetail(field.dataset.detail, field.value); }; });
    return;
  }
  const e = findChange(selected), page = draft.pages[selected.pk];
  detail.dataset.showing = selected.id;
  const tags = [e.sent ? `<a class="content-tag sent" href="${esc(reportUrl(e.sent.reportId))}" target="_blank" rel="noopener">Sent · ${esc(e.sent.reportId)}</a>` : '<span class="content-tag">Not sent</span>', ...tagsFor(selected.pk, page, e).filter(t => !t.includes('>Sent<'))];
  const hints = Object.entries(e.source || {});
  detail.innerHTML = `<h3>${esc(where(e))}</h3><p class="content-path">${esc(page.title || pathOf(selected.pk))} · ${esc(pathOf(selected.pk))}</p><p class="content-tags">${tags.join(' ')}</p><h4>Original</h4><p class="content-text"><del>${esc(e.before)}</del></p><h4>New</h4><p class="content-text"><ins>${esc(e.after)}</ins></p>${e.supersedes ? `<p class="muted">Replaces wording sent in ${esc(e.supersedes.reportId)}.</p>` : ''}${e.editedAt ? `<p class="muted">Edited ${esc(new Date(e.editedAt).toLocaleString())}</p>` : ''}${e.selector ? `<details><summary>Element</summary><p class="content-path">${esc(e.selector)}</p>${hints.map(([name, value]) => `<p class="content-path">${esc(name)}="${esc(value)}"</p>`).join('')}</details>` : ''}`;
}
// Go to change: this page scrolls to the change and outlines it; another page opens and does the same on arrival.
async function goTo(pk, id) {
  const e = editsOf(draft.pages[pk]).find(x => x.id === id); if (!e) return;
  if (pk === key) {
    if (e.target !== 'text') { selected = 'details'; renderPanel(); panel?.querySelector('[data-detail]')?.focus(); return; }
    panel?.close(); reveal(e); return;
  }
  panel?.close();
  try { sessionStorage.setItem(gotoKey(), JSON.stringify({ page: pk, id })); } catch {}
  commit(); await flushShot().catch(() => {});
  location.assign(draft.pages[pk].url);
}
const gotoKey = () => `${ctx.key}:goto`;
// Go to change: scroll the change to the middle of the window and, once the scroll has finished, draw a thick border
// around it and zoom it in and out twice. Both end where they started, at normal size with no border. The zoom is a
// Web Animation, so the page's own markup and styles never change; with reduced motion only the border shows.
let spotRun = 0, spotAnimations = [];
function reveal(e) {
  const el = applied.get(e.id)?.el || findElement(document, e) || findElement(document, e, e.after);
  if (!el?.isConnected) return false;
  const run = ++spotRun;
  spotAnimations.forEach(a => a.cancel()); spotAnimations = []; spot.hidden = true;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  scrolled().then(() => { if (run === spotRun && el.isConnected) spotlight(el, run); });
  return true;
}
// Resolves once scrolling stops: on scrollend where the browser has it, or when the scroll position has held still for
// six frames, and after two seconds at most.
function scrolled() {
  return new Promise(resolve => {
    let last = '', still = 0, done = false;
    const finish = () => { if (done) return; done = true; removeEventListener('scrollend', finish, true); clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, 2000);
    addEventListener('scrollend', finish, true);
    const check = () => { if (done) return; const at = `${scrollX},${scrollY}`; still = at === last ? still + 1 : 0; last = at; if (still >= 6) finish(); else requestAnimationFrame(check); };
    requestAnimationFrame(check);
  });
}
function spotlight(el, run) {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // The border follows the element's box every frame, so it grows and shrinks with the zoom.
  const follow = () => {
    if (run !== spotRun || spot.hidden || !el.isConnected) return;
    const r = el.getBoundingClientRect();
    Object.assign(spot.style, { left: `${r.left - 8}px`, top: `${r.top - 8}px`, width: `${r.width + 16}px`, height: `${r.height + 16}px` });
    requestAnimationFrame(follow);
  };
  spot.hidden = false; follow();
  const ring = spot.animate([{ opacity: 0 }, { opacity: 1, offset: .1 }, { opacity: 1, offset: .85 }, { opacity: 0 }], { duration: reduce ? 1400 : 1900, easing: 'ease-out' });
  const pulse = [1, 1.06, 1, 1.06, 1].map((scale, i) => ({ transform: `scale(${scale})`, transformOrigin: '50% 50%', offset: [0, .25, .5, .75, 1][i] }));
  spotAnimations = [ring, ...(reduce ? [] : [el.animate(pulse, { duration: 1500, delay: 180, easing: 'ease-in-out' })])];
  ring.finished.then(() => { if (run === spotRun) { spot.hidden = true; spotAnimations = []; } }, () => {});
}
// A go-to from another page: once this page's edits are applied, scroll to the change. Late-rendered text gets until
// the page settles.
function arrive(final) {
  let goto = null; try { goto = JSON.parse(sessionStorage.getItem(gotoKey()) || 'null'); } catch {}
  if (!goto) return;
  const e = goto.page === key && findEdit(goto.id);
  if (e && e.target !== 'text') { try { sessionStorage.removeItem(gotoKey()); } catch {} openPanel('details').catch(() => {}); return; }
  if ((e && reveal(e)) || final || goto.page !== key) try { sessionStorage.removeItem(gotoKey()); } catch {}
}
// Revert removes one edit and restores the element. On another page, that page's screenshots are out of date until it is visited.
function revert(pk, id) {
  if (locked()) return;
  commit();
  const page = draft.pages[pk], e = editsOf(page).find(x => x.id === id); if (!e) return;
  page.edits.splice(page.edits.indexOf(e), 1);
  if (pk === key) { restore(id); if (applying()) applyAll(); labels.delete(id); changed(page); return; }
  if (!page.edits.length) dropPage(pk); else { page.stale = true; prune(page); }
  write(); renderPanel();
}
function changeDetail(target, value) {
  if (locked() || mode !== 'edit') return;
  const text = normalize(value).slice(0, target === 'title' ? LIMITS.title : LIMITS.text), meta = target === 'meta-description' ? metaTag() : null, put = v => { if (meta) meta.content = v; else document.title = v; };
  const edits = editsOf(here()), open = edits.find(e => e.target === target && !e.sent), sent = edits.find(e => e.target === target && e.sent);
  if (!text || text === detailText(target)) return;
  if (open) {
    if (text === open.before) { restore(open.id); here().edits.splice(edits.indexOf(open), 1); applyAll(); }
    else { open.after = text; open.editedAt = now(); put(text); if (applied.has(open.id)) applied.get(open.id).after = text; }
  } else {
    const original = applied.get(sent?.id)?.original ?? (meta ? meta.content : document.title), before = sent ? sent.before : normalize(original);
    if (text === before) return;
    const edit = { id: newId('e'), target, before, after: text, editedAt: now(), ...(sent ? { supersedes: { reportId: sent.sent.reportId, editId: sent.id } } : {}) };
    ensurePage().edits.push(edit);
    if (sent) applied.delete(sent.id);
    applied.set(edit.id, { meta, original, after: text }); put(text); mark(edit, 'applied');
  }
  const page = here(); observer.takeRecords();
  if (page?.edits.length) { const title = page.edits.find(e => e.target === 'title'); Object.assign(page, { url: location.href, title: (title ? title.before : document.title).slice(0, LIMITS.title) }); } else if (page) dropPage(key);
  write(); renderPanel();
}
async function confirmClear(scope) {
  const { dialog } = await ui(), n = scope === 'page' ? editsOf(here()).length : storedCount(draft), edits = `${n} ${n === 1 ? 'edit' : 'edits'}`;
  dialog(ctx, scope === 'page' ? 'Clear this page?' : 'Clear all edits?', `<p>${scope === 'page' ? `This removes ${edits} on this page, with its screenshots, note, and files, and restores the page text.` : `This removes ${edits} on every page, with their screenshots, notes, and files, and restores this page.`}</p><p class="muted">Reports already sent are not affected.</p>`, [
    { label: 'Keep edits', run(d) { d.close(); } },
    { label: scope === 'page' ? 'Clear page' : 'Clear all', primary: true, run: async d => { d.close(); await clearEdits(scope); } }
  ]);
}
async function clearEdits(scope) {
  cancel();
  if (scope === 'page') { for (const e of editsOf(here())) restore(e.id); dropPage(key); }
  else { restoreAll(); draft.pages = {}; draft.sending = null; }
  labels.clear(); write(); refresh();
  if (scope === 'all') await store.clear().catch(() => {});
}
export async function confirmSignOut() {
  const { dialog } = await ui(), n = storedCount(draft);
  dialog(ctx, `Clear ${n} ${n === 1 ? 'edit' : 'edits'} and sign out?`, '<p>Signing out removes every stored page edit, with its screenshots, notes, and files. Reports already sent are not affected.</p>', [
    { label: 'Cancel', run(d) { d.close(); } },
    { label: 'Clear and sign out', primary: true, run(d) { d.close(); ctx.signOut(true); } }
  ]);
}
// Sign-out: nothing stays behind, not even the mode.
export async function clear() {
  cancel(); restoreAll(); labels.clear(); panel?.close();
  draft = emptyDraft(); mode = 'off';
  try { localStorage.removeItem(storeKey); } catch {}
  refresh();
  await store.clear().catch(() => {});
}

// Screenshots: 1.5 seconds after the last change, before leaving Edit, and before the review. One running capture absorbs later requests.
function needsShot() {
  const page = here();
  if (!page || !applying() || !unsent(page).some(e => e.target === 'text' && applied.has(e.id))) return false;
  return Boolean(page.stale || page.shotFailed || !page.shotAt || (page.changedAt || '') > page.shotAt);
}
function scheduleShot(delay = 1500) { clearTimeout(shotTimer); shotTimer = setTimeout(() => { shotTimer = null; shoot(); }, delay); renderBar(); }
export async function flushShot() { if (shotTimer) { clearTimeout(shotTimer); shotTimer = null; } if (shooting) await shooting; if (needsShot()) await shoot(); }
function shoot() {
  if (shooting) { again = true; return shooting; }
  if (!applying() || editing) { renderBar(); return Promise.resolve(); }
  shooting = capture().finally(() => { shooting = null; renderBar(); renderPanel(); if (again) { again = false; if (needsShot()) scheduleShot(0); } });
  renderBar();
  return shooting;
}
async function capture() {
  const pk = key, page = here(); if (!page) return;
  const capturedAt = now(), changedAt = page.changedAt, entries = [...applied].filter(([, a]) => a.el?.isConnected).map(([id, a]) => ({ id, el: a.el, original: a.original }));
  const ids = new Set(unsent(page).filter(e => e.target === 'text' && applied.has(e.id)).map(e => e.id));
  if (!ids.size) return;
  let measured, images;
  try {
    const editor = await ui();
    if (editing || pageKey(location.href) !== pk) return;
    measured = measure(entries, ids); observer.takeRecords();
    images = await renderPair(editor, node => node === ctx.host || node.hasAttribute?.('data-bugreporter'), entries, measured);
    if (!images.after || !images.before) throw new Error('The before image could not be drawn.');
  } catch (error) { if (draft.pages[pk]) { page.shotFailed = true; page.shotError = String(error.message || error).slice(0, 200); write(); } return; }
  if (draft.pages[pk] !== page || pageKey(location.href) !== pk) return;
  const id = newId('c'), scaleAfter = images.after.width / measured.width, scaleBefore = images.before.width / measured.width;
  for (const e of unsent(page)) {
    const after = measured.after.get(e.id), before = measured.before.get(e.id);
    if (!after?.visible || !before) continue;
    const boxAfter = boxFor(after, scaleAfter, images.after), boxBefore = boxFor(before, scaleBefore, images.before);
    if (boxAfter && boxBefore) { e.capture = id; e.box = { after: boxAfter, before: boxBefore }; delete e.dropped; }
  }
  try { await store.set('capture:' + id, { id, pageKey: pk, capturedAt, after: toBytes(images.after.url), before: toBytes(images.before.url), width: images.after.width, beforeWidth: images.before.width, afterHeight: images.after.height, beforeHeight: images.before.height }); }
  catch { page.shotFailed = true; write(); return; }
  page.captures = [...(page.captures || []), { id, capturedAt }];
  prune(page);
  Object.assign(page, { shotAt: capturedAt, stale: false, shotFailed: false }); delete page.shotError;
  if (page.changedAt !== changedAt) again = true;
  write();
}
// A page keeps at most four captures that edits still point to. The oldest goes first, and its edits are no longer in the screenshots.
function prune(page) {
  const used = () => new Set(unsent(page).map(e => e.capture).filter(Boolean));
  let kept = (page.captures || []).filter(c => used().has(c.id));
  while (kept.length > LIMITS.captures) { const oldest = kept.shift(); for (const e of unsent(page)) if (e.capture === oldest.id) { e.capture = null; e.box = null; e.dropped = true; } }
  const removed = (page.captures || []).filter(c => !kept.includes(c));
  page.captures = kept;
  if (removed.length) store.del(removed.map(c => 'capture:' + c.id)).catch(() => {});
}

// Review and sending live in content-send.js; this is what they may read and change.
export const app = {
  get ctx() { return ctx; }, get draft() { return draft; }, get key() { return key; }, get store() { return store; }, get mode() { return mode; },
  write, statusOf, hiddenInShots, flushShot, ui, applied, newId, uuid, reportUrl, esc, LABELS, where,
  setSending(text) { sending = text; renderBar(); },
  dropPage, refresh, renderPanel
};
async function review() {
  commit();
  try { await openReview(app); } catch (error) { say(error.message); }
}
async function retry() {
  try {
    if (!ctx.valid()) await ctx.connect();
    const reports = await sendPages(app);
    if (reports) await sentDialog(app, reports);
  } catch (error) { draft.sending && (draft.sending.error = error.message); write(); }
  refresh();
}
