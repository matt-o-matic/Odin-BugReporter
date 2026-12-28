import { ACCEPTED, LIMIT_TEXT, fileSize, attachmentProblem, readAttachment } from '../../shared/attachments.js';
import { icon, iconButtonContent } from '../../shared/icons.js';
import { LIMITS, unsent, unsentPages, numberEdits, buildReport, reportProblems } from './content-model.js';
import { drawBoxes, scaleBox } from './content-shots.js';

// One review for every page with unsent edits, then one report per page, sent in order.
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const path = url => { try { return new URL(url).pathname || '/'; } catch { return url; } };
const sentence = text => /[.!?]$/.test(text = String(text || '').trim()) ? text : text + '.';
const covered = page => new Set(unsent(page).map(e => e.supersedes?.editId).filter(Boolean));
const included = (app, pk) => unsent(app.draft.pages[pk]).filter(e => app.statusOf(pk, e) !== 'live');

// Numbers, boxed images and the rest of one page's report. Boxes are drawn now, because numbers are assigned now.
async function prepare(app, pk) {
  const editor = await app.ui(), page = app.draft.pages[pk], statuses = {}, records = {}, images = {};
  for (const e of unsent(page)) statuses[e.id] = app.statusOf(pk, e);
  const edits = unsent(page).filter(e => statuses[e.id] !== 'live');
  for (const c of page.captures || []) { const record = await app.store.get('capture:' + c.id).catch(() => null); if (record?.after && record?.before) records[c.id] = record; }
  const order = (page.captures || []).map(c => c.id).filter(id => records[id]).reverse(), numbers = {};
  for (const { edit, number } of numberEdits(edits, order)) numbers[edit.id] = number;
  for (const id of order) {
    const boxed = edits.filter(e => e.target === 'text' && e.capture === id && e.box);
    if (!boxed.length) continue;
    const after = await drawBoxes(editor, records[id].after, boxed.map(e => ({ rect: e.box.after, number: numbers[e.id] })));
    const before = await drawBoxes(editor, records[id].before, boxed.map(e => ({ rect: e.box.before, number: numbers[e.id] })));
    images[id] = { capturedAt: records[id].capturedAt, after: after.url, before: before.url, boxes: Object.fromEntries(boxed.map(e => [e.id, { after: scaleBox(e.box.after, after.scale), before: scaleBox(e.box.before, before.scale) }])) };
  }
  const hidden = covered(page), files = (await app.store.get('files:' + pk).catch(() => null)) || [];
  // Earlier sends whose edits are still applied appear in the after images.
  const alsoShows = Object.keys(images).length ? [...new Set(page.edits.filter(e => e.sent && !hidden.has(e.id) && !['live', 'not-found', 'page-changed'].includes(app.statusOf(pk, e))).map(e => e.sent.reportId))] : [];
  return { pk, page, statuses, edits, numbers, images, files, alsoShows, missing: (page.captures || []).length > Object.keys(records).length };
}
async function reportBody(app, prep, changeSetId) {
  const { ctx } = app, editor = await app.ui(), { page } = prep;
  const environment = { pageUrl: page.url, appVersion: ctx.config.appVersion, viewport: { width: innerWidth, height: innerHeight }, userAgent: navigator.userAgent, capture: 'page', device: editor.device() };
  return buildReport(page, { changeSetId, siteId: ctx.config.siteId, environment, statuses: prep.statuses, images: prep.images, alsoShows: prep.alsoShows, attachments: prep.files.map(({ name, data }) => ({ name, data })) });
}

