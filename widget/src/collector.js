export const MAX_ENTRIES = 5000;
export const MAX_BYTES = 5 * 1024 * 1024;
const encoder = new TextEncoder();
const bytes = value => encoder.encode(JSON.stringify(value)).length;

// Snapshot values without running application getters or retaining object references.
export function serialize(value, state = { shortenedValues: 0 }, seen = new WeakSet(), depth = 0, budget = { left: 64 * 1024 }) {
  const shorten = reason => { state.shortenedValues++; return `[${reason}]`; };
  if (budget.left <= 0) return shorten('value size limit');
  if (typeof value === 'string') {
    if (value.length > budget.left) { const s = value.slice(0, budget.left); budget.left = 0; return s + shorten('value size limit'); }
    budget.left -= value.length; return value;
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'undefined') return '[undefined]';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (seen.has(value)) return '[Circular reference]';
  if (depth >= 8) return shorten('depth limit');
  seen.add(value);
  if (value instanceof Error) return { name: String(value.name), message: serialize(String(value.message), state, seen, depth + 1, budget), stack: serialize(String(value.stack || ''), state, seen, depth + 1, budget) };
  if (value instanceof Date) { try { return Date.prototype.toISOString.call(value); } catch { return '[Invalid Date]'; } }
  if (value instanceof RegExp) return RegExp.prototype.toString.call(value);
  if (value instanceof Map || value instanceof Set) {
    const entries = []; let count = 0;
    const iterator = value instanceof Map ? Map.prototype.entries.call(value) : Set.prototype.values.call(value);
    for (const entry of iterator) { if (count++ >= 200 || budget.left <= 0) { entries.push(shorten('collection limit')); break; } entries.push(serialize(entry, state, seen, depth + 1, budget)); }
    return { type: value instanceof Map ? 'Map' : 'Set', entries };
  }
  let descriptors;
  try { descriptors = Object.getOwnPropertyDescriptors(value); } catch { return shorten('unreadable value'); }
  const result = Array.isArray(value) ? [] : Object.create(null);
  let count = 0;
  for (const key of Object.keys(descriptors)) {
    if (Array.isArray(value) && key === 'length') continue;
    if (count++ >= 200 || budget.left <= 0) { result['…'] = shorten('property limit'); break; }
    budget.left -= key.length;
    const d = descriptors[key];
    result[key] = 'value' in d ? serialize(d.value, state, seen, depth + 1, budget) : shorten('Getter not evaluated');
  }
  return result;
}

export class Collector {
  constructor({ maxEntries = MAX_ENTRIES, maxBytes = MAX_BYTES, now = () => new Date().toISOString() } = {}) {
    this.maxEntries = maxEntries; this.maxBytes = maxBytes; this.now = now;
    this.records = []; this.bytes = 2; this.droppedEntries = 0; this.shortenedValues = 0; this.active = false;
    this.timers = new Map(); this.counters = new Map(); this.groupDepth = 0;
  }
  add(level, args) {
    if (!this.active) return;
    try {
      const state = { shortenedValues: 0 };
      const record = { timestamp: this.now(), level, groupDepth: this.groupDepth, args: serialize(args, state) };
      this.shortenedValues += state.shortenedValues;
      const size = bytes(record);
      if (size + 2 > this.maxBytes) { this.droppedEntries++; return; }
      while (this.records.length && (this.records.length >= this.maxEntries || this.bytes + size + (this.records.length ? 1 : 0) > this.maxBytes)) {
        const old = this.records.shift(); this.bytes -= old.size + (this.records.length ? 1 : 0); this.droppedEntries++;
      }
      this.bytes += size + (this.records.length ? 1 : 0); this.records.push({ record, size });
    } catch { this.droppedEntries++; }
  }
  snapshot() { const pages = this.trail?.snapshot(); return { logs: this.records.map(x => x.record), ...(pages ? { trail: pages.entries } : {}), completeness: { droppedEntries: this.droppedEntries, shortenedValues: this.shortenedValues, bytes: this.bytes, ...(pages ? { droppedPages: pages.dropped } : {}) } }; }
  clear() { this.trail?.clear(); this.records = []; this.bytes = 2; this.droppedEntries = 0; this.shortenedValues = 0; this.timers.clear(); this.counters.clear(); this.groupDepth = 0; }
  consoleCall(level, args) {
    if (!this.active || (level === 'assert' && args[0])) return;
    let label = typeof args[0] === 'string' ? args[0] : 'default';
    if (label.length > 256) { label = label.slice(0, 256); this.shortenedValues++; }
    for (const map of [this.timers, this.counters]) if (map.size >= MAX_ENTRIES && !map.has(label)) { map.delete(map.keys().next().value); this.shortenedValues++; }
    if (level === 'groupEnd') this.groupDepth = Math.max(0, this.groupDepth - 1);
    if (level === 'time') {
      if (!this.timers.has(label)) this.timers.set(label, performance.now());
    } else if (level === 'timeLog' || level === 'timeEnd') {
      const start = this.timers.get(label);
      args = [...args, { reporterElapsedMs: start === undefined ? null : performance.now() - start, ...(start === undefined ? { note: 'Timer was not started during this reporting session.' } : {}) }];
      if (level === 'timeEnd') this.timers.delete(label);
    } else if (level === 'count') { const count = (this.counters.get(label) || 0) + 1; this.counters.set(label, count); args = [...args, { reporterCount: count }]; }
    else if (level === 'countReset') this.counters.delete(label);
    this.add(level, level === 'assert' ? args.slice(1) : args);
    if (level === 'group' || level === 'groupCollapsed') this.groupDepth++;
  }
  attach(win) {
    const originals = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'assert', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed', 'groupEnd', 'time', 'timeLog', 'timeEnd', 'count', 'countReset', 'clear']) {
      const original = win.console[level]; if (typeof original !== 'function') continue;
      const self = this;
      const wrapper = function(...args) { try { self.consoleCall(level, args); } catch {} return Reflect.apply(original, win.console, args); };
      try { win.console[level] = wrapper; originals.push([level, original, wrapper]); } catch {}
    }
    const error = e => this.add('page-error', [e.error || e.message, { filename: e.filename, line: e.lineno, column: e.colno }]);
    const rejection = e => this.add('unhandled-rejection', [e.reason]);
    win.addEventListener('error', error); win.addEventListener('unhandledrejection', rejection);
    return () => { for (const [level, original, wrapper] of originals) if (win.console[level] === wrapper) win.console[level] = original; win.removeEventListener('error', error); win.removeEventListener('unhandledrejection', rejection); };
  }
}
