import { finder, className as wordClass, attr as wordAttr } from '@medv/finder';
import { ATTACHMENT_LIMIT } from '../../shared/attachments.js';

// Pure rules for page edits: the draft, its limits, matching, site-update clearing, numbering and the report body.
// Nothing here touches the page unless it is handed a document or element.
export const LIMITS = { pages: 20, edits: 500, text: 10000, html: 40000, title: 300, selector: 2000, heading: 300, source: 1000, sources: 10, alsoShows: 50, id: 100, editsBytes: 2 * 1024 * 1024, captures: 4, image: 3 * 1024 * 1024, side: 32767, draft: 1024 * 1024, note: 10000, files: 20, fileBytes: ATTACHMENT_LIMIT };
export const TARGETS = ['text', 'title', 'meta-description'], STATUSES = ['applied', 'not-found', 'formatting-simplified', 'page-changed'];
const bytes = value => new TextEncoder().encode(value).length;
const clip = (value, max) => String(value ?? '').slice(0, max);

// textContent with whitespace runs collapsed. innerText would apply CSS text-transform and not match the source.
export const normalize = text => String(text ?? '').replace(/\s+/g, ' ').trim();
// Origin and path, without the query, hash or a trailing slash.
export function pageKey(url) { const u = new URL(url); return u.origin + u.pathname.replace(/\/+$/, ''); }
export const emptyDraft = () => ({ v: 1, mode: 'off', sending: null, pages: {} });
export function parseDraft(json) {
  try { const d = JSON.parse(json); if (d && d.v === 1 && d.pages && typeof d.pages === 'object') return { ...emptyDraft(), ...d }; } catch {}
  return emptyDraft();
}
// Throws when the draft would pass the 1 MiB cap, so the caller can keep it in memory and say so.
export function serializeDraft(draft) {
  const json = JSON.stringify(draft);
  if (bytes(json) > LIMITS.draft) throw new Error('The edits are larger than 1 MiB.');
  return json;
}
export const unsent = page => (page?.edits || []).filter(e => !e.sent);
export const unsentPages = draft => Object.keys(draft.pages).filter(key => unsent(draft.pages[key]).length);
export const unsentCount = draft => Object.values(draft.pages).reduce((n, page) => n + unsent(page).length, 0);
export const storedCount = draft => Object.values(draft.pages).reduce((n, page) => n + (page.edits || []).length, 0);
// Returns why a new edit cannot start on this page, or null.
export function editBlocked(draft, key) {
  const pending = unsent(draft.pages[key]).length;
  if (!pending && unsentPages(draft).length >= LIMITS.pages) return `You have unsent edits on ${LIMITS.pages} pages. Send them before editing another page.`;
  if (pending >= LIMITS.edits) return `This page has ${LIMITS.edits} unsent edits. Send them before making more.`;
  return null;
}
// After a site update, a sent edit is cleared once its original text is gone: the page shows its new wording,
// or the text changed some other way. Unsent edits, the same version, and sites without a version clear nothing.
export const clearsOnUpdate = (edit, version, found) => Boolean(edit.sent && version && edit.sent.version && edit.sent.version !== version && !found);

// The edit's element: the selector when its text still matches, otherwise the only element of that tag with the original text.
export function findElement(doc, edit, text = edit.before) {
  let el = null;
  try { el = doc.querySelector(edit.selector); } catch {}
  if (el && normalize(el.textContent) === text) return el;
  const same = [...doc.getElementsByTagName(edit.tag)].filter(e => normalize(e.textContent) === text);
  return same.length === 1 ? same[0] : null;
}
export const showsText = (doc, edit, text) => Boolean(findElement(doc, edit, text));

