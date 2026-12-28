// Pages this tab visited on this website while reporting was enabled. Stored per tab so the trail survives reloads
// and full-page navigations within the origin. A page cannot read browser history, so the widget records it itself.
export const MAX_PAGES = 200, MAX_URL = 8000, MAX_TITLE = 300;
const clip = (value, limit) => typeof value === 'string' && value.length > limit ? value.slice(0, limit) + '…' : value || '';
const loadTypes = { navigate: 'load', reload: 'reload', back_forward: 'back_forward', prerender: 'load' };

export class Trail {
  constructor(key, isActive) { this.key = key + ':trail'; this.isActive = isActive; }
  read() { try { const value = JSON.parse(sessionStorage.getItem(this.key) || 'null'); return value && Array.isArray(value.entries) ? value : { entries: [], dropped: 0 }; } catch { return { entries: [], dropped: 0 }; } }
  write(value) { try { sessionStorage.setItem(this.key, JSON.stringify(value)); } catch {} }
  clear() { try { sessionStorage.removeItem(this.key); } catch {} }
  snapshot() { const { entries, dropped } = this.read(); return { entries, dropped }; }
  // Reporting was just enabled: begin a fresh trail at the current page.
  start() { this.clear(); this.record('start'); }
  record(type, extra = {}) {
    if (!this.isActive()) return;
    const trail = this.read(), last = trail.entries.at(-1), url = clip(location.href, MAX_URL);
    // Browsers fire popstate before hashchange for in-page links, so classify by what changed.
    if (type === 'pop' && last && last.url.split('#')[0] === url.split('#')[0]) type = 'hash';
    // History state changes and hash links often repeat the address; keep one entry per address change.
    if (last && last.url === url && ['replace', 'pop', 'hash'].includes(type)) return;
    trail.entries.push({ at: new Date().toISOString(), type, url, title: clip(document.title, MAX_TITLE), ...extra });
    while (trail.entries.length > MAX_PAGES) { trail.entries.shift(); trail.dropped++; }
    this.write(trail);
    // Single-page apps usually set the title after the route renders.
    setTimeout(() => { const later = this.read(), entry = later.entries.at(-1); if (entry && entry.url === url && document.title && entry.title !== clip(document.title, MAX_TITLE)) { entry.title = clip(document.title, MAX_TITLE); this.write(later); } }, 1000);
  }
  attach(win) {
    const navigation = win.performance?.getEntriesByType?.('navigation')?.[0];
    this.record(loadTypes[navigation?.type] || 'load', win.document.referrer ? { referrer: clip(win.document.referrer, MAX_URL) } : {});
    for (const [method, type] of [['pushState', 'push'], ['replaceState', 'replace']]) {
      const original = win.history[method];
      if (typeof original !== 'function') continue;
      const trail = this;
      win.history[method] = function(...args) { const result = original.apply(this, args); try { trail.record(type); trail.changed?.(); } catch {} return result; };
    }
    // `changed` lets page edits follow single-page navigations, whether or not reporting is active.
    win.addEventListener('popstate', () => { this.record('pop'); this.changed?.(); });
    win.addEventListener('hashchange', () => { this.record('hash'); this.changed?.(); });
  }
}
