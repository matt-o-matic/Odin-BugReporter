import style from './style.js';
import { icon, iconButtonContent } from '../../shared/icons.js';
import { ACCEPTED, LIMIT_TEXT, fileSize, attachmentProblem, readAttachment } from '../../shared/attachments.js';
import { mountDescription, sanitizeDescription, plainDescriptionHtml } from './description.js';
import { bounds, move, resize, clone, imagePoint, arrowPath, History } from './geometry.js';
import { flatten, textMetrics, newTextLayout } from './render.js';
import { device, imageFile, renderPage, toPng } from './capture.js';

// Page edits (content.js) load this module at runtime for its dialogs and page renders, sharing one instance.
export { renderPage, toPng, device };

const esc = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
let draft = null, editor = null;
function trapFocus(d) {
  d.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const focusable = [...d.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[contenteditable],[tabindex]:not([tabindex="-1"]),summary')].filter(el => el.getClientRects().length);
    const first = focusable[0], last = focusable.at(-1), active = d.getRootNode().activeElement;
    if (!first) { event.preventDefault(); d.focus(); return; }
    if ((event.shiftKey && (active === first || !d.contains(active))) || (!event.shiftKey && (active === last || !d.contains(active)))) {
      event.preventDefault(); (event.shiftKey ? last : first).focus();
    }
  });
}
const placed = new Set();
// Lay each dialog out in a frame the size of the visible area at scale 1, then scale the frame onto the visual viewport.
// When the host page is pinch-zoomed the dialog still appears at normal size; at scale 1 the frame follows the on-screen keyboard.
function place(d) {
  const v = window.visualViewport; if (!v || !d.isConnected) return;
  const s = v.scale, w = v.width * s, h = v.height * s, style = d.style, html = document.documentElement;
  // With the whole viewport visible at scale 1, the stylesheet's viewport units apply directly and follow window resizes.
  if (Math.abs(s - 1) < .01 && !v.offsetLeft && !v.offsetTop && v.width >= html.clientWidth - 1 && v.height >= html.clientHeight - 1) { for (const name of ['--frame-w', '--frame-h', 'inset', 'transform', 'transform-origin']) style.removeProperty(name); return; }
  style.setProperty('--frame-w', `${w}px`); style.setProperty('--frame-h', `${h}px`);
  style.inset = `${v.offsetTop}px calc(100% - ${v.offsetLeft + w}px) calc(100% - ${v.offsetTop + h}px) ${v.offsetLeft}px`;
  if (Math.abs(s - 1) < .01) { style.transform = style.transformOrigin = ''; return; }
  const c = getComputedStyle(d);
  style.transformOrigin = `${-parseFloat(c.marginLeft)}px ${-parseFloat(c.marginTop)}px`; style.transform = `scale(${1 / s})`;
}
function placeAll(root) {
  for (const d of placed) place(d);
  const active = root.activeElement;
  // Text annotations are typed at the end, so show their bottom edge.
  if (active?.matches('[contenteditable],input,textarea') && [...placed].some(d => d.contains(active))) requestAnimationFrame(() => active.scrollIntoView({ block: active.classList.contains('text-mark') ? 'end' : 'nearest', inline: 'nearest' }));
}
function track(d) {
  placed.add(d); place(d);
  const observer = new ResizeObserver(() => place(d)); observer.observe(d);
  d.addEventListener('close', () => { placed.delete(d); observer.disconnect(); }, { once: true });
}
function prepare(context) {
  if (context.root.querySelector('[data-editor-style]')) return;
  const s = document.createElement('style'); s.dataset.editorStyle = ''; s.textContent = style; context.root.append(s);
  const update = () => placeAll(context.root);
  window.visualViewport?.addEventListener('resize', update); window.visualViewport?.addEventListener('scroll', update); addEventListener('resize', update);
  // Safari zooms the page on pinch despite touch-action; its gesture events can be cancelled.
  for (const type of ['gesturestart', 'gesturechange']) context.root.addEventListener(type, e => { if (e.target.closest?.('dialog')) e.preventDefault(); });
}
export function dialog(context, title, body, actions, className = 'simple') {
  prepare(context);
  const previous = context.root.activeElement;
  const d = document.createElement('dialog'); d.className = className;
  d.setAttribute('aria-label', title);
  d.innerHTML = `<header><h2>${esc(title)}</h2><button data-close aria-label="Close ${esc(title)}">${icon('close')}</button></header><div class="body">${body}</div><footer></footer>`;
  const close = () => d.close(); d.querySelector('[data-close]').onclick = close;
  for (const action of actions) { const b = document.createElement('button'); b.textContent = action.label; b.className = action.primary ? 'primary' : ''; b.onclick = () => action.run(d, b); d.querySelector('footer').append(b); }
  d.addEventListener('close', () => { d.remove(); if (previous?.isConnected) previous.focus(); });
  trapFocus(d); context.root.append(d); d.showModal(); track(d); return d;
}
export function errorIn(d, message) { let e = d.querySelector('.error'); if (!e) { e = document.createElement('div'); e.className = 'error'; e.setAttribute('role', 'alert'); d.querySelector('.body, .editor-body').prepend(e); } e.textContent = message; }
export function clearDraft(context) {
  draft = null; editor = null;
  for (const d of context.root.querySelectorAll('dialog')) d.close();
}
export async function openSession(context) {
  if (context.enabled) {
    dialog(context, 'Reporting session', '<p>Reporting is active in this tab. Reload to collect startup errors. Existing logs reset on reload.</p>', [
      { label: 'End reporting', run(d) { context.stop('Reporting ended. No further logs will be collected.'); context.collector.clear(); d.close(); } },
      { label: 'Reload this tab', run() { location.reload(); } },
      { label: 'Sign out', run(d) { d.close(); context.signOut(); } },
      { label: 'Continue', primary: true, run(d) { d.close(); } }
    ]); return;
  }
  const d = dialog(context, 'Enable bug reporting', '<p>During this session, reports include a screenshot and recent application console calls and page errors. Captured content is sent as-is when you submit.</p><p class="muted">Only this tab collects logs after you enable reporting. Reload after enabling to include startup errors.</p>', [{ label: context.valid() ? 'Enable reporting' : 'Connect and enable', primary: true, async run(d, button) { button.disabled = true; try { await context.enable(); d.close(); } catch (e) { errorIn(d, e.message); button.disabled = false; } } }]);
  if (context.valid()) { const b = document.createElement('button'); b.textContent = 'Sign out'; b.onclick = () => { d.close(); context.signOut(); }; d.querySelector('footer').append(b); }
  return d;
}
// Reporting itself needs a secure context (crypto.randomUUID, sign-in handoff); tab capture also needs desktop Chrome or Edge.
export function supported() { return window.isSecureContext; }
export function tabCapture() { return /(?:Chrome|Edg)\//.test(navigator.userAgent) && !/(?:Android|Mobile|OPR\/)/.test(navigator.userAgent) && !(/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) && Boolean(navigator.mediaDevices?.getDisplayMedia) && window.isSecureContext; }
const coarse = () => matchMedia('(pointer: coarse)').matches;
function newDraft(context, image, capture, capturedAt, snapshot) {
  return { clientReportId: crypto.randomUUID(), siteId: context.config.siteId, capturedAt, originalScreenshot: image.url, width: image.width, height: image.height, annotations: [], description: '', ...snapshot, environment: { pageUrl: location.href, appVersion: context.config.appVersion, viewport: { width: innerWidth, height: innerHeight }, userAgent: navigator.userAgent, capture, device: device(), ...(context.contentShown?.() ? { contentEdits: context.contentShown() } : {}) } };
}
function opened(context, report) { draft = report; context.activity('capture').catch(e => context.say(e.message)); editor = new Editor(context, draft); }
export async function capture(context, replace = false) {
  prepare(context);
  if (draft && !replace) { dialog(context, 'Unsent report', '<p>Your previous draft is still available.</p>', [{ label: 'Replace with new capture', run(d) { d.close(); capture(context, true).catch(e => context.say(e.message)); } }, { label: 'Resume draft', primary: true, run(d) { d.close(); editor = new Editor(context, draft); } }]); return; }
  if (!supported()) { dialog(context, 'Browser not supported', '<p>Bug reporting works only on secure (HTTPS) websites.</p>', [{ label: 'Close', run(d) { d.close(); } }]); return; }
  if (!tabCapture()) { chooseSource(context); return; }
  let stream;
  const visibility = context.host.style.visibility;
  context.host.style.visibility = 'hidden';
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include', surfaceSwitching: 'exclude' });
    const track = stream.getVideoTracks()[0];
    if (track.getSettings().displaySurface !== 'browser') throw new Error('Select a browser tab. Window and screen captures are not supported. Click the reporter to try again.');
    const video = document.createElement('video'); video.muted = true; video.srcObject = stream; await video.play();
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('The browser did not provide a capture frame. Please retry.')), 10000); video.requestVideoFrameCallback(() => { clearTimeout(timer); resolve(); }); });
    const canvas = document.createElement('canvas'); canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    if (!canvas.width || !canvas.height) throw new Error('The selected tab has no image to capture. Please retry.');
    canvas.getContext('2d').drawImage(video, 0, 0);
    const capturedAt = new Date().toISOString(), snapshot = context.collector.snapshot();
    draft = newDraft(context, { url: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }, 'tab', capturedAt, snapshot);
    video.srcObject = null;
    context.activity('capture').catch(e => context.say(e.message));
  } catch (error) { context.say(error.name === 'NotAllowedError' ? 'Capture was canceled or permission was denied. Nothing was sent. Click the icon to retry.' : error.message); return; }
  finally { stream?.getTracks().forEach(track => track.stop()); context.host.style.visibility = visibility; }
  editor = new Editor(context, draft);
}
// Browsers without tab capture: render the page from the DOM, or use an image the tester chooses.
function chooseSource(context) {
  const d = dialog(context, 'Add a screenshot', `<p>Capture this page copies what is on screen now. Embedded frames, video, and some images can come out blank.</p><p class="muted">For an exact copy, take a screenshot with your device first, then choose Use a screenshot.</p><p class="capture-status" role="status" aria-live="polite"></p><input type="file" accept="image/*" data-screenshot hidden>`, [
    { label: 'Use a screenshot', run(d) { d.querySelector('[data-screenshot]').click(); } },
    { label: 'Capture this page', primary: true, run: d => source(d, 'Capturing this page…', async () => {
      const capturedAt = new Date().toISOString(), snapshot = context.collector.snapshot();
      try { return newDraft(context, await renderPage(node => node === context.host || node.hasAttribute?.('data-bugreporter')), 'page', capturedAt, snapshot); }
      catch (e) { throw new Error(`This page could not be captured. ${e.name === 'SecurityError' ? 'The browser blocked reading the rendered image.' : e.message} Use a screenshot instead.`); }
    }) }
  ]);
  const input = d.querySelector('[data-screenshot]');
  input.onchange = () => {
    const file = input.files[0]; input.value = ''; if (!file) return;
    const capturedAt = new Date().toISOString(), snapshot = context.collector.snapshot();
    source(d, 'Preparing your screenshot…', async () => newDraft(context, await imageFile(file), 'image', capturedAt, snapshot));
  };
  async function source(d, message, make) {
    const buttons = [...d.querySelectorAll('footer button')], status = d.querySelector('.capture-status');
    d.querySelector('.error')?.remove(); buttons.forEach(b => b.disabled = true); status.textContent = message; d.setAttribute('aria-busy', 'true');
    try { const report = await make(); if (!d.open) return; d.close(); opened(context, report); }
    catch (e) { if (!d.open) return; errorIn(d, e.message); buttons.forEach(b => b.disabled = false); status.textContent = ''; d.removeAttribute('aria-busy'); buttons[0].focus(); }
  }
}

