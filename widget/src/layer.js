// A z-index cannot escape a native dialog's top layer or its inert siblings.
export function mountReporterLayer(host, root) {
  host.setAttribute('popover', 'manual');
  host.style.setProperty('all', 'initial');
  for (const [name, value] of Object.entries({ position: 'fixed', inset: '0', width: 'auto', height: 'auto', margin: '0', padding: '0', border: '0', background: 'transparent', overflow: 'visible', 'pointer-events': 'none', 'z-index': '2147483647' })) host.style.setProperty(name, value, 'important');
  const sheet = document.createElement('style');
  sheet.textContent = ':host::backdrop{background:transparent!important;pointer-events:none!important}';
  root.append(sheet);
  const observed = new WeakSet(), layers = [], suppressedCloses = new WeakMap();
  let queued = false, raise = false;
  const isOpen = element => element.isConnected && (element.matches('dialog:modal') || element.matches('[popover]:popover-open'));
  const enqueue = (reorder = false) => {
    raise ||= reorder;
    if (queued) return;
    queued = true;
    queueMicrotask(sync);
  };
  function watch(tree) {
    if (observed.has(tree)) return;
    observed.add(tree);
    const observer = new MutationObserver(records => {
      let changed = false;
      for (const record of records) {
        if (record.target === host) continue;
        if (record.type === 'childList') {
          for (const node of record.addedNodes) if (node.nodeType === 1 && node !== host) discover(node);
          if (!host.isConnected || layers.some(layer => !layer.isConnected)) changed = true;
        } else changed = true;
      }
      if (changed) enqueue(true);
    });
    observer.observe(tree, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'inert'] });
    tree.addEventListener('beforetoggle', event => {
      if (event.target === host || event.target.getRootNode() === root) return;
      const element = event.target;
      if (event.newState === 'open') {
        const index = layers.indexOf(element);
        if (index >= 0) layers.splice(index, 1);
        layers.push(element);
      }
      enqueue(true);
    }, true);
    tree.addEventListener('toggle', event => { if (event.target !== host) enqueue(true); }, true);
    tree.addEventListener('close', () => enqueue(true), true);
  }
  function discover(node) {
    if (node.matches?.('dialog:modal,[popover]:popover-open') && !layers.includes(node)) { layers.push(node); enqueue(true); }
    if (node.shadowRoot) { watch(node.shadowRoot); discover(node.shadowRoot); }
    for (const element of node.querySelectorAll('*')) {
      if (element === host) continue;
      if (element.matches('dialog:modal,[popover]:popover-open') && !layers.includes(element)) { layers.push(element); enqueue(true); }
      if (element.shadowRoot) { watch(element.shadowRoot); discover(element.shadowRoot); }
    }
  }
  function sync() {
    queued = false;
    const reorder = raise; raise = false;
    for (let i = layers.length - 1; i >= 0; i--) if (!isOpen(layers[i])) layers.splice(i, 1);
    const parent = layers.findLast(element => element.matches('dialog:modal')) || document.fullscreenElement || document.documentElement;
    if (!host.isConnected) parent.append(host);
    const dialogs = [...root.querySelectorAll('dialog[open]')];
    if (dialogs.length) {
      // Keep the current draft and handlers when a late site overlay takes focus.
      if (reorder) {
        const focused = root.activeElement;
        for (const dialog of dialogs) {
          suppressedCloses.set(dialog, (suppressedCloses.get(dialog) || 0) + 1);
          dialog.close(); dialog.showModal();
        }
        if (focused?.isConnected) focused.focus({ preventScroll: true });
      }
      return;
    }
    const focused = root.activeElement;
    if (host.parentNode !== parent) parent.append(host);
    if (typeof host.showPopover === 'function') {
      if (reorder && host.matches(':popover-open')) host.hidePopover();
      if (!host.matches(':popover-open')) host.showPopover();
    }
    if (focused?.isConnected) focused.focus({ preventScroll: true });
  }
  root.addEventListener('close', event => {
    const count = suppressedCloses.get(event.target) || 0;
    if (count) { suppressedCloses.set(event.target, count - 1); event.stopImmediatePropagation(); }
    else enqueue();
  }, true);
  // Site focus traps run during document capture, before shadow-root handlers.
  // Deliver reporter focus/keys inside the shadow tree before they reach those
  // traps. Keep the original key's browser default unless our handler cancels it.
  // Only trusted events: Firefox lets the copy dispatched on an input or textarea reach window again.
  for (const type of ['focusin', 'keydown', 'keyup']) window.addEventListener(type, event => {
    if (!event.isTrusted || !event.composedPath().includes(host)) return;
    const target = root.activeElement;
    if (!target) return;
    event.stopImmediatePropagation();
    const options = { bubbles: true, composed: false, cancelable: event.cancelable };
    const internal = type === 'focusin'
      ? new FocusEvent(type, { ...options, relatedTarget: event.relatedTarget })
      : new KeyboardEvent(type, { ...options, key: event.key, code: event.code, location: event.location, repeat: event.repeat, isComposing: event.isComposing, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, keyCode: event.keyCode, charCode: event.charCode });
    if (!target.dispatchEvent(internal)) event.preventDefault();
  }, true);
  // Prevent site bubble handlers from treating reporter input as application input.
  for (const type of ['click', 'dblclick', 'contextmenu', 'pointerdown', 'pointerup', 'pointermove', 'keydown', 'keyup', 'input', 'change', 'submit', 'focusin']) root.addEventListener(type, event => event.stopPropagation());
  document.addEventListener('fullscreenchange', () => enqueue(true));
  watch(document); discover(document); sync();
}
