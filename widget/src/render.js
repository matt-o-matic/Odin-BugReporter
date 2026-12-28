import { arrowPath } from './geometry.js';
export async function loadImage(src) { const image = new Image(); image.src = src; await image.decode(); return image; }
export function textMetrics(mark) { return { fontSize: mark.fontSize ?? 24, lineHeight: mark.lineHeight ?? 30, padding: mark.padding ?? 10 }; }
export function newTextLayout(fitScale, remainingWidth, remainingHeight) {
  const scale = Math.max(.01, fitScale);
  return { fontSize: 18 / scale, lineHeight: 24 / scale, padding: 8 / scale, w: Math.max(1, Math.min(260 / scale, remainingWidth)), h: Math.max(1, Math.min(96 / scale, remainingHeight)) };
}
// Mirrors the text box CSS (pre-wrap, overflow-wrap:anywhere): wrap at spaces, let trailing spaces hang,
// and split a word by character only when it cannot fit on a line by itself.
export function wrapText(context, text, width) {
  const lines = [], fits = value => context.measureText(value).width <= width;
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const token of paragraph.match(/\s+|\S+/g) || []) {
      if (/^\s/.test(token)) { line += token; continue; }
      if (line.trim() && !fits(line + token)) { lines.push(line.trimEnd()); line = ''; }
      for (const character of token) { if (line.trim() && !fits(line + character)) { lines.push(line); line = ''; } line += character; }
    }
    lines.push(line);
  }
  return lines;
}
export async function flatten(draft) {
  const image = await loadImage(draft.originalScreenshot), canvas = document.createElement('canvas');
  canvas.width = draft.width; canvas.height = draft.height;
  const c = canvas.getContext('2d'); c.drawImage(image, 0, 0, canvas.width, canvas.height);
  for (const mark of draft.annotations) {
    c.save(); c.strokeStyle = '#dd6025'; c.lineWidth = 4; c.lineCap = 'round'; c.lineJoin = 'round';
    if (mark.type === 'arrow') c.stroke(new Path2D(arrowPath(mark)));
    if (mark.type === 'highlight') { c.fillStyle = '#facc1566'; c.fillRect(mark.x, mark.y, mark.w, mark.h); c.strokeStyle = '#b68a00'; c.lineWidth = 2; c.strokeRect(mark.x, mark.y, mark.w, mark.h); }
    if (mark.type === 'pen') { c.beginPath(); mark.points.forEach((p, i) => i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)); c.stroke(); }
    if (mark.type === 'text') {
      const typography = textMetrics(mark);
      c.beginPath(); c.rect(mark.x, mark.y, mark.w, mark.h); c.clip();
      c.fillStyle = '#fffef0ed'; c.fillRect(mark.x, mark.y, mark.w, mark.h);
      c.font = `${typography.fontSize}px monospace`; c.fillStyle = '#a63812'; c.textBaseline = 'alphabetic';
      const metrics = c.measureText('Mg'), ascent = metrics.fontBoundingBoxAscent ?? typography.fontSize * .8, descent = metrics.fontBoundingBoxDescent ?? typography.fontSize * .2;
      const baseline = typography.padding + (typography.lineHeight - ascent - descent) / 2 + ascent;
      wrapText(c, mark.text || '', Math.max(1, mark.w - 2 * typography.padding)).forEach((line, i) => c.fillText(line, mark.x + typography.padding, mark.y + baseline + i * typography.lineHeight));
    }
    c.restore();
  }
  return canvas.toDataURL('image/png');
}
