import { createStore, get, set, keys, delMany } from 'idb-keyval';

// Page screenshots for page edits: measuring boxes, the before and after render, drawing boxes, and storage.
export const IMAGE_BYTES = 3 * 1024 * 1024, BOX_COLOR = '#dd6025';
// Rendered images keep headroom under the 3 MiB report limit, because drawing boxes adds a little.
const RENDER_BYTES = IMAGE_BYTES - 128 * 1024;
const inFixed = el => { for (let node = el; node && node.nodeType === 1; node = node.parentElement) if (getComputedStyle(node).position === 'fixed') return true; return false; };
// Page coordinates. A full-page render keeps fixed elements at their viewport offset from the top of the page.
function pageRect(el) {
  const r = el.getBoundingClientRect(), fixed = inFixed(el);
  return { x: r.left + (fixed ? 0 : scrollX), y: r.top + (fixed ? 0 : scrollY), w: r.width, h: r.height, visible: r.width > 0 && r.height > 0 && el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false };
}
const SIZES = ['width', 'height', 'inline-size', 'block-size'];
const sizeOf = el => { const s = getComputedStyle(el); return SIZES.map(name => s.getPropertyValue(name)); };
const pageHeight = () => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);

// One synchronous step with no paint in between: measure with the edits applied, put each element's original
// nodes back, measure again, then restore the edited nodes. `entries` are every applied text edit as
// { id, el, original }; `ids` are the edits that get boxes. Sizes of the edited elements, their ancestors and
// the ancestors' children are kept where they differ, so the before image can lay out like the original page.
export function measure(entries, ids) {
  const boxed = entries.filter(e => ids.has(e.id)), rects = () => new Map(boxed.map(e => [e.id, pageRect(e.el)]));
  const sized = new Set();
  for (const { el } of entries) for (let node = el; node && node !== document.documentElement; node = node.parentElement) { sized.add(node); for (const child of node.parentElement?.children || []) sized.add(child); }
  const after = rects(), afterSizes = new Map([...sized].map(el => [el, sizeOf(el)])), afterHeight = pageHeight(), width = document.documentElement.clientWidth || innerWidth;
  const current = entries.map(e => [...e.el.childNodes]);
  entries.forEach(e => e.el.replaceChildren(...e.original));
  const before = rects(), beforeHeight = pageHeight(), sizes = new Map();
  for (const el of sized) { const b = sizeOf(el), a = afterSizes.get(el); if (b.some((value, i) => value !== a[i])) sizes.set(el, b); }
  entries.forEach((e, i) => e.el.replaceChildren(...current[i]));
  return { after, before, sizes, afterHeight, beforeHeight, width };
}

// Renders the after image from the live page, then rewrites the same clone to the original text and sizes for the before image.
export async function renderPair(ui, exclude, entries, measured) {
  const edited = new Map(entries.map(e => [e.el, e])), marked = [];
  const [after, before] = await ui.renderPage(exclude, 30000, {
    maxBytes: RENDER_BYTES,
    onClone(clone, original) { if (edited.has(original) || measured.sizes.has(original)) marked.push([clone, original]); },
    variant(svg) {
      for (const [clone, original] of marked) {
        measured.sizes.get(original)?.forEach((value, i) => clone.style.setProperty(SIZES[i], value));
        const entry = edited.get(original); if (entry) clone.replaceChildren(...entry.original.map(node => node.cloneNode(true)));
      }
      const h = measured.beforeHeight;
      svg.setAttribute('height', h); svg.setAttribute('viewBox', `0 0 ${svg.getAttribute('width')} ${h}`);
      svg.querySelector('foreignObject')?.firstElementChild?.style.setProperty('height', `${h}px`, 'important');
      return h;
    }
  });
  return { after, before };
}