function warnings(app, prep) {
  const { page, statuses, edits, images } = prep, list = [], text = edits.some(e => e.target === 'text');
  const notFound = edits.filter(e => statuses[e.id] === 'not-found').length, live = unsent(page).length - edits.length;
  if (text && !Object.keys(images).length) list.push(page.shotError ? `No screenshot. The page could not be captured: ${page.shotError}` : 'No screenshot. Open this page with your edits showing to take one.');
  else if (text && (page.stale || page.shotFailed || prep.missing || (page.changedAt || '') > (page.shotAt || ''))) list.push('Screenshots out of date. They may not show the latest edits on this page.');
  if (notFound) list.push(`${plural(notFound, 'edit was', 'edits were')} not found on this page. ${notFound === 1 ? 'It is' : 'They are'} sent marked Not found.`);
  if (live) list.push(`${plural(live, 'edit already shows', 'edits already show')} on the site (Live) and ${live === 1 ? 'is' : 'are'} left out of this report.`);
  if (edits.some(e => app.hiddenInShots(page, e))) list.push('Some edits are not visible in the screenshots, so they have no box.');
  return list;
}
function filesHtml(escape, files, disabled) {
  const total = files.reduce((sum, item) => sum + item.size, 0);
  return `<section class="attachments" aria-label="Files for this page"><div class="attachment-heading"><span class="field">Files <span class="muted">(optional)</span></span><button type="button" data-attach ${disabled ? 'disabled' : ''}>${icon('attach')}Add files</button><input type="file" data-files multiple accept="${ACCEPTED}" hidden></div>${files.length ? `<ul class="attachment-list">${files.map((item, index) => `<li>${icon(item.type.startsWith('image/') ? 'image' : 'file')}<span class="attachment-name" title="${escape(item.name)}">${escape(item.name)}</span><span class="muted">${fileSize(item.size)}</span><button type="button" class="icon-button" data-remove-file="${index}" aria-label="Remove ${escape(item.name)}" ${disabled ? 'disabled' : ''}>${iconButtonContent('close', 'Remove')}</button></li>`).join('')}</ul>` : ''}<p class="muted attachment-total" role="status">${files.length ? `${plural(files.length, 'file')} · ${fileSize(total)} of ${LIMIT_TEXT}` : `PDF, Word, Excel, PowerPoint, or image files. Less than ${LIMIT_TEXT} combined.`}</p></section>`;
}
function pageHtml(app, prep) {
  const { page, edits, numbers, images, alsoShows } = prep, esc = app.esc, title = page.title || path(page.url);
  const list = [...edits].sort((a, b) => numbers[a.id] - numbers[b.id]).map(e => {
    const status = prep.statuses[e.id], tags = [app.LABELS[status], app.hiddenInShots(page, e) && 'Not visible in the screenshots', e.supersedes && `Replaces wording sent in ${e.supersedes.reportId}`].filter(Boolean);
    return `<li><div class="row"><span><span class="number">${numbers[e.id]}</span><span class="where">${esc(app.where(e))}</span></span><span>${tags.map(t => `<span class="content-tag warn">${esc(t)}</span>`).join(' ')}</span></div><del>${esc(e.before)}</del><ins>${esc(e.after)}</ins></li>`;
  }).join('');
  return `<section class="content-page" data-page="${esc(prep.pk)}"><h3>${esc(title)}</h3><p class="content-path">${esc(path(page.url))}</p>${warnings(app, prep).map(w => `<p class="content-warning">${esc(w)}</p>`).join('')}${Object.keys(images).map((id, i) => `<figure class="content-shot"><img data-shot="${esc(id)}" alt="After screenshot ${i + 1} of ${esc(title)}"><button type="button" data-before="${esc(id)}" aria-pressed="false">Before</button></figure>`).join('')}${edits.length ? `<ol class="content-list">${list}</ol>` : '<p class="muted">Nothing to send for this page.</p>'}${alsoShows.length ? `<p class="muted">The after screenshots also show changes sent earlier in ${alsoShows.map(esc).join(', ')}.</p>` : ''}<div class="content-fields"><label><span>Note for this page <span class="muted">(optional)</span></span><textarea data-note maxlength="${LIMITS.note}"></textarea></label></div><div data-files-for></div></section>`;
}