export class Editor {
  constructor(context, report) {
    prepare(context);
    this.context = context; this.draft = report; this.history = new History(); this.selected = null; this.tool = 'select'; this.expanded = false; this.writing = false; this.zoom = 1; this.lastActivity = 0;
    this.d = document.createElement('dialog'); this.d.setAttribute('aria-label', 'Bug report editor');
    this.d.addEventListener('close', () => { this.observer?.disconnect(); this.descriptionEditor?.destroy(); this.d.remove(); context.root.querySelector('.launcher')?.focus(); });
    this.d.addEventListener('keydown', e => this.keydown(e));
    trapFocus(this.d); context.root.append(this.d); this.render(); this.d.showModal(); track(this.d); this.layout();
  }
  activity() { if (Date.now() - this.lastActivity < 30000) return; this.lastActivity = Date.now(); this.context.activity('edit').catch(e => this.context.say(e.message)); }
  render() {
    this.observer?.disconnect(); this.descriptionEditor?.destroy(); this.d.className = `editor${this.expanded || this.writing ? ' expanded' : ''}${this.writing ? ' writing' : ''}`;
    this.d.innerHTML = `<header><h2>${this.writing ? 'Describe the issue' : this.expanded ? 'Annotate screenshot' : 'Report a bug'}</h2><button data-close aria-label="Close report and keep draft">${icon('close')}</button></header><div class="editor-body"><section class="evidence">${this.expanded ? `<div class="tools">${['select', 'arrow', 'highlight', 'pen', 'text'].map(tool => `<button class="icon-button" data-tool="${tool}" aria-label="${tool[0].toUpperCase() + tool.slice(1)}" aria-pressed="${tool === this.tool}">${iconButtonContent(tool, tool[0].toUpperCase() + tool.slice(1))}</button>`).join('')}<button class="icon-button" data-undo aria-label="Undo">${iconButtonContent('undo', 'Undo')}</button><button class="icon-button" data-redo aria-label="Redo">${iconButtonContent('redo', 'Redo')}</button><button class="icon-button" data-delete aria-label="Delete">${iconButtonContent('trash', 'Delete')}</button><label>Zoom <select data-zoom aria-label="Zoom"><option value="1">Fit</option><option value="1.5">150%</option><option value="2">200%</option></select></label></div><div class="workspace"><div class="viewport"><div class="scene"><img class="base" alt="Captured page"><div class="marks"></div><div class="texts"></div><div class="handles"></div></div></div></div><div class="selection"><label>Selected annotation <select data-selection aria-label="Selected annotation"><option value="">None</option></select></label></div><p class="hint">${coarse() ? 'Drag with a finger to draw. After each mark, the editor returns to Select. Tap a mark to select it, then drag it or its handles. Tap text to type. Pinch to zoom; drag empty space to scroll.' : 'Drag to draw. After each mark, the editor returns to Select. Select a mark to move or resize it. Click text to type. Arrow keys move the selection; Delete removes it. Shift + arrows resize non-arrow marks.'}</p>` : `<button class="preview" aria-label="Expand screenshot to annotate"><img alt="Screenshot with annotations"></button><p class="hint">${coarse() ? 'Tap' : 'Click'} the screenshot to add or edit annotations.</p>`}</section><aside><div class="description-heading"><span class="field">What went wrong?</span><button class="icon-button" data-writing aria-label="${this.writing ? 'Back to report' : 'Expand writing area'}" aria-expanded="${this.writing}">${iconButtonContent(this.writing ? 'collapse' : 'expand', this.writing ? 'Back to report' : 'Expand writing area')}</button></div><div class="description-editor"><div class="format-tools" role="group" aria-label="Text formatting"><button class="icon-button" data-format="bold" aria-label="Bold" aria-pressed="false">${iconButtonContent('bold', 'Bold')}</button><button class="icon-button" data-format="italic" aria-label="Italic" aria-pressed="false">${iconButtonContent('italic', 'Italic')}</button><button class="icon-button" data-format="bulletList" aria-label="Bullets" aria-pressed="false">${iconButtonContent('bullets', 'Bullets')}</button><button class="icon-button" data-format="orderedList" aria-label="Numbered" aria-pressed="false">${iconButtonContent('numbered', 'Numbered')}</button></div><div data-description-mount></div></div><p class="description-limit muted" role="status"></p>${this.attachmentsHtml()}<details><summary>Captured console · ${this.draft.logs.length} entries</summary><p class="muted">${this.completeness()}</p><p class="muted">Application calls and page errors collected after reporting was enabled. This is not the complete DevTools transcript.</p><pre class="logs"></pre></details>${this.trailHtml()}</aside></div><footer><button data-back>${this.expanded || this.writing ? 'Back to report' : 'Cancel report'}</button><button class="primary" data-review>Review report</button></footer>`;
    this.d.querySelector('[data-close]').onclick = () => this.d.close();
    this.d.querySelector('[data-back]').onclick = () => { if (this.writing) this.toggleWriting(); else if (this.expanded) { this.expanded = false; this.render(); this.d.querySelector('.preview').focus(); } else this.cancel(); };
    this.d.querySelector('[data-review]').onclick = () => this.review();
    this.descriptionEditor = mountDescription(this.d.querySelector('[data-description-mount]'), this.d.querySelector('.format-tools'), this.draft, () => { this.activity(); this.descriptionLimit(); });
    this.d.querySelector('[data-writing]').onclick = () => this.toggleWriting();
    this.descriptionLimit();
    this.bindAttachments();
    this.d.querySelector('.logs').textContent = this.draft.logs.map(log => JSON.stringify(log)).join('\n');
    if (this.expanded) {
      this.scene = this.d.querySelector('.scene'); this.svg = this.d.querySelector('.marks');
      this.d.querySelector('.base').src = this.draft.originalScreenshot;
      this.d.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => { this.tool = b.dataset.tool; this.draw(); });
      this.d.querySelector('[data-undo]').onclick = () => { this.draft.annotations = this.history.undo(this.draft.annotations); this.selected = null; this.draw(); };
      this.d.querySelector('[data-redo]').onclick = () => { this.draft.annotations = this.history.redo(this.draft.annotations); this.selected = null; this.draw(); };
      this.d.querySelector('[data-delete]').onclick = () => this.remove();
      this.d.querySelector('[data-selection]').onchange = e => { this.selected = e.target.value || null; this.tool = 'select'; this.draw(); this.scene.focus(); };
      this.zoomLabel();
      this.d.querySelector('[data-zoom]').onchange = e => { this.zoom = Number(e.target.value); this.layout(); this.zoomLabel(); };
      this.scene.tabIndex = 0; this.scene.setAttribute('role', 'group'); this.scene.setAttribute('aria-label', 'Screenshot annotation canvas');
      // The workspace, padding included, receives every pointer so two fingers anywhere on it pinch the screenshot.
      this.workspace = this.d.querySelector('.workspace'); this.pointers = new Map(); this.pinch = this.press = this.pan = this.drag = null;
      this.workspace.onpointerdown = e => this.pointerDown(e);
      this.workspace.onpointermove = e => this.pointerMove(e);
      this.workspace.onpointerup = e => this.pointerUp(e);
      this.workspace.onpointercancel = e => this.pointerUp(e, true);
      this.workspace.onwheel = e => { if (!e.ctrlKey) return; e.preventDefault(); this.zoomTo(this.zoom * Math.exp(-e.deltaY / 100), this.imageAt(e.clientX, e.clientY), e.clientX, e.clientY); };
      this.observer = new ResizeObserver(() => this.layout(true)); this.observer.observe(this.workspace);
      this.layout();
    } else { this.d.querySelector('.preview').onclick = () => { this.expanded = true; this.render(); this.scene.focus(); }; this.updatePreview(); }
  }
  toggleWriting() {
    this.writing = !this.writing;
    this.d.classList.toggle('writing', this.writing);
    this.d.classList.toggle('expanded', this.writing || this.expanded);
    this.d.querySelector('h2').textContent = this.writing ? 'Describe the issue' : this.expanded ? 'Annotate screenshot' : 'Report a bug';
    const writingButton = this.d.querySelector('[data-writing]');
    const writingLabel = this.writing ? 'Back to report' : 'Expand writing area';
    writingButton.setAttribute('aria-label', writingLabel); writingButton.setAttribute('aria-expanded', String(this.writing));
    writingButton.innerHTML = iconButtonContent(this.writing ? 'collapse' : 'expand', writingLabel);
    this.d.querySelector('[data-back]').textContent = this.writing || this.expanded ? 'Back to report' : 'Cancel report';
    if (!this.writing) this.layout();
    if (this.writing) this.descriptionEditor.commands.focus('end');
    else this.d.querySelector('[data-writing]').focus();
  }
  descriptionLimit() {
    const over = this.draft.description.length > 20000 || (this.draft.descriptionHtml || '').length > 60000;
    const status = this.d.querySelector('.description-limit');
    status.textContent = over ? 'Description is too long. Use at most 20,000 characters with less formatting before sending. Your draft is kept.' : '';
    status.classList.toggle('error', over);
    return over;
  }
  attachmentsHtml() {
    const files = this.draft.attachments || [], total = files.reduce((sum, item) => sum + item.size, 0);
    return `<section class="attachments" aria-label="Attachments"><div class="attachment-heading"><span class="field">Attachments <span class="muted">(optional)</span></span><button type="button" data-attach>${icon('attach')}Add files</button><input type="file" data-files multiple accept="${ACCEPTED}" hidden></div>${files.length ? `<ul class="attachment-list">${files.map((item, index) => `<li>${icon(item.type.startsWith('image/') ? 'image' : 'file')}<span class="attachment-name" title="${esc(item.name)}">${esc(item.name)}</span><span class="muted">${fileSize(item.size)}</span><button type="button" class="icon-button" data-remove-attachment="${index}" aria-label="Remove ${esc(item.name)}">${iconButtonContent('close', 'Remove')}</button></li>`).join('')}</ul>` : ''}<p class="muted attachment-total" role="status">${files.length ? `${files.length} ${files.length === 1 ? 'file' : 'files'} · ${fileSize(total)} of ${LIMIT_TEXT}` : `PDF, Word, Excel, PowerPoint, or image files. Less than ${LIMIT_TEXT} combined.`}</p></section>`;
  }
  bindAttachments() {
    const input = this.d.querySelector('[data-files]');
    this.d.querySelector('[data-attach]').onclick = () => input.click();
    // Clear the input so choosing the same file again, after removing it, still fires change.
    input.onchange = () => { const files = [...input.files]; input.value = ''; this.addFiles(files); };
    this.d.querySelectorAll('[data-remove-attachment]').forEach(button => button.onclick = () => { this.draft.attachments.splice(Number(button.dataset.removeAttachment), 1); this.refreshAttachments(); this.d.querySelector('[data-attach]').focus(); });
  }
  refreshAttachments() { const section = this.d.querySelector('.attachments'); section.outerHTML = this.attachmentsHtml(); this.bindAttachments(); }
  async addFiles(files) {
    const current = this.draft.attachments || [], problem = attachmentProblem(current, files);
    if (problem) { errorIn(this.d, problem); return; }
    try {
      this.draft.attachments = [...current, ...await Promise.all(files.map(readAttachment))];
      this.d.querySelector('.error')?.remove();
      this.refreshAttachments(); this.activity();
    } catch (e) { errorIn(this.d, e.message); }
  }
  // Pages this tab visited on the website while reporting was on, newest last.
  trailHtml() {
    const pages = this.draft.trail || [], dropped = this.draft.completeness?.droppedPages || 0;
    if (!pages.length) return '';
    const labels = { start: 'Reporting started', load: 'Opened', reload: 'Reloaded', back_forward: 'Back or forward', push: 'Went to', replace: 'Address changed', pop: 'Back or forward', hash: 'In-page link' };
    return `<details><summary>Pages visited · ${pages.length}</summary>${dropped ? `<p class="muted">${dropped} earlier ${dropped === 1 ? 'page was' : 'pages were'} dropped.</p>` : ''}<ol class="trail">${pages.map(p => `<li><span class="muted">${esc(new Date(p.at).toLocaleTimeString())} · ${esc(labels[p.type] || 'Visited')}</span><span class="trail-url">${esc(p.url)}</span></li>`).join('')}</ol></details>`;
  }
  completeness() { const c = this.draft.completeness; return `${(c.bytes / 1024).toFixed(1)} KiB · ${c.droppedEntries} dropped entries · ${c.shortenedValues} shortened values. Limit: 5,000 entries or 5 MiB.`; }
  async updatePreview() { const img = this.d.querySelector('.preview img'); if (img) img.src = await flatten(this.draft); }
  layout(resized = false) {
    if (!this.expanded || this.writing) return;
    // Fit shows the whole screenshot. Use the height limit, not the content height, so fitting cannot feed back into the size.
    const workspace = this.d.querySelector('.workspace'), limit = parseFloat(getComputedStyle(workspace).maxHeight);
    // An on-screen keyboard only shortens the workspace; keep the scale so the text being typed does not shrink.
    if (resized && this.layoutScene === this.scene && workspace.clientWidth === this.layoutWidth && this.d.querySelector('.text-mark:focus')) return;
    this.layoutWidth = workspace.clientWidth;
    const width = Math.max(160, workspace.clientWidth - 34), height = Math.max(120, (Number.isFinite(limit) ? limit - 2 : workspace.clientHeight) - 34);
    const nextScale = Math.min(1, width / this.draft.width, height / this.draft.height) * this.zoom;
    if (this.layoutScene === this.scene && Math.abs(nextScale - this.scale) < .00001) return;
    this.layoutScene = this.scene; this.scale = nextScale;
    this.scene.style.width = `${this.draft.width}px`; this.scene.style.height = `${this.draft.height}px`; this.scene.style.transform = `scale(${this.scale})`;
    const viewport = this.d.querySelector('.viewport'); viewport.style.width = `${this.draft.width * this.scale}px`; viewport.style.height = `${this.draft.height * this.scale}px`;
    this.draw();
  }
  draw() {
    if (!this.expanded) return;
    this.d.querySelectorAll('[data-tool]').forEach(button => button.setAttribute('aria-pressed', button.dataset.tool === this.tool));
    const marks = this.draft.annotations;
    this.svg.innerHTML = marks.map((m, index) => {
      if (m.type === 'text') return '';
      const a = `data-id="${m.id}" style="pointer-events:all;cursor:move"`;
      let shape;
      if (m.type === 'arrow') shape = `<g ${a}><path d="${arrowPath(m)}" fill="none" stroke="transparent" stroke-width="${20 / this.scale}"/><path d="${arrowPath(m)}" fill="none" stroke="#dd6025" stroke-width="4" stroke-linecap="round"/></g>`;
      else if (m.type === 'highlight') shape = `<rect ${a} x="${m.x}" y="${m.y}" width="${m.w}" height="${m.h}" fill="#facc1566" stroke="#b68a00" stroke-width="2"/>`;
      else shape = `<g ${a}><polyline points="${m.points.map(p => `${p.x},${p.y}`).join(' ')}" fill="none" stroke="transparent" stroke-width="${20 / this.scale}"/><polyline points="${m.points.map(p => `${p.x},${p.y}`).join(' ')}" fill="none" stroke="#dd6025" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></g>`;
      return `<svg viewBox="0 0 ${this.draft.width} ${this.draft.height}" style="position:absolute;inset:0;width:100%;height:100%;z-index:${index + 1};pointer-events:none">${shape}</svg>`;
    }).join('');
    // Keep each editable node through layout changes so selection and IME input survive.
    const texts = this.d.querySelector('.texts'), textMarks = marks.filter(m => m.type === 'text');
    for (const node of [...texts.children]) if (!textMarks.some(m => m.id === node.dataset.id)) node.remove();
    for (const m of textMarks) {
      let el = texts.querySelector(`[data-id="${m.id}"]`);
      if (!el) {
        el = document.createElement('div'); el.dataset.id = m.id; el.dataset.placeholder = 'Type here'; el.contentEditable = 'plaintext-only'; el.setAttribute('role', 'textbox'); el.setAttribute('aria-label', 'Text annotation'); el.setAttribute('aria-multiline', 'true');
        el.textContent = m.text;
        el.onfocus = () => { this.selected = el.dataset.id; this.textBefore = clone(this.draft.annotations); this.draw(); };
        el.oninput = () => { const mark = this.draft.annotations.find(mark => mark.id === el.dataset.id); if (mark) { mark.text = el.innerText; this.grow(el, mark); } this.activity(); };
        el.onblur = () => {
          // An empty box left behind by a stray tap is removed, and so is the history step that created it.
          const mark = this.draft.annotations.find(mark => mark.id === el.dataset.id);
          if (mark && !mark.text.trim()) { this.draft.annotations = this.draft.annotations.filter(m => m !== mark); if (this.selected === mark.id) this.selected = null; if (JSON.stringify(this.history.past.at(-1)) === JSON.stringify(this.draft.annotations)) { this.history.past.pop(); this.textBefore = null; } }
          if (this.textBefore) this.history.commit(this.textBefore, this.draft.annotations); this.textBefore = null; this.draw(); this.layout();
        };
        texts.append(el);
      }
      el.className = `text-mark${this.selected === m.id ? ' selected' : ''}`;
      const typography = textMetrics(m);
      el.style.cssText = `left:${m.x}px;top:${m.y}px;width:${m.w}px;height:${m.h}px;font-size:${typography.fontSize}px;line-height:${typography.lineHeight}px;padding:${Math.max(0, typography.padding - 2)}px;z-index:${marks.indexOf(m) + 1}`;
      el.style.pointerEvents = this.tool === 'select' ? 'auto' : 'none';
      if (this.context.root.activeElement !== el && el.innerText !== m.text) el.textContent = m.text;
    }
    const handles = this.d.querySelector('.handles'); handles.replaceChildren();
    const selected = marks.find(m => m.id === this.selected);
    if (selected) {
      const b = bounds(selected), size = 44 / this.scale;
      const addHandle = (x, y, action, label, text = '') => { const h = document.createElement('button'); h.className = `handle ${action === 'resize' ? 'resize' : ''} ${text ? 'text-handle' : ''}`; h.dataset.handle = action; h.setAttribute('aria-label', label); h.textContent = ""; h.style.cssText = `left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px;font-size:${12 / this.scale}px;--grip-size:${10 / this.scale}px;--grip-border:${2 / this.scale}px;--text-grip-size:${20 / this.scale}px`; h.onkeydown = e => this.handleKey(e, action); handles.append(h); };
      if (selected.type === 'arrow') { addHandle(selected.x, selected.y, 'start', 'Move arrow start'); addHandle(selected.x2, selected.y2, 'end', 'Move arrow end'); }
      else { addHandle(b.x + b.w, b.y + b.h, 'resize', 'Resize selected annotation'); if (selected.type === 'text') addHandle(b.x, b.y, 'move', 'Move text annotation', '↔'); }
    }
    this.d.querySelector('[data-undo]').disabled = !this.history.past.length;
    this.d.querySelector('[data-redo]').disabled = !this.history.future.length;
    this.d.querySelector('[data-delete]').disabled = !selected;
    const select = this.d.querySelector('[data-selection]'); select.innerHTML = '<option value="">None</option>' + marks.map((m, i) => `<option value="${m.id}">${i + 1}. ${m.type}</option>`).join(''); select.value = this.selected || '';
  }
  point(e) { return imagePoint(this.scene.getBoundingClientRect(), this.draft.width, this.draft.height, e.clientX, e.clientY); }
  imageAt(x, y) { const r = this.scene.getBoundingClientRect(); return { x: (x - r.left) / r.width * this.draft.width, y: (y - r.top) / r.height * this.draft.height }; }
  // Workspace pixels per client pixel; differs from 1 while the dialog is scaled onto a zoomed page.
  ratio() { return this.workspace.offsetWidth / this.workspace.getBoundingClientRect().width || 1; }
  zoomLabel() {
    const select = this.d.querySelector('[data-zoom]'), preset = ['1', '1.5', '2'].find(value => Math.abs(value - this.zoom) < .01);
    select.querySelector('[data-custom]')?.remove();
    if (preset) { select.value = preset; return; }
    const option = new Option(`${Math.round(this.zoom * 100)}%`, String(this.zoom)); option.dataset.custom = '';
    select.insertBefore(option, [...select.options].find(o => Number(o.value) > this.zoom) || null); select.value = option.value;
  }
  // Zoom relative to Fit, keeping the image point `anchor` under client point (x, y).
  zoomTo(zoom, anchor, x, y) {
    this.zoom = Math.min(4, Math.max(1, zoom)); this.layout(); this.zoomLabel();
    const r = this.scene.getBoundingClientRect(), k = this.ratio();
    this.workspace.scrollLeft += (r.left + anchor.x / this.draft.width * r.width - x) * k; this.workspace.scrollTop += (r.top + anchor.y / this.draft.height * r.height - y) * k;
  }
  startPinch() {
    // A second finger turns the gesture into a pinch; undo whatever the first finger started.
    if (this.drag) { this.draft.annotations = this.drag.before; if (!this.draft.annotations.some(m => m.id === this.selected)) this.selected = null; }
    this.drag = this.pan = this.press = null;
    for (const id of this.pointers.keys()) try { this.workspace.setPointerCapture(id); } catch {}
    const [a, b] = [...this.pointers.values()], x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
    this.pinch = { distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), zoom: this.zoom, anchor: this.imageAt(x, y) };
    this.draw();
  }
  pointerDown(e) {
    const touch = e.pointerType !== 'mouse', text = e.target.closest('[contenteditable]'), editing = text && this.context.root.activeElement === text;
    const capture = () => { try { this.workspace.setPointerCapture(e.pointerId); } catch {} };
    // Capture every tracked touch so its pointerup always arrives and the finger count stays right.
    if (touch && !editing) { this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); capture(); }
    if (this.pointers.size === 2 && !this.pinch) { e.preventDefault(); this.startPinch(); return; }
    if (this.pinch || this.pointers.size > 2 || e.button !== 0 || !e.isPrimary || this.drag || this.pan || this.press || editing) return;
    // Padding around the screenshot scrolls by touch; a mouse keeps the native scrollbars.
    if (!this.scene.contains(e.target)) { if (touch) { e.preventDefault(); this.startPan(e); capture(); } return; }
    // A text box that is not being edited moves when dragged and starts editing on a tap.
    if (text) { e.preventDefault(); this.selected = text.dataset.id; this.press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, start: this.point(e), before: clone(this.draft.annotations), id: text.dataset.id }; capture(); this.draw(); return; }
    const p = this.point(e), before = clone(this.draft.annotations), handle = e.target.closest('[data-handle]'), hit = e.target.closest('[data-id]');
    let mark, action;
    if (handle) { mark = this.draft.annotations.find(m => m.id === this.selected); action = handle.dataset.handle; }
    else if (this.tool === 'select') { this.selected = hit?.dataset.id || null; mark = this.draft.annotations.find(m => m.id === this.selected); action = 'move'; }
    else {
      mark = { id: crypto.randomUUID(), type: this.tool, x: p.x, y: p.y };
      if (this.tool === 'arrow') Object.assign(mark, { x2: p.x, y2: p.y, headSize: 28 / (this.scale / this.zoom) });
      if (this.tool === 'highlight') Object.assign(mark, { w: 1, h: 1 });
      if (this.tool === 'pen') mark.points = [p];
      if (this.tool === 'text') this.textLayout(mark, p);
      this.draft.annotations.push(mark); this.selected = mark.id; action = 'draw';
      // Cancel the compatibility mousedown so a tap cannot land on the new box's move handle and take focus.
      if (this.tool === 'text') { e.preventDefault(); this.history.commit(before, this.draft.annotations); this.tool = 'select'; this.draw(); this.d.querySelector(`[contenteditable][data-id="${mark.id}"]`).focus(); return; }
    }
    // Select on empty canvas pans, because the scene blocks native touch scrolling.
    if (!mark) { e.preventDefault(); this.startPan(e); capture(); this.draw(); return; }
    e.preventDefault(); this.scene.focus(); capture(); this.drag = { before, start: p, original: clone(mark), id: mark.id, action, pointer: e.pointerId }; this.draw();
  }
  startPan(e) { this.scene.focus({ preventScroll: true }); this.pan = { pointer: e.pointerId, x: e.clientX, y: e.clientY, left: this.workspace.scrollLeft, top: this.workspace.scrollTop }; }
  // Narrow workspaces get a one-line box about 60% of the visible screenshot wide, shifted left to fit; it grows as text is typed.
  textLayout(mark, p) {
    const fit = this.scale / this.zoom;
    Object.assign(mark, newTextLayout(fit, this.draft.width - p.x, this.draft.height - p.y), { text: '' });
    if (this.workspace.clientWidth >= 600) return;
    const w = Math.min(this.draft.width, Math.max(120, Math.min(180, this.draft.width * fit * .6)) / fit);
    Object.assign(mark, { fontSize: 16 / fit, lineHeight: 22 / fit, padding: 6 / fit, x: Math.max(0, Math.min(p.x, this.draft.width - w)), w, h: Math.max(1, Math.min(this.draft.height - p.y, 38 / fit)) });
  }
  // Redraw after growing so the resize handle follows the bottom edge; draw() keeps the focused node and caret.
  grow(el, mark) { const needed = el.scrollHeight + 4; if (needed > mark.h + .5) { mark.h = Math.min(needed, this.draft.height - mark.y); this.draw(); } }
  pointerMove(e) {
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pinch) {
      if (this.pointers.size < 2) return;
      const [a, b] = [...this.pointers.values()];
      this.zoomTo(this.pinch.zoom * Math.hypot(b.x - a.x, b.y - a.y) / this.pinch.distance, this.pinch.anchor, (a.x + b.x) / 2, (a.y + b.y) / 2); return;
    }
    if (this.pan?.pointer === e.pointerId) { const p = this.pan, k = this.ratio(); this.workspace.scrollLeft = p.left - (e.clientX - p.x) * k; this.workspace.scrollTop = p.top - (e.clientY - p.y) * k; return; }
    if (this.press?.pointer === e.pointerId) {
      if (Math.hypot(e.clientX - this.press.x, e.clientY - this.press.y) < 8) return;
      const mark = this.draft.annotations.find(m => m.id === this.press.id);
      this.drag = { before: this.press.before, start: this.press.start, original: clone(mark), id: mark.id, action: 'move', pointer: e.pointerId }; this.press = null; this.scene.focus({ preventScroll: true });
    }
    if (!this.drag || e.pointerId !== this.drag.pointer) return;
    const p = this.point(e), d = this.drag, dx = p.x - d.start.x, dy = p.y - d.start.y, index = this.draft.annotations.findIndex(m => m.id === d.id);
    let m = clone(d.original);
    if (d.action === 'move') m = move(m, dx, dy);
    else if (d.action === 'start') { m.x = p.x; m.y = p.y; }
    else if (d.action === 'end') { m.x2 = p.x; m.y2 = p.y; }
    else if (d.action === 'resize') { const b = bounds(m); m = resize(m, b.w + dx, b.h + dy); }
    else if (m.type === 'arrow') { m.x2 = p.x; m.y2 = p.y; }
    else if (m.type === 'highlight') { m.x = Math.min(d.start.x, p.x); m.y = Math.min(d.start.y, p.y); m.w = Math.abs(dx); m.h = Math.abs(dy); }
    else if (m.type === 'pen') { m = this.draft.annotations[index]; m.points.push(p); }
    this.draft.annotations[index] = m; this.draw();
  }
  pointerUp(e, cancelled = false) {
    this.pointers.delete(e.pointerId);
    if (this.pinch) { if (this.pointers.size < 2) this.pinch = null; return; }
    if (this.pan?.pointer === e.pointerId) { this.pan = null; return; }
    if (this.press?.pointer === e.pointerId) {
      const el = this.d.querySelector(`[contenteditable][data-id="${this.press.id}"]`); this.press = null;
      if (cancelled || !el) return;
      // A tap edits the text with the caret at the end. WebKit ignores addRange inside a shadow root but honours setBaseAndExtent.
      el.focus(); const node = el.lastChild?.nodeType === 3 ? el.lastChild : el, offset = node === el ? el.childNodes.length : node.length; (this.context.root.getSelection?.() || document.getSelection()).setBaseAndExtent(node, offset, node, offset); return;
    }
    if (!this.drag || e.pointerId !== this.drag.pointer) return;
    if (cancelled) { this.draft.annotations = this.drag.before; if (!this.draft.annotations.some(m => m.id === this.selected)) this.selected = null; this.drag = null; this.draw(); return; }
    // Return to Select after placing a mark so the next drag on its handles edits it instead of drawing another.
    if (this.drag.action === 'draw') this.tool = 'select';
    this.history.commit(this.drag.before, this.draft.annotations); this.drag = null; this.activity(); this.draw();
  }
  remove() { if (!this.selected) return; const before = clone(this.draft.annotations); this.draft.annotations = this.draft.annotations.filter(m => m.id !== this.selected); this.selected = null; this.history.commit(before, this.draft.annotations); this.draw(); }
  handleKey(e, action) {
    if (!e.key.startsWith('Arrow')) return; e.preventDefault(); e.stopPropagation();
    const before = clone(this.draft.annotations), m = this.draft.annotations.find(m => m.id === this.selected); if (!m) return;
    const dx = e.key === 'ArrowLeft' ? -5 : e.key === 'ArrowRight' ? 5 : 0, dy = e.key === 'ArrowUp' ? -5 : e.key === 'ArrowDown' ? 5 : 0;
    if (action === 'start') { m.x += dx; m.y += dy; } else if (action === 'end') { m.x2 += dx; m.y2 += dy; }
    else if (action === 'resize') { const b = bounds(m); Object.assign(m, resize(m, b.w + dx, b.h + dy)); } else Object.assign(m, move(m, dx, dy));
    this.history.commit(before, this.draft.annotations); this.draw(); this.d.querySelector(`[data-handle="${action}"]`)?.focus();
  }
  keydown(e) {
    if (e.key === 'Escape' && this.writing) { e.preventDefault(); e.stopPropagation(); this.toggleWriting(); return; }
    if (e.target.closest('input,textarea,select,[contenteditable]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); this.draft.annotations = e.shiftKey ? this.history.redo(this.draft.annotations) : this.history.undo(this.draft.annotations); this.draw(); }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.remove(); }
    if (e.key.startsWith('Arrow') && this.selected) this.handleKey(e, e.shiftKey ? 'resize' : 'move');
  }
  cancel() { dialog(this.context, 'Discard this report?', '<p>This removes the unsent screenshot, annotations, description, and attachments.</p>', [{ label: 'Keep editing', run(d) { d.close(); } }, { label: 'Discard report', run: d => { draft = null; d.close(); this.d.close(); } }]); }
  async review() {
    if (this.descriptionLimit()) { this.descriptionEditor.commands.focus(); return; }
    if (!this.draft.description.trim()) { this.d.querySelector('[data-description]').focus(); errorIn(this.d, 'Describe the issue before sending.'); return; }
    let screenshot;
    try { screenshot = await flatten(this.draft); } catch (e) { errorIn(this.d, `Could not render the image: ${e.message}`); return; }
    const d = dialog(this.context, 'Review before sending', `<div class="rich-description">${sanitizeDescription(this.draft.descriptionHtml || plainDescriptionHtml(this.draft.description))}</div><div class="summary"><span>${this.draft.annotations.length} annotations</span><span>${this.draft.logs.length} console entries</span></div><p class="muted">${esc(this.completeness())}</p>${(this.draft.attachments || []).length ? `<h3 class="review-heading">Attachments</h3><ul class="attachment-list">${this.draft.attachments.map(item => `<li>${icon(item.type.startsWith('image/') ? 'image' : 'file')}<span class="attachment-name">${esc(item.name)}</span><span class="muted">${fileSize(item.size)}</span></li>`).join('')}</ul>` : ''}<img class="review-image" alt="Final screenshot with annotations"><details><summary>Console evidence</summary><pre class="logs"></pre></details>${this.trailHtml()}<details><summary>Page details</summary><pre class="logs environment"></pre></details><p class="muted">Screenshot, annotations, logs, page details, and attachments are sent as provided. No redaction is applied.</p>`, [{ label: 'Back to editing', run(d) { d.close(); } }, { label: 'Send report', primary: true, run: async (d, b) => {
      b.disabled = true;
      try {
        if (!this.context.valid()) { b.disabled = false; b.textContent = 'Reconnect and send'; await this.context.connect(); b.disabled = true; }
        await this.context.activity('submit');
        if (screenshot.length * .75 > 20 * 1024 * 1024 || this.draft.originalScreenshot.length * .75 > 20 * 1024 * 1024) throw new Error('The screenshot exceeds the 20 MiB limit. Your draft is kept; a smaller browser viewport may produce a smaller capture.');
        const { width, height, attachments = [], ...payload } = this.draft;
        const body = { ...payload, screenshot, attachments: attachments.map(({ name, data }) => ({ name, data })) };
        // The service takes requests up to 80 MiB. Large screenshots and files can pass it together.
        if (new Blob([JSON.stringify(body)]).size > 80 * 1024 * 1024) throw new Error('The screenshots and attachments are too large to send together. Remove an attachment, or capture a smaller browser window.');
        const result = await this.context.api(`/api/projects/${encodeURIComponent(this.context.config.projectId)}/reports`, body);
        draft = null; d.close(); this.d.close();
        dialog(this.context, 'Report received', `<p>Your report was stored successfully.</p><p>Reference: <strong>${esc(result.report.id)}</strong></p><a href="${esc(this.context.config.service)}" target="_blank" rel="noopener">Open your reports</a>`, [{ label: 'Done', primary: true, run(d) { d.close(); } }]);
      } catch (e) { errorIn(d, `${e.message} Your draft is kept. Retry when ready.`); b.textContent = this.context.valid() ? 'Retry send' : 'Reconnect and send'; b.disabled = false; }
    } }], 'review');
    d.querySelector('.environment').textContent = JSON.stringify(this.draft.environment, null, 2); d.querySelector('.review-image').src = screenshot; d.querySelector('.logs').textContent = this.draft.logs.map(log => JSON.stringify(log)).join('\n');
  }
}