// Attributes such as data-astro-source-file and data-astro-source-loc on the element or its nearest ancestor that has any.
export const SOURCE = /^data-[a-z0-9-]*source[a-z0-9-]*$/i;
export function sourceHints(el) {
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    const hints = Object.fromEntries([...node.attributes].filter(a => SOURCE.test(a.name) && a.name.length <= 100).slice(0, LIMITS.sources).map(a => [a.name, clip(a.value, LIMITS.source)]));
    if (Object.keys(hints).length) return hints;
  }
  return {};
}
export const landmark = el => el.closest('header,nav,main,footer,aside')?.localName || '';
// The nearest preceding heading's text. `textOf` lets the caller give a heading's source text while an edit is applied to it.
export function nearestHeading(el, textOf = heading => heading.textContent) {
  const doc = el.ownerDocument, walker = doc.createTreeWalker(doc.body || doc.documentElement, 1, { acceptNode: n => /^H[1-6]$/.test(n.tagName) ? 1 : 3 });
  walker.currentNode = el;
  const heading = walker.previousNode();
  return heading ? clip(normalize(textOf(heading)), LIMITS.heading) : '';
}
// Class names that change with state make a selector break on reload.
const STATE = /^(is-|has-)|(^|-)(active|open|opened|show|shown|selected|current|hidden|visible|expanded|collapsed|in|reveal|animate|animated|motion)$/;
export function selectorFor(el) {
  let selector = '';
  try { selector = finder(el, { root: el.ownerDocument.body, timeoutMs: 300, className: name => wordClass(name) && !STATE.test(name), attr: (name, value) => !name.startsWith('data-bugreporter') && !SOURCE.test(name) && wordAttr(name, value) }); } catch {}
  return selector && selector.length <= LIMITS.selector ? selector : el.localName;
}

// Numbers start at 1 on each page: title and description first, then boxed edits top to bottom (newest capture first),
// then edits without a box. `captures` lists capture IDs newest first.
export function numberEdits(edits, captures) {
  const rank = e => e.target === 'title' ? 0 : e.target === 'meta-description' ? 1 : e.box && captures.includes(e.capture) ? 2 : 3;
  return [...edits].sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? captures.indexOf(a.capture) - captures.indexOf(b.capture) || a.box.after.y - b.box.after.y || a.box.after.x - b.box.after.x : 0)).map((edit, i) => ({ edit, number: i + 1 }));
}

// One request body per page, from that page's unsent edits. `statuses` maps edit IDs to their status; Live edits are left out.
// `images` maps capture IDs to { capturedAt, after, before } with boxes already drawn.
export function buildReport(page, { changeSetId, siteId, environment, statuses, images = {}, alsoShows = [], attachments = [] }) {
  const edits = unsent(page).filter(e => statuses[e.id] !== 'live'), captures = (page.captures || []).map(c => c.id).filter(id => images[id]).reverse();
  const used = new Set(edits.filter(e => e.target === 'text' && e.box && captures.includes(e.capture)).map(e => e.capture));
  const ordered = captures.filter(id => used.has(id));
  return {
    kind: 'content', clientReportId: page.reportId, changeSetId, siteId,
    capturedAt: ordered.length ? images[ordered[0]].capturedAt : new Date().toISOString(),
    description: clip(page.note, LIMITS.note), pageTitle: clip(page.title, LIMITS.title), alsoShows: [...new Set(alsoShows)].slice(0, LIMITS.alsoShows), environment,
    captures: ordered.map(id => ({ id, capturedAt: images[id].capturedAt, after: images[id].after, before: images[id].before })),
    edits: numberEdits(edits, ordered).map(({ edit: e, number }) => ({
      id: e.id, number, target: e.target, before: e.before, after: e.after,
      ...(e.target === 'text' && e.beforeHtml != null && e.afterHtml != null ? { beforeHtml: e.beforeHtml, afterHtml: e.afterHtml } : {}),
      ...(e.target === 'text' ? { element: { selector: e.selector, tag: e.tag, ...(e.landmark ? { landmark: e.landmark } : {}), ...(e.heading ? { heading: e.heading } : {}), ...(e.source && Object.keys(e.source).length ? { source: e.source } : {}) } } : {}),
      ...(e.target === 'text' && e.box && used.has(e.capture) ? { box: { capture: e.capture, after: images[e.capture].boxes?.[e.id]?.after || e.box.after, before: images[e.capture].boxes?.[e.id]?.before || e.box.before } } : {}),
      status: STATUSES.includes(statuses[e.id]) ? statuses[e.id] : 'applied',
      ...(e.supersedes ? { supersedes: { reportId: e.supersedes.reportId, editId: e.supersedes.editId } } : {}),
      editedAt: e.editedAt
    })),
    attachments
  };
}