export async function openReview(app) {
  const { ctx, draft } = app, editor = await app.ui();
  if (draft.sending) return;
  app.setSending('Updating screenshots');
  let preps;
  try { await app.flushShot(); preps = []; for (const pk of unsentPages(draft)) preps.push(await prepare(app, pk)); } finally { app.setSending(''); }
  if (!preps.some(p => p.edits.length)) throw new Error('Every unsent edit already shows on the site, so there is nothing to send.');
  const byPage = Object.fromEntries(preps.map(p => [p.pk, p]));
  const d = editor.dialog(ctx, 'Review changes', `<p class="muted" role="status" data-progress></p>${preps.map(p => pageHtml(app, p)).join('')}<p class="muted">Each page becomes its own content report. Screenshots and text are sent as shown. No redaction is applied.</p>`, [
    { label: 'Back to editing', run(d) { d.close(); } },
    { label: 'Send changes', primary: true, run: (d, b) => send(app, d, b, byPage) }
  ], 'review');
  for (const prep of preps) {
    const section = [...d.querySelectorAll('[data-page]')].find(s => s.dataset.page === prep.pk), images = prep.images;
    section.querySelectorAll('[data-shot]').forEach(img => img.src = images[img.dataset.shot].after);
    section.querySelectorAll('[data-before]').forEach(b => b.onclick = () => { const on = b.getAttribute('aria-pressed') !== 'true', img = section.querySelector(`[data-shot="${CSS.escape(b.dataset.before)}"]`); b.setAttribute('aria-pressed', String(on)); img.src = images[b.dataset.before][on ? 'before' : 'after']; img.alt = img.alt.replace(/^(After|Before)/, on ? 'Before' : 'After'); });
    const note = section.querySelector('[data-note]'); note.value = prep.page.note || '';
    note.oninput = () => { prep.page.note = note.value.slice(0, LIMITS.note); app.write(); };
    renderFiles(app, d, section, prep);
  }
}
function renderFiles(app, d, section, prep) {
  const mount = section.querySelector('[data-files-for]'), lock = Boolean(app.draft.sending);
  mount.innerHTML = filesHtml(app.esc, prep.files, lock);
  const input = mount.querySelector('[data-files]');
  mount.querySelector('[data-attach]').onclick = () => input.click();
  input.onchange = async () => {
    const files = [...input.files]; input.value = '';
    const problem = attachmentProblem(prep.files, files);
    if (problem) { app.ui().then(m => m.errorIn(d, problem)); return; }
    try { prep.files = [...prep.files, ...await Promise.all(files.map(readAttachment))]; await app.store.set('files:' + prep.pk, prep.files); renderFiles(app, d, section, prep); }
    catch (error) { app.ui().then(m => m.errorIn(d, error.message)); }
  };
  mount.querySelectorAll('[data-remove-file]').forEach(b => b.onclick = async () => { prep.files.splice(Number(b.dataset.removeFile), 1); await app.store.set('files:' + prep.pk, prep.files).catch(() => {}); renderFiles(app, d, section, prep); mount.querySelector('[data-attach]').focus(); });
}
async function send(app, d, button, preps) {
  const { ctx } = app, editor = await app.ui(), progress = d.querySelector('[data-progress]');
  button.disabled = true; d.querySelector('.error')?.remove();
  d.querySelectorAll('[data-note],[data-attach],[data-remove-file]').forEach(field => field.disabled = true);
  try {
    if (!ctx.valid()) { button.textContent = 'Reconnect and send'; await ctx.connect(); }
    const reports = await sendPages(app, preps, text => { progress.textContent = text; });
    d.close();
    await sentDialog(app, reports || []);
  } catch (error) {
    const s = app.draft.sending;
    progress.textContent = '';
    editor.errorIn(d, `${sentence(error.message)} ${s ? `${s.reports.length} of ${s.total} pages were sent. ` : ''}Your edits are kept.`);
    button.textContent = ctx.valid() ? 'Retry' : 'Reconnect and send'; button.disabled = false;
    if (s && ![...d.querySelectorAll('footer button')].some(b => b.textContent === 'Stop sending')) {
      const stop = document.createElement('button'); stop.textContent = 'Stop sending';
      stop.onclick = () => { stopSending(app); d.close(); app.refresh(); };
      d.querySelector('footer').insertBefore(stop, button);
    }
  }
}

