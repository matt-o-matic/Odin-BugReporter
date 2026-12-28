export const clone = value => structuredClone(value);
export function bounds(mark) {
  if (mark.type === 'arrow') return { x: Math.min(mark.x, mark.x2), y: Math.min(mark.y, mark.y2), w: Math.max(1, Math.abs(mark.x2 - mark.x)), h: Math.max(1, Math.abs(mark.y2 - mark.y)) };
  if (mark.type === 'pen') { const xs = mark.points.map(p => p.x), ys = mark.points.map(p => p.y); return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(1, Math.max(...xs) - Math.min(...xs)), h: Math.max(1, Math.max(...ys) - Math.min(...ys)) }; }
  return { x: mark.x, y: mark.y, w: mark.w, h: mark.h };
}
export function move(mark, dx, dy) {
  const m = clone(mark);
  if (m.type === 'pen') m.points = m.points.map(p => ({ x: p.x + dx, y: p.y + dy }));
  else { m.x += dx; m.y += dy; if (m.type === 'arrow') { m.x2 += dx; m.y2 += dy; } }
  return m;
}
export function resize(mark, w, h) {
  const m = clone(mark), b = bounds(mark); w = Math.max(20, w); h = Math.max(20, h);
  if (m.type === 'pen') m.points = m.points.map(p => ({ x: b.x + (p.x - b.x) * w / b.w, y: b.y + (p.y - b.y) * h / b.h }));
  else { m.w = w; m.h = h; }
  return m;
}
export function imagePoint(rect, width, height, clientX, clientY) { return { x: Math.max(0, Math.min(width, (clientX - rect.left) / rect.width * width)), y: Math.max(0, Math.min(height, (clientY - rect.top) / rect.height * height)) }; }
export function arrowPath(m) {
  const a = Math.atan2(m.y2 - m.y, m.x2 - m.x);
  const s = Math.min(m.headSize ?? 48, Math.hypot(m.x2 - m.x, m.y2 - m.y) * .5);
  return `M ${m.x} ${m.y} L ${m.x2} ${m.y2} M ${m.x2 - s * Math.cos(a - .5)} ${m.y2 - s * Math.sin(a - .5)} L ${m.x2} ${m.y2} L ${m.x2 - s * Math.cos(a + .5)} ${m.y2 - s * Math.sin(a + .5)}`;
}
export class History {
  constructor() { this.past = []; this.future = []; }
  commit(before, after) { if (JSON.stringify(before) === JSON.stringify(after)) return; this.past.push(clone(before)); if (this.past.length > 100) this.past.shift(); this.future = []; }
  undo(current) { if (!this.past.length) return current; this.future.push(clone(current)); return this.past.pop(); }
  redo(current) { if (!this.future.length) return current; this.past.push(clone(current)); return this.future.pop(); }
}
