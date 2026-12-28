import { domToForeignObjectSvg } from 'modern-screenshot';

export const MAX_BYTES = 20 * 1024 * 1024, MAX_SIDE = 32767;
const pngBytes = url => Math.ceil((url.length - url.indexOf(',') - 1) * 3 / 4);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const transparent = color => !color || color === 'transparent' || /^rgba\(.*,\s*0\)$/.test(color);

// Facts the user agent hides or misreports, such as an iPad that reports itself as a Mac.
export function device() {
  const v = window.visualViewport;
  return { screen: { width: screen.width, height: screen.height }, devicePixelRatio: window.devicePixelRatio || 1, maxTouchPoints: navigator.maxTouchPoints || 0, orientation: screen.orientation?.type || null, visualViewport: v ? { width: v.width, height: v.height, scale: v.scale, offsetLeft: v.offsetLeft, offsetTop: v.offsetTop } : null };
}

// Draws a source rectangle to a PNG, shrinking only when a browser canvas limit, 32,767 px, or the byte budget (20 MiB) requires it.
export function toPng(source, sx, sy, sw, sh, maxBytes = MAX_BYTES) {
  let scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  for (let attempt = 0; attempt < 10; attempt++) {
    const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(sw * scale)); canvas.height = Math.max(1, Math.round(sh * scale));
    let url = '';
    try { const c = canvas.getContext('2d'); if (c) { c.drawImage(source, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height); url = canvas.toDataURL('image/png'); } }
    catch (error) { if (error.name === 'SecurityError') throw error; }
    const result = { url, width: canvas.width, height: canvas.height }; canvas.width = canvas.height = 0;
    if (!url.startsWith('data:image/png')) { scale *= .7; continue; }
    const bytes = pngBytes(url); if (bytes <= maxBytes) return result;
    scale *= Math.min(.9, Math.sqrt(maxBytes / bytes) * .95);
  }
  throw new Error('The image is too large to use. Choose a smaller screenshot.');
}

export async function imageFile(file) {
  if (!file.type.startsWith('image/') && !(file.type === '' && /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif)$/i.test(file.name))) throw new Error(`${file.name} is not an image. Choose a screenshot or photo.`);
  const failed = () => new Error(`${file.name} could not be opened. Choose a PNG or JPEG screenshot.`);
  try { const bitmap = await createImageBitmap(file); try { return toPng(bitmap, 0, 0, bitmap.width, bitmap.height); } finally { bitmap.close(); } }
  catch (error) { if (error.message.startsWith('The image is too large')) throw error; }
  const url = URL.createObjectURL(file), image = new Image();
  try { image.src = url; await image.decode(); } catch { URL.revokeObjectURL(url); throw failed(); }
  try { return toPng(image, 0, 0, image.naturalWidth, image.naturalHeight); } finally { URL.revokeObjectURL(url); }
}

// Renders the layout viewport from the DOM, then crops to the visual viewport. The cloned root is a
// viewport-sized scroll container and its content is shifted up by the page scroll offset, so fixed
// elements keep their screen position and sticky elements stick as they do on screen.
// With `page`, renders the whole page instead: viewport width, the document's scroll height, no scroll shift and pixel
// ratio 1. Fixed elements keep their copied top offset, so they sit where they are relative to the top of the page.
// `page.onClone(clone, original)` sees each cloned element; `page.variant(svg)` may change the clone after the first
// image and return the height of a second image drawn from it. A page render resolves to [first, second].
export async function renderPage(exclude, timeout = 20000, page = null) {
  const html = document.documentElement, body = document.body, v = window.visualViewport, zoomed = !page && v && Math.abs(v.scale - 1) > .01;
  const quirks = document.compatMode === 'BackCompat';
  const width = quirks ? innerWidth : html.clientWidth || innerWidth, height = page ? Math.max(html.scrollHeight, body?.scrollHeight || 0) : quirks ? innerHeight : Math.max(html.clientHeight, v && !zoomed ? Math.round(v.height) : 0) || innerHeight;
  const ratio = page ? 1 : Math.min(window.devicePixelRatio || 1, 2), x = page ? 0 : window.scrollX, y = page ? 0 : window.scrollY, scroller = document.scrollingElement || html;
  const background = [html, body].map(el => el && getComputedStyle(el).backgroundColor).find(color => !transparent(color)) || '#ffffff';
  const originals = [];
  const render = async () => {
    const svg = await domToForeignObjectSvg(html, {
      width, height, backgroundColor: background, timeout: 5000, style: { overflow: 'hidden' },
      filter: node => { if (node.nodeType !== 1) return true; if (exclude(node) || node.id?.startsWith?.('__SANDBOX__')) return false; originals.push(node); return true; },
      onCloneEachNode: clone => {
        if (clone.nodeType !== 1) return;
        const original = originals.pop() || html;
        if (original.localName === 'textarea') clone.textContent = original.value;
        else if (original.localName === 'input' && ['checkbox', 'radio'].includes(original.type)) original.checked ? clone.setAttribute('checked', '') : clone.removeAttribute('checked');
        else if (original.localName === 'option') original.selected ? clone.setAttribute('selected', '') : clone.removeAttribute('selected');
        if (original !== scroller && original !== html && (original.scrollTop || original.scrollLeft)) for (const child of clone.children) if (child.style && child.style.position !== 'fixed') child.style.transform = `translate(${-original.scrollLeft}px,${-original.scrollTop}px) ${child.style.transform === 'none' ? '' : child.style.transform}`;
        page?.onClone?.(clone, original);
      },
      onCloneNode: root => { const shift = document.createElement('div'); shift.style.cssText = `display:flow-root;margin:${-y}px 0 0 ${-x}px`; shift.append(...root.childNodes); root.append(shift); }
    });
    const decode = async () => {
      const markup = new XMLSerializer().serializeToString(svg).replace(/[\u0000-\u0008\v\f\u000E-\u001F\uD800-\uDFFF￾￿]/gu, '');
      const image = new Image();
      await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('The browser could not draw the page.')); image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`; });
      return image;
    };
    // A whole page can pass a browser's canvas area, so it goes straight through the size loop after a small warm-up draw.
    const whole = async h => {
      const image = await decode(), warm = document.createElement('canvas'); warm.width = Math.max(1, Math.round(width / 8)); warm.height = Math.max(1, Math.round(h / 8));
      for (let i = 0; i < 2; i++) { if (i) await wait(100); warm.getContext('2d')?.drawImage(image, 0, 0, warm.width, warm.height); }
      warm.width = warm.height = 0;
      return toPng(image, 0, 0, width, h, page.maxBytes || MAX_BYTES);
    };
    if (page) { const first = await whole(height), second = page.variant?.(svg); return [first, second ? await whole(second) : null]; }
    const image = await decode();
    const canvas = document.createElement('canvas'); canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    const c = canvas.getContext('2d');
    if (!c) throw new Error('The browser could not create a canvas for the page.');
    // Safari and Firefox can paint embedded images late; redraw after a short wait.
    for (let i = 0; i < 3; i++) { if (i) await wait(100); c.fillStyle = background; c.fillRect(0, 0, canvas.width, canvas.height); c.drawImage(image, 0, 0, canvas.width, canvas.height); }
    const crop = zoomed ? [v.offsetLeft, v.offsetTop, v.width, v.height].map(n => n * ratio) : [0, 0, canvas.width, canvas.height];
    return toPng(canvas, ...crop);
  };
  let timer;
  try { return await Promise.race([render(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Capturing this page took too long.')), timeout); })]); }
  finally { clearTimeout(timer); }
}