// From the first attempt until every page is stored or the editor stops sending, `sending` locks editing,
// so a retry replays exactly what may already have been stored.
export async function sendPages(app, preps = {}, progress = () => {}) {
  const { ctx, draft } = app;
  if (!draft.sending) {
    const pages = unsentPages(draft).filter(pk => included(app, pk).length);
    if (!pages.length) return null;
    draft.sending = { changeSetId: app.uuid(), pages, total: pages.length, reports: [] };
    app.write(); app.refresh();
  }
  const s = draft.sending, say = text => { progress(text); app.setSending(text); };
  delete s.error;
  try {
    say(`Sending page ${s.reports.length + 1} of ${s.total}`);
    await ctx.activity('submit');
    for (const pk of [...s.pages]) {
      say(`Sending page ${s.reports.length + 1} of ${s.total}`);
      if (!draft.pages[pk] || !included(app, pk).length) { s.pages = s.pages.filter(k => k !== pk); s.total--; continue; }
      const body = await reportBody(app, preps[pk] || await prepare(app, pk), s.changeSetId), problems = reportProblems(body);
      if (problems.length) throw new Error(`The changes for ${path(draft.pages[pk].url)} go over the report limits (${problems.slice(0, 3).join(', ')}).`);
      const result = await ctx.api(`/api/projects/${encodeURIComponent(ctx.config.projectId)}/reports`, body);
      markSent(app, pk, body, result.report.id);
    }
    const reports = s.reports;
    draft.sending = null; app.write();
    return reports;
  } catch (error) { if (draft.sending) { s.error = error.message; app.write(); } throw error; }
  finally { app.setSending(''); app.refresh(); }
}
// A stored page: its edits are Sent, the edits they replace are dropped, and its screenshots, note and files are deleted.
function markSent(app, pk, body, reportId) {
  const { draft, ctx } = app, page = draft.pages[pk], s = draft.sending, at = new Date().toISOString(), ids = new Set(body.edits.map(e => e.id));
  const replaced = new Set(body.edits.map(e => e.supersedes?.editId).filter(Boolean));
  page.edits = page.edits.filter(e => !replaced.has(e.id));
  for (const e of page.edits) if (ids.has(e.id)) { e.sent = { reportId, changeSetId: s.changeSetId, version: ctx.config.appVersion, sentAt: at }; delete e.capture; delete e.box; delete e.dropped; }
  app.store.del([...(page.captures || []).map(c => 'capture:' + c.id), 'files:' + pk]).catch(() => {});
  Object.assign(page, { captures: [], note: '', reportId: app.uuid() });
  s.pages = s.pages.filter(k => k !== pk); s.reports.push({ page: pk, reportId, title: page.title, url: page.url });
  app.write();
}
// Stop sending ends the lock. The remaining pages get new report IDs, so sending them later creates new reports.
export function stopSending(app) {
  const s = app.draft.sending; if (!s) return;
  for (const pk of s.pages) if (app.draft.pages[pk]) app.draft.pages[pk].reportId = app.uuid();
  app.draft.sending = null; app.write();
}
export async function sentDialog(app, reports) {
  const { ctx } = app, editor = await app.ui(), esc = app.esc, inbox = `${ctx.config.service}/?projectId=${encodeURIComponent(ctx.config.projectId)}`;
  editor.dialog(ctx, 'Changes sent', `<p>${reports.length === 1 ? 'Your content change request was received.' : `${reports.length} content change requests were received, one for each page.`}</p><ul class="content-reports">${reports.map(r => `<li>${esc(r.title || path(r.url))}: reference <a href="${esc(app.reportUrl(r.reportId))}" target="_blank" rel="noopener"><strong>${esc(r.reportId)}</strong></a></li>`).join('')}</ul><p><a href="${esc(inbox)}" target="_blank" rel="noopener">Open your reports</a></p><p class="muted">Your edits stay on these pages, marked Sent, until the site is updated with them.</p>`, [{ label: 'Done', primary: true, run(d) { d.close(); } }]);
}
