import { Collector } from './collector.js';
import { Trail } from './trail.js';
import { mountReporterLayer } from './layer.js';

const script = document.currentScript;
if (script && !window.__nesBugReporterInstalled) {
  const config = { projectId: script.dataset.project, siteId: script.dataset.site, service: script.dataset.service || new URL(script.src).origin, appVersion: script.dataset.version || '' };
  if (config.projectId && config.siteId) {
    window.__nesBugReporterInstalled = true;
    install(config);
  }
}

function install(config) {
  let service;
  try { service = new URL(config.service); if (!['http:', 'https:'].includes(service.protocol)) return; config.service = service.origin; } catch { return; }
  const key = `bugreporter:${config.service}:${config.projectId}:${config.siteId}`;
  // Access is remembered for the website across tabs and visits. Enabling log collection stays with the tab.
  const read = area => { try { return JSON.parse(area.getItem(key) || '{}') || {}; } catch { return {}; } };
  const write = (area, value) => { try { value ? area.setItem(key, JSON.stringify(value)) : area.removeItem(key); return true; } catch { return false; } };
  const storage = {
    get() { const tab = read(sessionStorage), access = read(localStorage).token ? read(localStorage) : tab; return { token: access.token, expiresAt: access.expiresAt, enabled: Boolean(tab.enabled) }; },
    set(value) { const access = value.token ? { token: value.token, expiresAt: value.expiresAt } : null; const saved = write(localStorage, access); write(sessionStorage, saved ? (value.enabled ? { enabled: true } : null) : value.token || value.enabled ? value : null); }
  };
  let session = storage.get(), runtime, loading, loadAttempt = 0, busy = false, timer, popup, content, contentLoading;
  // Page edits live under {key}:content. The edit module loads only when the stored mode needs it.
  const contentKey = `${key}:content`, onKey = `${key}:on`, fine = matchMedia('(any-pointer: fine)'), early = [];
  const barMode = mode => /^(edit|preview|original)$/.test(mode), norm = text => text.replace(/\s+/g, ' ').trim(), readContent = () => { try { return JSON.parse(localStorage.getItem(contentKey)) || {}; } catch { return {}; } };
  const countEdits = (draft, unsentOnly) => Object.values(draft.pages || {}).reduce((n, page) => n + (page.edits || []).filter(e => !unsentOnly || !e.sent).length, 0);
  const valid = () => session.token && Date.parse(session.expiresAt) > Date.now();
  const collector = new Collector();
  collector.active = Boolean(session.enabled && valid());
  if (!valid()) { session = {}; storage.set(session); }
  collector.attach(window);
  collector.trail = new Trail(key, () => collector.active);
  collector.trail.attach(window);
  collector.trail.changed = () => content?.navigated();
  const host = document.createElement('div');
  host.setAttribute('data-bugreporter', '');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>:host{font:normal 14px/1.4 system-ui;color:#202832}*{box-sizing:border-box}button{font:inherit;cursor:pointer;min-width:44px;min-height:44px;border:1px solid #cbd2dc;background:#fff;color:#202832;border-radius:8px;pointer-events:auto}button:focus-visible{outline:3px solid #4674df;outline-offset:3px}.launcher{position:fixed;right:calc(20px + env(safe-area-inset-right,0px));bottom:calc(20px + env(safe-area-inset-bottom,0px));width:48px;height:48px;background:#233951;color:white;border:0;border-radius:50%;box-shadow:0 3px 15px #0003;touch-action:none;-webkit-touch-callout:none;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent;padding:2px;display:grid;place-items:center;opacity:.3}@media(hover:hover){.launcher:hover{opacity:1;background:#233951;color:white}}.launcher:focus-visible,.launcher:active,.launcher[aria-expanded=true]{opacity:1;background:#233951;color:white}.launcher svg{width:38px;height:38px;pointer-events:none}.session{position:absolute;left:0;top:0;width:14px;height:14px;border:2px solid #233951;border-radius:50%;background:#29d329;pointer-events:none}.session[hidden]{display:none}.notice{position:fixed;right:calc(20px + env(safe-area-inset-right,0px));bottom:calc(78px + env(safe-area-inset-bottom,0px));max-width:min(400px,90vw);background:white;border:1px solid #ccd3dd;padding:.75rem;border-radius:8px;pointer-events:auto;box-shadow:0 3px 15px #0003}.notice:empty{display:none}.reporter-menu{font:normal .875rem/1.25 system-ui;position:fixed;width:176px;padding:4px;background:#fff;border:1px solid #cbd2dc;border-radius:8px;box-shadow:0 4px 18px #0003;pointer-events:auto}.reporter-menu[hidden]{display:none}.reporter-menu button{display:block;width:100%;padding:.5rem .75rem;border:0;background:#fff;color:#202832;text-align:left;font-size:.875rem}@media(hover:hover){.reporter-menu button:hover{background:#eef2f8}}.reporter-menu button:focus-visible{background:#eef2f8}.reporter-menu [hidden],.count[hidden]{display:none}.count{position:absolute;right:-4px;top:-4px;min-width:20px;height:20px;padding:0 5px;border-radius:10px;background:#dd6025;color:#fff;font:600 12px/20px system-ui}</style><button class="launcher" aria-label="Start bug reporting"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"><path d="m9 5-3-3m9 3 3-3M6 10 3 7m3 8H2m5 4-4 3m15-12 3-3m-3 8h4m-5 4 4 3"/></g><circle cx="12" cy="7" r="4" fill="currentColor"/><rect x="6" y="8" width="12" height="14" rx="6" fill="currentColor"/><path d="M12 11v10" stroke="#233951" stroke-width="1.5" stroke-linecap="round"/></svg><span class="session" aria-hidden="true" hidden></span><span class="count" aria-hidden="true" hidden></span></button><div class="reporter-menu" id="reporter-menu" role="menu" aria-label="Bug reporting" hidden><button role="menuitem" data-report>Report a bug</button><button role="menuitem" data-content hidden></button><button role="menuitem" data-session>Reporting session</button><button role="menuitem" data-signout>Sign out</button></div><div class="notice" role="status" aria-live="polite" id="reporter-tip"></div>`;
  const launcher = root.querySelector('.launcher'), status = root.querySelector('.session'), notice = root.querySelector('.notice'), count = root.querySelector('.count'), contentItem = root.querySelector('[data-content]');
  // The icon stays hidden until the service confirms reporting is on for this website, so
  // turning reporting off in Bug Reporter hides it without changing the installed code.
  // An open draft stays visible; sending it explains that reporting is off.
  const hidden = '.launcher,.reporter-menu{display:none!important}', visibility = document.createElement('style');
  visibility.textContent = hidden;
  root.append(visibility);
  let reporting = null, editing = null;
  const menu = root.querySelector('.reporter-menu');
  const say = message => { notice.textContent = message; clearTimeout(timer); timer = setTimeout(() => notice.textContent = '', 10000); };
  // Off with stored edits: the launcher counts unsent edits and the menu offers Resume page edits. A fine pointer offers Edit page text.
  function update() {
    const draft = readContent(), n = countEdits(draft, true), shown = content ? content.shown() : barMode(draft.mode), item = shown || !editing ? '' : countEdits(draft) ? 'Resume page edits' : fine.matches ? 'Edit page text' : '', active = collector.active, about = [active && 'Reporting active.', n && !shown && editing && `${n} unsent page ${n === 1 ? 'edit' : 'edits'}.`].filter(Boolean).join(' ');
    status.hidden = !active; count.hidden = shown || !n || !editing; count.textContent = n; contentItem.hidden = !item; contentItem.textContent = item;
    menu.querySelector('[data-session]').hidden = !active; menu.querySelector('[data-signout]').hidden = !active && !valid();
    launcher.setAttribute('aria-label', active ? 'Bug reporting options' : 'Start bug reporting'); if (about) launcher.setAttribute('aria-description', about); else launcher.removeAttribute('aria-description'); launcher.setAttribute('aria-haspopup', active || item ? 'menu' : 'dialog'); launcher.setAttribute('aria-expanded', String(!menu.hidden));
  }
  function stop(message) { collector.active = false; collector.clear(); session.enabled = false; storage.set(session); closeMenu(false); update(); if (message) say(message); }
  function expire() { if (session.token && !valid()) { session = {}; storage.set(session); stop('Reporting access expired. Reconnect to continue. Your open draft is kept.'); } }
  setInterval(expire, 1000);
  window.addEventListener('storage', event => { if (event.key === contentKey || event.key === null) { if (barMode(readContent().mode)) getContent().catch(() => {}); update(); } });
  window.addEventListener('storage', event => {
    if (event.storageArea !== localStorage || (event.key !== null && event.key !== key)) return;
    const shared = read(localStorage);
    if (shared.token) { session.token = shared.token; session.expiresAt = shared.expiresAt; }
    else if (session.token) { session = {}; stop('Bug reporting access ended in another tab. Reconnect to continue.'); }
  });
  async function api(path, body, unauthenticated = false) {
    expire();
    const headers = { 'Content-Type': 'application/json' };
    if (!unauthenticated && session.token) headers.Authorization = `Bearer ${session.token}`;
    const response = await fetch(config.service + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit', signal: AbortSignal.timeout(90000) });
    let result; try { result = await response.json(); } catch { throw new Error(`Reporting service returned ${response.status}. Retry when it is available.`); }
    if (!response.ok) {
      if (result.error?.code === 'REPORTING_DISABLED') showReporting(false);
      else if (result.error?.code === 'EDITING_DISABLED') showReporting(true, false);
      else if ([401, 403].includes(response.status)) { session = {}; storage.set(session); stop('Reporting access is no longer valid. Reconnect to continue.'); }
      const e = new Error(result.error?.message || 'The reporting service could not complete this request.'); e.status = response.status; throw e;
    }
    return result;
  }
  async function activity(activity) { const result = await api('/api/widget/activity', { activity }); if (result.expiresAt) { session.expiresAt = result.expiresAt; storage.set(session); } }
  async function connect() {
    if (popup && !popup.closed) { popup.focus(); return; }
    const nonce = crypto.randomUUID();
    const url = new URL('/connect', config.service);
    for (const [k, v] of Object.entries({ projectId: config.projectId, siteId: config.siteId, origin: location.origin, nonce })) url.searchParams.set(k, v);
    popup = window.open(url.href, 'bugreporter-connect', 'popup,width=600,height=740');
    if (!popup) throw new Error('Allow this site to open the reporting sign-in window, then try again.');
    await new Promise((resolve, reject) => {
      let inFlight = false;
      const timeout = setTimeout(() => cleanup(new Error('Connection timed out. Open sign-in again to continue.')), 180000);
      const closed = setInterval(() => { if (popup.closed && !inFlight) cleanup(new Error('Sign-in was closed.')); }, 500);
      function cleanup(error) { clearTimeout(timeout); clearInterval(closed); window.removeEventListener('message', receive); error ? reject(error) : resolve(); }
      async function receive(event) {
        if (event.origin !== config.service || event.source !== popup || event.data?.type !== 'bugreporter:authorization' || event.data?.nonce !== nonce || typeof event.data?.code !== 'string' || inFlight) return;
        inFlight = true;
        try { const result = await api('/api/widget/exchange', { code: event.data.code, projectId: config.projectId, siteId: config.siteId, nonce }, true); session = { token: result.token, expiresAt: result.expiresAt, enabled: false }; storage.set(session); popup.close(); cleanup(); } catch (error) { cleanup(error); }
      }
      window.addEventListener('message', receive);
    });
  }
  function closeMenu(restoreFocus = true) {
    if (menu.hidden) return;
    menu.hidden = true; launcher.setAttribute('aria-expanded', 'false');
    if (restoreFocus) launcher.focus();
  }
  function placeMenu() {
    const r = launcher.getBoundingClientRect(), m = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(innerWidth - m.width - 8, r.right - m.width))}px`;
    menu.style.top = `${Math.max(8, Math.min(innerHeight - m.height - 8, r.top >= m.height + 16 ? r.top - m.height - 8 : r.bottom + 8))}px`;
  }
  function openMenu() {
    menu.hidden = false; placeMenu(); launcher.setAttribute('aria-expanded', 'true');
    menu.querySelector('[data-report]').focus();
  }
  // Stored edits are cleared with the session, after the editor confirms.
  async function signOut(confirmed) {
    if (!confirmed && countEdits(readContent())) { try { (await getContent()).confirmSignOut(); } catch (error) { say(error.message); } return; }
    const token = session.token;
    session = {}; storage.set(session); stop();
    runtime?.clearDraft(context);
    if (content) content.clear(); else try { localStorage.removeItem(contentKey); } catch {}
    if (popup && !popup.closed) popup.close();
    popup = null;
    if (!token) return;
    try {
      const response = await fetch(config.service + '/api/widget/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, credentials: 'omit', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('Sign-out unavailable');
    } catch { say('Signed out in this tab. The server could not be reached to revoke its token.'); }
  }
  menu.querySelector('[data-report]').addEventListener('click', () => {
    closeMenu();
    if (busy) return;
    busy = true;
    getRuntime().then(ui => collector.active || !ui.supported() ? ui.capture(context) : ui.openSession(context)).catch(error => say(error.message)).finally(() => { busy = false; });
  });
  contentItem.addEventListener('click', () => { closeMenu(); (valid() ? Promise.resolve() : connect()).then(getContent).then(m => m.setMode('edit')).catch(error => say(error.message)); });
  menu.querySelector('[data-session]').addEventListener('click', () => { closeMenu(); openSessionControls(); });
  menu.querySelector('[data-signout]').addEventListener('click', () => { closeMenu(); signOut(); });
  menu.addEventListener('keydown', event => {
    const items = [...menu.querySelectorAll('button:not([hidden])')], index = items.indexOf(root.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(); }
    else if (event.key === 'Tab') closeMenu(false);
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length].focus();
    }
  });
  document.addEventListener('pointerdown', event => { if (!menu.hidden && !event.composedPath().includes(menu) && !event.composedPath().includes(launcher)) closeMenu(false); });
  document.addEventListener('focusin', event => { if (!menu.hidden && !event.composedPath().includes(menu) && !event.composedPath().includes(launcher)) closeMenu(false); });
  const getContent = () => contentLoading ||= import(/* @vite-ignore */ config.service + '/content.js').then(m => { m.start(context); content = m; update(); return m; }, error => { contentLoading = null; throw error; });
  async function getRuntime() { if (!runtime) { try { loading ||= import(/* @vite-ignore */ config.service + '/editor.js' + (loadAttempt ? `?retry=${loadAttempt}` : '')); runtime = await loading; } catch (error) { loading = null; loadAttempt++; throw error; } } return runtime; }
  const context = { root, host, config, collector, api, activity, say, valid, connect, key, early, update, get reporting() { return reporting; }, get editing() { return editing; }, contentShown: () => content?.shownCount() || 0, get enabled() { return collector.active; }, async enable() { if (!valid()) await connect(); const token = session.token; await activity('enable'); if (session.token !== token) return; session.enabled = true; storage.set(session); collector.active = true; collector.trail.start(); update(); }, stop, signOut };
  async function activate() {
    if (busy) return;
    update();
    if (!collector.active && !contentItem.hidden) { if (menu.hidden) openMenu(); else closeMenu(); return; }
    busy = true;
    try { const ui = await getRuntime(); if (!ui.supported()) await ui.capture(context); else if (!collector.active) await ui.openSession(context); else if (menu.hidden) openMenu(); else closeMenu(); } catch (error) { say(error.message || 'Could not open the reporter. Please try again.'); } finally { busy = false; }
  }
  // A moved icon keeps its distance from the nearest horizontal and vertical edges, so it
  // stays put against those edges when the window resizes and is never pushed off screen.
  const placeKey = `${key}:launcher`, size = 48;
  let place = (() => { try { const p = JSON.parse(localStorage.getItem(placeKey)); return ['left', 'right'].includes(p?.x) && ['top', 'bottom'].includes(p.y) && Number.isFinite(p.dx) && Number.isFinite(p.dy) ? p : null; } catch { return null; } })();
  const view = () => { const r = host.getBoundingClientRect(); return r.width ? r : { width: innerWidth, height: innerHeight }; }, clamp = (value, max) => Math.max(0, Math.min(max - size, value));
  function applyPlace() { if (!place) return; const v = view(), s = launcher.style; s.left = s.right = s.top = s.bottom = 'auto'; s[place.x] = `${clamp(place.dx, v.width)}px`; s[place.y] = `${clamp(place.dy, v.height)}px`; }
  function moveTo(left, top, save) {
    const v = view(); left = clamp(left, v.width); top = clamp(top, v.height);
    const right = v.width - size - left, bottom = v.height - size - top;
    place = { x: left <= right ? 'left' : 'right', dx: Math.round(Math.min(left, right)), y: top <= bottom ? 'top' : 'bottom', dy: Math.round(Math.min(top, bottom)) };
    applyPlace();
    if (save) savePlace();
  }
  function savePlace() { try { localStorage.setItem(placeKey, JSON.stringify(place)); } catch { /* The icon still moves for this page. */ } }
  applyPlace();
  let drag, dragged = false;
  launcher.addEventListener('pointerdown', event => { if (event.button !== 0) return; drag = { x: event.clientX, y: event.clientY, rect: launcher.getBoundingClientRect() }; dragged = false; launcher.setPointerCapture(event.pointerId); });
  launcher.addEventListener('pointermove', event => { if (!drag) return; const dx = event.clientX - drag.x, dy = event.clientY - drag.y; if (Math.hypot(dx, dy) > 6) dragged = true; if (!dragged) return; closeMenu(false); moveTo(drag.rect.left + dx, drag.rect.top + dy, false); });
  const endDrag = () => { if (drag && dragged && place) savePlace(); drag = null; };
  launcher.addEventListener('pointerup', endDrag);
  launcher.addEventListener('pointercancel', () => { endDrag(); dragged = true; });
  launcher.addEventListener('click', () => { if (!dragged) activate(); dragged = false; });
  launcher.addEventListener('keydown', event => { if (!event.altKey || !event.key.startsWith('Arrow')) return; event.preventDefault(); const r = launcher.getBoundingClientRect(); moveTo(r.left + (event.key === 'ArrowRight' ? 20 : event.key === 'ArrowLeft' ? -20 : 0), r.top + (event.key === 'ArrowDown' ? 20 : event.key === 'ArrowUp' ? -20 : 0), true); });
  async function openSessionControls(event) {
    if (!collector.active) return;
    event?.preventDefault();
    if (busy) return;
    busy = true;
    try { await (await getRuntime()).openSession(context); } catch (error) { say(error.message); } finally { busy = false; }
  }
  launcher.addEventListener('contextmenu', openSessionControls);
  launcher.addEventListener('keydown', event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openSessionControls(event); });
  window.addEventListener('resize', () => { closeMenu(false); applyPlace(); });
  async function check() { if (!valid()) return expire(); try { await api('/api/widget/session'); } catch (e) { stop(e.message); } }
  // Page text editing is a separate website setting, off by default and never on while reporting is off.
  function showReporting(enabled, edits = editing === true) {
    edits = enabled && edits;
    if (enabled === reporting && edits === editing) return;
    const wasOn = reporting === true;
    if (enabled !== reporting) {
      visibility.textContent = enabled ? '' : hidden;
      if (!enabled) { closeMenu(false); if (collector.active || wasOn) stop(wasOn ? 'Bug reporting was turned off for this website.' : undefined); }
    }
    reporting = enabled; editing = edits;
    // The next page load in this tab applies stored edits before the first paint only if editing was on here.
    try { if (edits) sessionStorage.setItem(onKey, '1'); else sessionStorage.removeItem(onKey); } catch {}
    content?.status(); update();
  }
  // A failed check keeps the last answer, so a brief outage neither shows nor hides the icon.
  async function checkReporting() {
    const url = new URL('/api/widget/status', config.service);
    url.search = new URLSearchParams({ projectId: config.projectId, siteId: config.siteId });
    try {
      const response = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15000) });
      if (response.ok) { const status = await response.json(); showReporting(status.reportingEnabled === true, status.contentEditing === true); }
    } catch { /* Retried on the next interval or focus. */ }
  }
  // Collection starts at load so startup errors are kept; a website with reporting off clears them.
  checkReporting();
  setInterval(() => { checkReporting(); check(); }, 60000);
  window.addEventListener('focus', () => { checkReporting(); check(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkReporting(); });
  if (document.documentElement) mountReporterLayer(host, root); else document.addEventListener('DOMContentLoaded', () => mountReporterLayer(host, root), { once: true });
  // Edit mode needs window capture listeners that run before the host's. They do nothing until the edit module is loaded and in Edit mode.
  for (const type of 'pointerdown pointerup mousedown mouseup click dblclick auxclick contextmenu submit keydown keyup keypress beforeinput input paste drop focusout pointermove touchstart touchend'.split(' ')) addEventListener(type, event => content?.handle(event), { capture: true, passive: type[0] === 't' });
  fine.addEventListener?.('change', update);
  // Plain-text edits on this page are applied as soon as the DOM is ready, before the edit module arrives, so old text does not flash.
  const draft = readContent(), here = draft.pages?.[location.origin + location.pathname.replace(/\/+$/, '')];
  let on; try { on = sessionStorage.getItem(onKey); } catch {}
  if (/^(edit|preview)$/.test(draft.mode) && on) {
    document.documentElement.setAttribute('data-bugreporter-editing', draft.mode);
    const covered = new Set(here?.edits?.map(e => e.supersedes?.editId)), run = () => { for (const e of here?.edits || []) { let el; try { el = e.target === 'text' && e.afterHtml == null && !covered.has(e.id) && document.querySelector(e.selector); } catch {} if (el && norm(el.textContent) === e.before) { early.push([e.id, el, [...el.childNodes]]); el.textContent = e.after; } } };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true }); else run();
  }
  if (barMode(draft.mode)) getContent().catch(() => {});
  update(); check();
}