// PNG data URL facts without decoding the image: byte size and IHDR dimensions.
export function pngInfo(url) {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(url || ''); if (!match) return null;
  const head = atob(match[1].slice(0, 44)), byte = i => head.charCodeAt(i), word = i => ((byte(i) << 24) | (byte(i + 1) << 16) | (byte(i + 2) << 8) | byte(i + 3)) >>> 0;
  if (head.slice(1, 4) !== 'PNG' || head.slice(12, 16) !== 'IHDR') return null;
  return { bytes: Math.floor(match[1].length * 3 / 4) - (match[1].endsWith('==') ? 2 : match[1].endsWith('=') ? 1 : 0), width: word(16), height: word(20) };
}
// The plan's limits, checked before sending so a problem reads as a sentence instead of a rejected request.
export function reportProblems(body) {
  const problems = [], text = (v, max) => typeof v === 'string' && v.length <= max, add = message => problems.push(message);
  if (body.kind !== 'content') add('kind');
  if (!text(body.changeSetId, LIMITS.id) || !body.changeSetId) add('changeSetId');
  if (!text(body.clientReportId, LIMITS.id) || !body.clientReportId) add('clientReportId');
  if (!text(body.pageTitle, LIMITS.title)) add('pageTitle');
  if (!text(body.description, LIMITS.note)) add('note');
  if (!Array.isArray(body.alsoShows) || body.alsoShows.length > LIMITS.alsoShows || !body.alsoShows.every(id => text(id, LIMITS.id) && id)) add('alsoShows');
  if (!Array.isArray(body.edits) || !body.edits.length || body.edits.length > LIMITS.edits) add('edits');
  else if (bytes(JSON.stringify(body.edits)) > LIMITS.editsBytes) add('edits size');
  if (!Array.isArray(body.captures) || body.captures.length > LIMITS.captures) add('captures');
  const images = new Map(), referenced = new Set();
  for (const c of body.captures || []) {
    const after = pngInfo(c.after), before = pngInfo(c.before);
    if (!after || !before || [after, before].some(i => i.bytes > LIMITS.image || i.width > LIMITS.side || i.height > LIMITS.side)) add(`image ${c.id}`);
    images.set(c.id, { after, before });
  }
  const inside = (r, image) => image && r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= image.width && r.y + r.h <= image.height;
  const numbers = new Set();
  for (const e of body.edits || []) {
    if (!TARGETS.includes(e.target) || !STATUSES.includes(e.status) || !text(e.before, LIMITS.text) || !text(e.after, LIMITS.text) || e.before === e.after || numbers.has(e.number)) add(`edit ${e.id}`);
    numbers.add(e.number);
    if ((e.beforeHtml == null) !== (e.afterHtml == null) || (e.beforeHtml != null && (!text(e.beforeHtml, LIMITS.html) || !text(e.afterHtml, LIMITS.html)))) add(`markup ${e.id}`);
    if (e.target !== 'text') { if (e.element || e.box || e.beforeHtml != null) add(`page detail ${e.id}`); continue; }
    const el = e.element || {};
    if (!text(el.selector, LIMITS.selector) || !el.selector || !el.tag || !text(el.heading || '', LIMITS.heading) || Object.entries(el.source || {}).some(([k, v]) => !SOURCE.test(k) || !text(v, LIMITS.source))) add(`element ${e.id}`);
    if (e.box) { const image = images.get(e.box.capture); if (!image || !inside(e.box.after, image.after) || !inside(e.box.before, image.before)) add(`box ${e.id}`); else referenced.add(e.box.capture); }
  }
  for (const id of images.keys()) if (!referenced.has(id)) add(`unreferenced capture ${id}`);
  const files = body.attachments || [];
  if (files.length > LIMITS.files || files.reduce((n, f) => n + Math.floor((f.data || '').length * 3 / 4), 0) >= LIMITS.fileBytes) add('attachments');
  return problems;
}