// Widened by 4 CSS pixels, scaled to the image, rounded outward and kept inside it.
export function boxFor(rect, scale, image) {
  const x = Math.max(0, Math.floor((rect.x - 4) * scale)), y = Math.max(0, Math.floor((rect.y - 4) * scale));
  const right = Math.min(image.width, Math.ceil((rect.x + rect.w + 4) * scale)), bottom = Math.min(image.height, Math.ceil((rect.y + rect.h + 4) * scale));
  return right > x && bottom > y ? { x, y, w: right - x, h: bottom - y } : null;
}

// PNG bytes. IndexedDB keeps them as a Uint8Array, because WebKit refuses Blobs there in private sessions.
export function toBytes(url) {
  const binary = atob(url.slice(url.indexOf(',') + 1)), data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data;
}
async function bitmap(bytes) {
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes], { type: 'image/png' });
  if (window.createImageBitmap) return createImageBitmap(blob);
  const url = URL.createObjectURL(blob), image = new Image();
  try { image.src = url; await image.decode(); return image; } finally { URL.revokeObjectURL(url); }
}
// Each box is a 3-pixel outline with its number in a badge at the top-left corner, above the box when there is room.
// Returns a PNG data URL within 3 MiB; `scale` is below 1 when the image had to shrink, and boxes shrink with it.
export async function drawBoxes(ui, bytes, boxes) {
  const image = await bitmap(bytes), canvas = document.createElement('canvas'), w = image.width, h = image.height;
  canvas.width = w; canvas.height = h;
  const c = canvas.getContext('2d'); c.drawImage(image, 0, 0); image.close?.();
  for (const { rect, number } of boxes) {
    c.strokeStyle = BOX_COLOR; c.lineWidth = 3; c.strokeRect(rect.x + 1.5, rect.y + 1.5, Math.max(0, rect.w - 3), Math.max(0, rect.h - 3));
    c.font = 'bold 13px system-ui,sans-serif';
    const label = String(number), bw = Math.min(w, Math.ceil(c.measureText(label).width) + 12), bh = Math.min(h, 20);
    const x = Math.max(0, Math.min(rect.x, w - bw)), y = Math.max(0, Math.min(rect.y >= bh ? rect.y - bh : rect.y, h - bh));
    c.fillStyle = BOX_COLOR; c.fillRect(x, y, bw, bh); c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(label, x + bw / 2, y + bh / 2 + 1);
  }
  let url = canvas.toDataURL('image/png'), scale = 1;
  if ((url.length - 22) * 3 / 4 > IMAGE_BYTES) { const small = ui.toPng(canvas, 0, 0, w, h, IMAGE_BYTES); url = small.url; scale = small.width / w; }
  canvas.width = canvas.height = 0;
  return { url, scale };
}
export const scaleBox = (box, scale) => scale === 1 ? box : { x: Math.floor(box.x * scale), y: Math.floor(box.y * scale), w: Math.max(1, Math.floor(box.w * scale)), h: Math.max(1, Math.floor(box.h * scale)) };

// Captures and files are too large for localStorage, so they go to IndexedDB under this site's prefix.
// Without IndexedDB they are kept in memory for this page load only.
export function storage(prefix) {
  const memory = new Map();
  let store, broken = typeof indexedDB === 'undefined';
  const run = async (action, fallback) => {
    if (!broken) try { return await action(store ||= createStore('bugreporter', 'content')); } catch { broken = true; }
    return fallback();
  };
  const all = () => run(async s => (await keys(s)).filter(k => typeof k === 'string' && k.startsWith(prefix)).map(k => k.slice(prefix.length)), () => [...memory.keys()]);
  return {
    get: name => run(s => get(prefix + name, s), () => memory.get(name)),
    set: (name, value) => run(s => set(prefix + name, value, s), () => { memory.set(name, value); }),
    del: names => run(s => delMany(names.map(name => prefix + name), s), () => names.forEach(name => memory.delete(name))),
    keys: all,
    clear: async () => { const names = await all(); await run(s => delMany(names.map(name => prefix + name), s), () => memory.clear()); memory.clear(); },
    get memory() { return broken; }
  };
}
