<script setup>
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { diffWords } from 'diff';
import { request, reportQuery, emailQuery, connectParameters, logText } from './api.js';
import Modal from './Modal.vue';
import Icon from './Icon.vue';
import MultiFilter from './MultiFilter.vue';
import SortHeader from './SortHeader.vue';
import ThemeToggle from './ThemeToggle.vue';
import { renderMarkdown } from './markdown.js';
import { preferredProject, restorePreferences, savePreferences, commentOrder, saveCommentOrder } from './preferences.js';
import { statuses, priorities, kinds, emailTypes, emailDeliveries, defaultFilters, readRoute, routeHref } from './navigation.js';
import DOMPurify from 'dompurify';
import { ACCEPTED, LIMIT_TEXT, fileSize, attachmentProblem, readAttachment } from '../../shared/attachments.js';

// The editor loads when someone first writes a comment, keeping it out of the main bundle.
const RichText = defineAsyncComponent(() => import('./RichText.vue'));

const route = ref(readRoute(location.search));
const previousScrollRestoration = history.scrollRestoration;
const faultlineConnection = ref(null), connectionText = ref('');
// Assistant connections belong to the signed-in person, not the project. Null hides the section
// on servers without assistant access.
const assistantConnections = ref(null);
const session = ref(null), booting = ref(true), authError = ref(''), fixtureMode = ref(false), authBusy = ref(false), key = ref('');
const projectId = ref(''), screen = ref('reports'), loading = ref(false), error = ref(''), notice = ref(''), busy = ref(false);
const rows = ref([]), total = ref(0), attentionTotal = ref(0), offset = ref(0), members = ref([]), report = ref(null), evidence = ref('image');
const filters = ref(defaultFilters());
const selectedReports = ref([]);
const selectedRows = computed(() => rows.value.filter(item => selectedReports.value.includes(item.id)));
const allReportsSelected = computed(() => rows.value.length > 0 && selectedRows.value.length === rows.value.length);
const bulkPending = computed(() => modal.value?.entries?.filter(item => ['pending', 'failed'].includes(item.state) && !item.conflict) || []);
const bulkCloses = computed(() => ['Closed', 'Resolved'].includes(modal.value?.patch?.status));
function promotionLabel(item) { return ({ pending: 'Automatic send pending', retrying: 'Automatic send retrying', paused: 'Automatic send paused' })[item?.faultlinePromotion?.status] || ''; }
function selectAllReports(event) { selectedReports.value = event.target.checked ? rows.value.map(item => item.id) : []; }
const statusOptions = statuses.map(value => ({ value, label: value })), priorityOptions = priorities.map(value => ({ value, label: value }));
const kindOptions = kinds.map(value => ({ value, label: value === 'content' ? 'Content' : 'Bug' }));
const assigneeOptions = computed(() => [{ value: 'unassigned', label: 'Unassigned' }, ...members.value.map(member => ({ value: member.id, label: member.name }))]);
const adminSearch = ref(''), adminSort = ref('ascending'), adminOffset = ref(0);
const emailSearch = ref(''), emailSort = ref('createdAt'), emailDirection = ref('descending'), emailType = ref([]), emailDelivery = ref([]), emailFrom = ref(''), emailTo = ref(''), emailOffset = ref(0), selectedEmail = ref(null), emailLoading = ref(false);
const emailTypeOptions = emailTypes.map(value => ({ value, label: value === 'collaborator-key' ? 'Reporting access' : 'Report update' }));
const emailDeliveryOptions = emailDeliveries.map(value => ({ value, label: value[0].toUpperCase() + value.slice(1) }));
const projectSearch = ref('');
const adminRows = computed(() => rows.value.filter(item => `${item.name || ''} ${item.email || ''} ${item.id} ${item.description || ''}`.toLowerCase().includes(route.value.adminSearch.toLowerCase())).sort((a, b) => {
  const result = screen.value === 'collaborators' ? String(a.name).localeCompare(String(b.name)) : String(a.closedAt).localeCompare(String(b.closedAt));
  return route.value.adminSort === 'ascending' ? result : -result;
}));
const adminPage = computed(() => adminRows.value.slice(adminOffset.value, adminOffset.value + 25));
const customerComment = ref('');
const newBug = ref(null), bugFiles = ref();
// Signing out, or losing the session, discards an unsent dashboard draft.
watch(session, (value) => { if (!value) newBug.value = null; });
const manualUpdate = ref(null), updateConflict = ref(false);
const reopenDraft = ref(null), reopenFiles = ref();
// The reporter's additions to their report at any stage: more detail, files, or both.
const additionDraft = ref(null), additionFiles = ref();
const additionTotal = computed(() => additionDraft.value?.attachments.reduce((sum, item) => sum + item.size, 0) || 0);
// Collaborators who can see every report reopen only their own and the ones they subscribe to.
const reopenable = computed(() => ['Resolved', 'Closed'].includes(report.value?.status) && (internal.value || report.value?.participant === true));
const reopenTotal = computed(() => reopenDraft.value?.attachments.reduce((sum, item) => sum + item.size, 0) || 0);
// A reopened report linked to FaultLine waits for a member to choose: reopen its incident, or send it as a new one.
const faultlineChoices = computed(() => report.value?.faultline?.choices || {});
const resendContents = computed(() => {
  const item = report.value, count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const files = [item.attachments, ...(item.reopenings || []).map(entry => entry.attachments), ...(item.additions || []).map(entry => entry.attachments)].reduce((sum, list) => sum + (list?.length || 0), 0);
  return [
    item.kind === 'content' ? `The original report: description, requested changes, ${item.captures?.length ? 'before and after screenshots, ' : ''}and page details`
      : item.imageUrl ? 'The original report: description, screenshots and annotations, console logs, and page details' : "The original report's description",
    `${count(item.reopenings?.length || 0, 'reopening')} and ${count(item.additions?.length || 0, 'reporter addition')}`,
    `${count((item.updates || []).filter(update => update.updateType !== 'submitted').length, 'team update')} and ${count(item.comments?.length || 0, 'internal comment')}`,
    `${count(files, 'file')}, with PDF and Office documents also as text`,
  ];
});
function reopeningLabel(item) { return ({ added: 'Added to FaultLine', pending: 'Adding to FaultLine', retrying: 'FaultLine retrying', 'new-incident': 'Sent in a new incident' })[item.faultline?.status] || ''; }
// Team updates, the reporter's additions, and reopenings read as one public conversation.
const commentsView = ref('public'), newestFirst = ref(commentOrder() === 'newest');
function selectOrder(value) { newestFirst.value = value; saveCommentOrder(value ? 'newest' : 'oldest'); }
const ordered = items => newestFirst.value ? [...items].reverse() : items;
const time = item => Date.parse(item.createdAt) || 0;
const publicComments = computed(() => {
  const value = report.value;
  if (!value) return [];
  // The receipt is stored under the reporter's name, but Bug Reporter sends it.
  const entries = [
    ...(value.updates || []).map(item => ({ key: 'update:' + item.id, kind: 'update', item, author: item.updateType === 'submitted' ? 'Bug Reporter' : item.authorName, icon: 'mail', label: (item.updateType === 'submitted' ? 'Received · ' : item.updateType === 'manual' ? 'Update · ' : 'Status · ') + item.status, text: item.comment, attachments: [] })),
    ...(value.additions || []).map(item => ({ key: 'addition:' + item.id, kind: 'addition', item, author: item.addedBy?.name, icon: 'plus', label: 'Added information', text: item.text, attachments: item.attachments || [] })),
    ...(value.reopenings || []).map(item => ({ key: 'reopening:' + item.id, kind: 'reopening', item, author: item.reopenedBy?.name, icon: 'retry', label: 'Reopened · was ' + item.previousStatus, text: item.reason, attachments: item.attachments || [] })),
  ];
  // The sort is stable, so entries with the same time keep their order within each list.
  return entries.sort((a, b) => time(a.item) - time(b.item)).map(entry => ({ ...entry, html: entry.text ? renderMarkdown(entry.text) : '' }));
});
// Comments synced from Odin keep their Odin times, so the list's own order is not chronological.
const internalComments = computed(() => [...(report.value?.comments || [])].sort((a, b) => time(a) - time(b)).map(item => ({ ...item, html: renderMarkdown(item.body) })));
// Comments are Markdown. The server limits count the Markdown, formatting included.
const COMMENT_LIMIT = 20000, ADDITION_LIMIT = 10000;
const closingReport = computed(() => report.value && patch.value.status !== report.value.status && ['Resolved', 'Closed'].includes(patch.value.status));
const edit = ref(false), patch = ref({}), conflict = ref(false), comment = ref('');
const modal = ref(null), imageActual = ref(false), originalImage = ref(false);
const imageFailed = ref(false), imageRevision = ref(0);
// A content report asks for text changes on one page. Its captures, newest first, are before and
// after screenshots of the whole page with a numbered box around each change, in image pixels.
const content = computed(() => report.value?.kind === 'content' ? report.value : null);
const captureId = ref(''), selectedEdit = ref(''), contentFrame = ref(), editHighlight = ref();
const capture = computed(() => content.value?.captures?.find(item => item.id === captureId.value) || content.value?.captures?.[0] || null);
const side = computed(() => originalImage.value ? 'before' : 'after');
const EDIT_STATUSES = { 'not-found': 'Not found on the page when sent', 'formatting-simplified': 'Formatting simplified', 'page-changed': 'The page changed this text' };
const edits = computed(() => [...(content.value?.edits || [])].sort((a, b) => a.number - b.number).map(item => {
  const element = item.element || {};
  return {
    ...item,
    place: item.target === 'title' ? 'Page title' : item.target === 'meta-description' ? 'Meta description' : element.tag + (element.landmark ? ` in ${element.landmark}` : ''),
    // A diff that takes too long shows the whole text as replaced.
    parts: diffWords(item.before, item.after, { timeout: 50 }) || [{ value: item.before, removed: true }, { value: item.after, added: true }],
    statusLabel: EDIT_STATUSES[item.status] || '',
    sources: Object.entries(element.source || {}),
  };
}));
// Title and meta description changes come first, under Page details.
const editGroups = computed(() => [{ heading: 'Page details', items: edits.value.filter(item => item.target !== 'text') }, { heading: 'Page text', items: edits.value.filter(item => item.target === 'text') }].filter(group => group.items.length));
// The words between linked items in a sentence: "A and B", or "A, B, and C".
const joiner = (index, length) => index === 0 ? '' : index < length - 1 ? ', ' : length > 2 ? ', and ' : ' and ';
const listFormat = new Intl.ListFormat(undefined, { type: 'conjunction' });
const boxedChanges = computed(() => listFormat.format(edits.value.filter(item => item.box?.capture === capture.value?.id).map(item => String(item.number))));
// The selected change's box on the side shown, in percentages of the image so it scales with it.
const highlight = computed(() => {
  const item = edits.value.find(entry => entry.id === selectedEdit.value), image = capture.value?.[side.value];
  if (!item?.box || item.box.capture !== capture.value?.id || !image?.width || !image?.height) return null;
  const { x, y, w, h } = item.box[side.value], percent = (value, total) => `${value / total * 100}%`;
  return { left: percent(x, image.width), top: percent(y, image.height), width: percent(w, image.width), height: percent(h, image.height) };
});
watch(() => report.value?.id, () => { captureId.value = ''; selectedEdit.value = ''; });
function pickCapture(id) { captureId.value = id; selectedEdit.value = ''; }
function selectEdit(item) { captureId.value = item.box.capture; selectedEdit.value = item.id; nextTick(revealHighlight); }
// Centers the box in the screenshot, then scrolls the page only as far as needed to show the screenshot
// and its controls. It runs again when a new image loads, because the browser keeps the old image's size until then.
function revealHighlight() {
  const frame = contentFrame.value, box = editHighlight.value;
  if (!frame || !box) return;
  frame.scrollTop = box.offsetTop - (frame.clientHeight - box.offsetHeight) / 2;
  frame.closest('.content-screenshots').scrollIntoView({ block: 'nearest' });
}
const reportRoute = id => ({ view: 'reports', reportId: id, evidence: 'image', original: false });
const currentImage = computed(() => { const url = content.value ? capture.value?.[side.value].url : originalImage.value ? report.value?.originalImageUrl : report.value?.imageUrl; return url ? url + '?retry=' + imageRevision.value : ''; });
const imageAlt = computed(() => content.value ? `${side.value === 'before' ? 'Before' : 'After'} screenshot of the page, with a numbered box around each change` : originalImage.value ? 'Original captured page' : 'Captured page with reporter annotations');
watch([report, originalImage, capture], () => { imageFailed.value = false; });
function retryImage() { imageFailed.value = false; imageRevision.value++; }
const isConnect = location.pathname === '/connect';
const connect = connectParameters(location.search), connected = ref(false);
const project = computed(() => session.value?.projects.find(item => item.id === projectId.value));
const internal = computed(() => project.value?.role === 'internal');
// A collaborator sees their own and subscribed reports, or every report in the project when a member allows it.
const reportsHeading = computed(() => internal.value ? 'Report inbox' : project.value?.reportScope === 'all' ? 'Project reports' : 'My reports');
// Who a team update or status email goes to: the reporter and the report's subscribers.
const updateRecipients = computed(() => {
  const reporter = report.value?.reporter?.name || 'The reporter', names = (report.value?.subscribers || []).map(person => person.name || 'a subscriber');
  return names.length === 0 ? reporter : names.length === 1 ? `${reporter} and ${names[0]}` : `${reporter} and ${names.length} subscribers`;
});
const queuedNotice = computed(() => report.value?.subscribers?.length ? 'Emails to the reporter and subscribers queued.' : 'Reporter email queued.');
function deliveryLabel(value) { return value === 'sent' ? 'Email sent' : value === 'failed' ? 'Email failed' : 'Email queued'; }
const availableProjects = computed(() => session.value?.availableProjects || []);
const siteDraft = ref(null), serviceOrigin = location.origin, projectName = ref('');
// Built by concatenation so the closing tag does not end this component's script block.
const snippet = site => ['<script', `  src="${location.origin}/widget.js"`, `  data-service="${location.origin}"`, `  data-project="${projectId.value}"`, `  data-site="${site.id}"`, '  data-version="your-application-version"', '></' + 'script>'].join('\n');
const projectOptions = computed(() => (session.value?.projects || []).filter(item => item.name.toLowerCase().includes(projectSearch.value.trim().toLowerCase())).sort((a, b) => a.name.localeCompare(b.name)));
const base = computed(() => `/api/projects/${encodeURIComponent(projectId.value)}`);
const safeDescription = computed(() => DOMPurify.sanitize(report.value?.descriptionHtml || '', { ALLOWED_TAGS: ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'a', 'h2', 'h3'], ALLOWED_ATTR: ['href'], ALLOW_DATA_ATTR: false }));
// Content reports without a generated title are named after their page, as in their emails.
const reportTitle = item => item?.metadata?.title || (item?.kind === 'content' ? `Content changes: ${item.pageTitle || item.pageUrl || ''}`.trim() : item?.description?.split('\n').find(line => line.trim())?.slice(0, 160)) || 'Untitled report';
// Environment values come from the reporting page and may be missing or malformed.
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const dimensions = value => finite(value?.width) > 0 && finite(value?.height) > 0 ? `${Math.round(value.width)} × ${Math.round(value.height)}` : '';
const captureMethods = { tab: ['Browser tab capture', ''], page: ['Page render', 'Rebuilt from the page, so it may not match the screen exactly.'], image: ['Chosen by the tester', 'Picked by the tester, so it may not match the page exactly.'] };
const environment = computed(() => {
  const value = report.value?.environment;
  if (!value || typeof value !== 'object') return null;
  const device = value.device && typeof value.device === 'object' ? value.device : {}, visual = device.visualViewport && typeof device.visualViewport === 'object' ? device.visualViewport : {};
  const capture = value.capture == null ? captureMethods.tab : Object.hasOwn(captureMethods, value.capture) ? captureMethods[value.capture] : null;
  const ratio = finite(device.devicePixelRatio), touch = finite(device.maxTouchPoints), scale = finite(visual.scale), orientation = typeof device.orientation === 'string' ? /^(portrait|landscape)/i.exec(device.orientation)?.[1].toLowerCase() : '';
  const screen = dimensions(device.screen), userAgent = typeof value.userAgent === 'string' ? value.userAgent : '';
  return {
    capture: capture?.[0] || '', captureNote: capture?.[1] || '', viewport: dimensions(value.viewport),
    screen: [screen, ratio > 0 ? `pixel ratio ${Number(ratio.toFixed(2))}` : ''].filter(Boolean).join(' · '),
    touch: touch === null || touch < 0 ? '' : touch < 1 ? 'No touch' : `Touch, ${Math.round(touch)} ${Math.round(touch) === 1 ? 'point' : 'points'}`,
    orientation: orientation ? orientation[0].toUpperCase() + orientation.slice(1) : '',
    zoom: scale > 0 && Math.abs(scale - 1) >= 0.01 ? [`${Number(scale.toFixed(2))}×`, dimensions(visual) && `showing ${dimensions(visual)}`].filter(Boolean).join(', ') : '',
    userAgent, likelyIpad: /Macintosh/.test(userAgent) && touch > 1,
  };
});
const trailLabels = { start: 'Reporting started', load: 'Opened', reload: 'Reloaded', back_forward: 'Back or forward', push: 'Went to', replace: 'Address changed', pop: 'Back or forward in the app', hash: 'In-page link' };
// Only web addresses become links; anything else stays text.
function webHref(value) { try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : ''; } catch { return ''; } }
const trail = computed(() => {
  const entries = (Array.isArray(report.value?.trail) ? report.value.trail : []).filter(entry => entry && typeof entry === 'object' && typeof entry.url === 'string');
  let previousDay = '';
  return entries.map(entry => {
    const at = new Date(typeof entry.at === 'string' ? entry.at : NaN), valid = Number.isFinite(at.getTime()), day = valid ? at.toLocaleDateString() : '';
    // Rows show the time; the date appears on the first row and whenever it changes.
    const time = valid ? (day !== previousDay ? at.toLocaleString() : at.toLocaleTimeString()) : '';
    if (valid) previousDay = day;
    return { at: valid ? at.toISOString() : '', time, label: Object.hasOwn(trailLabels, entry.type) ? trailLabels[entry.type] : 'Visited', title: typeof entry.title === 'string' ? entry.title : '', url: entry.url, href: webHref(entry.url), referrer: typeof entry.referrer === 'string' ? entry.referrer : '' };
  });
});
const droppedPages = computed(() => { const count = report.value?.completeness?.droppedPages; return Number.isSafeInteger(count) && count > 0 ? count : 0; });
// A pages link can outlive its trail, so fall back to the screenshot.
const evidenceView = computed(() => evidence.value === 'pages' && !trail.value.length ? 'image' : evidence.value);
let loadVersion = 0, metadataTimer, metadataAttempts = 0;
const pendingMetadata = computed(() => (report.value ? [report.value] : screen.value === 'reports' ? rows.value : []).filter(item => ['pending', 'processing'].includes(item.metadataStatus)).map(item => item.id).join(','));
watch([pendingMetadata, projectId, screen], () => { clearTimeout(metadataTimer); metadataAttempts = 0; scheduleMetadata(); });
onUnmounted(() => clearTimeout(metadataTimer));
function scheduleMetadata() {
  clearTimeout(metadataTimer);
  if (!pendingMetadata.value || metadataAttempts >= 20) return;
  metadataTimer = setTimeout(refreshMetadata, 3000);
}
async function refreshMetadata() {
  const endpoint = base.value, version = loadVersion, ids = pendingMetadata.value.split(',').filter(Boolean);
  metadataAttempts++;
  try {
    const updates = report.value ? [await request(`${endpoint}/reports/${encodeURIComponent(report.value.id)}`)] : [{ reports: (await request(endpoint + '/reports?' + reportQuery(route.value.filters, offset.value))).reports }];
    if (version !== loadVersion || endpoint !== base.value) return;
    for (const item of updates.flatMap(data => data.report ? [data.report] : data.reports || [])) {
      if (!ids.includes(item.id)) continue;
      const target = report.value?.id === item.id ? report.value : rows.value.find(row => row.id === item.id);
      if (target) { target.metadata = item.metadata; target.metadataStatus = item.metadataStatus; }
    }
  } catch (e) { if (e.status === 401 || e.status === 403) return; }
  scheduleMetadata();
}

const modalHeading = computed(() => {
  if (modal.value?.type === 'project') return 'Choose a project';
  if (modal.value?.type === 'project-setup') return 'Set up project';
  if (modal.value?.type === 'site') return siteDraft.value?.editing ? 'Edit website' : 'Add website';
  if (modal.value?.type === 'site-remove') return 'Remove website';
  if (modal.value?.type === 'project-rename') return 'Rename project';
  if (modal.value?.type === 'site-reporting') return 'Turn off reporting';
  if (modal.value?.type === 'assistant-disconnect') return 'Disconnect assistant';
  if (modal.value?.type === 'email') return 'Email details';
  if (modal.value?.type === 'manual-update') return 'Send update to reporter';
  if (modal.value?.type === 'status-update') return patch.value.status === 'Resolved' ? 'Resolve report and notify reporter' : 'Close report and notify reporter';
  if (modal.value?.type === 'faultline-connect') return faultlineConnection.value?.connected ? 'Edit FaultLine connection' : 'Connect FaultLine';
  if (modal.value?.type === 'faultline-send') return 'Send to FaultLine';
  if (modal.value?.type === 'faultline-resend') return 'Send as a new incident';
  if (modal.value?.type === 'faultline-reopen') return 'Reopen FaultLine incident';
  if (modal.value?.type === 'faultline-auto') return 'Automatic promotion';
  if (modal.value?.type === 'bulk-edit') return 'Update selected reports';
  if (modal.value?.type === 'bulk-send') return 'Send selected reports to FaultLine';
  if (modal.value?.type === 'image') return content.value ? (side.value === 'before' ? 'Before screenshot' : 'After screenshot') : 'Screenshot';
  if (modal.value?.type === 'new-bug') return 'New bug';
  if (modal.value?.type === 'reopen') return 'Reopen report';
  if (modal.value?.type === 'addition') return 'Add information';
  if (modal.value?.type === 'retention') return 'Retention details';
  if (modal.value?.type === 'access') return 'Revoke reporting access';
  if (modal.value?.type === 'scope') return modal.value.person.reportScope === 'all' ? 'Limit to own reports' : 'Show all project reports';
  if (modal.value?.type === 'subscribe') return 'Add subscriber';
  if (modal.value?.type === 'revoke') return 'Revoke reporting key';
  return 'Email a one-time reporting key';
});
function closeModal() { if (!busy.value) { if (['site', 'site-remove', 'site-reporting', 'project-rename', 'assistant-disconnect', 'project-setup', 'subscribe'].includes(modal.value?.type)) error.value = ''; modal.value = null; selectedEmail.value = null; emailLoading.value = false; connectionText.value = ''; } }
function date(value) { return value ? new Date(value).toLocaleString() : '—'; }
function shortDate(value) { return value ? new Date(value).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) : '—'; }
function recipient(item) {
  if (typeof item?.recipient === 'string') return item.recipient;
  const name = item?.recipient?.name, email = item?.recipient?.email || item?.recipientEmail;
  return name && email ? `${name} <${email}>` : email || name || 'Recipient unavailable';
}
function emailTypeLabel(value) { return ({ 'collaborator-key': 'Reporting access', 'report-update': 'Report update', 'report-closed': 'Report closed', 'faultline-resolution': 'FaultLine resolution' })[value] || String(value || 'Notification').replaceAll('-', ' '); }
function emailSubject(item) { return item?.subject?.trim() || 'Content unavailable'; }
function clearView() { selectedReports.value = []; manualUpdate.value = null; updateConflict.value = false; rows.value = []; report.value = null; members.value = []; error.value = ''; notice.value = ''; edit.value = false; conflict.value = false; comment.value = ''; adminOffset.value = 0; adminSearch.value = ''; selectedEmail.value = null; emailLoading.value = false; faultlineConnection.value = null; modal.value = null; connectionText.value = ''; }
async function loadSession() {
  booting.value = true; authError.value = '';
  try {
    session.value = await request('/api/session');
    if (isConnect) projectId.value = session.value.projects[0]?.id || '';
    else await restoreLocation();
  } catch (e) { session.value = null; if (e.status !== 401) authError.value = e.message; }
  finally { booting.value = false; }
}
async function signIn(path, body) {
  authBusy.value = true; authError.value = '';
  try { await request(path, { method: 'POST', body }); key.value = ''; await loadSession(); }
  catch (e) { authError.value = e.message; }
  finally { authBusy.value = false; }
}
// A collaborator adds another project's key. The projects they already have stay connected.
async function addProjectKey() {
  const before = new Set(session.value.projects.map(item => item.id));
  authBusy.value = true; authError.value = '';
  try {
    await request('/api/auth/key', { method: 'POST', body: { key: key.value.trim() } });
    key.value = ''; modal.value = null;
    await loadSession();
    const added = session.value?.projects.find(item => !before.has(item.id));
    if (added && !isConnect) changeProject(added.id);
  } catch (e) { authError.value = e.message; }
  finally { authBusy.value = false; }
}
function odinLogin() { location.assign('/api/auth/odin/start?returnTo=' + encodeURIComponent(location.pathname + location.search)); }
function closePopup() { window.close(); }
async function activity() { await mutate('/api/session/activity', { projectId: projectId.value }); }
function selectEvidence(value) { go({ evidence: value }, { reload: false }); activity().catch(showFailure); }
function selectComments(value) { go({ comments: value }, { reload: false }); activity().catch(showFailure); }
function selectOriginal(value) { go({ original: value }, { reload: false }); }
async function logout() {
  try { await mutate('/api/logout', {}); session.value = null; projectId.value = ''; clearView(); connected.value = false; }
  catch (e) { error.value = e.message; }
}
async function mutate(path, body, method = 'POST') { return request(path, { method, body, csrfToken: session.value?.csrfToken }); }
function showFailure(e) {
  error.value = e.message;
  if (e.status === 401) { session.value = null; authError.value = 'Your access expired. Sign in again to continue.'; }
  if (e.status === 401 || e.status === 403) { report.value = null; rows.value = []; members.value = []; edit.value = false; comment.value = ''; modal.value = null; }
}
async function load() {
  if (!projectId.value || isConnect) return;
  if (route.value.reportId && screen.value === 'reports') return fetchReport(route.value.reportId);
  const version = ++loadVersion, endpoint = base.value, tab = screen.value;
  loading.value = true; error.value = ''; rows.value = [];
  try {
    if (tab === 'settings') {
      const [data, assistants] = await Promise.all([request(endpoint + '/faultline'), request('/api/assistant-connections').catch(e => { if (e.status === 404) return null; throw e; })]);
      if (version === loadVersion) { faultlineConnection.value = data; assistantConnections.value = assistants?.connections ?? null; }
      return;
    }
    const result = await request(endpoint + (tab === 'reports' ? '/reports?' + reportQuery(route.value.filters, offset.value) : tab === 'emails' ? '/emails?' + emailQuery({ search: route.value.emailSearch, sort: route.value.emailSort, direction: route.value.emailDirection, type: route.value.emailType, delivery: route.value.emailDelivery, from: route.value.emailFrom, to: route.value.emailTo }, route.value.emailOffset) : '/' + tab));
    if (version !== loadVersion) return;
    await activity();
    if (version !== loadVersion) return;
    rows.value = result.reports ?? result.collaborators ?? result.emails ?? []; total.value = result.total ?? rows.value.length; attentionTotal.value = result.attentionTotal ?? 0;
    if (internal.value && tab === 'reports') {
      const data = await request(endpoint + '/members');
      if (version === loadVersion) members.value = data.members;
    }
  } catch (e) { if (version === loadVersion) showFailure(e); }
  finally { if (version === loadVersion) loading.value = false; }
}
function nextRoute(changes) {
  let next = { ...route.value, ...changes };
  if (changes.view && changes.view !== route.value.view) next = restorePreferences({ ...next, filtersSpecified: true, adminFiltersSpecified: false, emailFiltersSpecified: false, adminSearch: '', adminSort: 'ascending', adminOffset: 0, emailSearch: '', emailSort: 'createdAt', emailDirection: 'descending', emailType: [], emailDelivery: [], emailFrom: '', emailTo: '', emailOffset: 0 }, session.value.identity);
  return next;
}
function href(changes = {}) { return routeHref(nextRoute(changes)); }
function follow(event, changes) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault(); go(changes);
}
async function applyRoute(next, reload = true) {
  const allowed = session.value?.projects || [];
  const selected = allowed.find(p => p.id === (next.projectId || preferredProject(session.value.identity))) || allowed[0];
  next.projectId = selected?.id || '';
  next = restorePreferences(next, session.value.identity);
  savePreferences(next, session.value.identity);
  if (selected?.role !== 'internal') { next.view = 'reports'; next.comments = 'public'; }
  if (next.view !== 'reports') next.reportId = '';
  if (reload) { ++loadVersion; selectedReports.value = []; if (modal.value?.type?.startsWith('bulk-') || modal.value?.type === 'faultline-auto') busy.value = false; clearView(); }
  route.value = next; projectId.value = next.projectId; screen.value = next.view;
  filters.value = structuredClone(next.filters); offset.value = next.offset;
  evidence.value = next.evidence; originalImage.value = next.original; commentsView.value = next.comments;
  adminSearch.value = next.adminSearch; adminSort.value = next.adminSort; adminOffset.value = next.adminOffset;
  emailSearch.value = next.emailSearch; emailSort.value = next.emailSort; emailDirection.value = next.emailDirection; emailType.value = [...next.emailType]; emailDelivery.value = [...next.emailDelivery]; emailFrom.value = next.emailFrom; emailTo.value = next.emailTo; emailOffset.value = next.emailOffset;
  history.replaceState(history.state, '', routeHref(next));
  if (reload) await load();
  if (routeHref(next) !== routeHref(route.value)) return;
  document.title = report.value ? `${reportTitle(report.value)} · Bug Reporter` : `${{ reports: 'Report inbox', collaborators: 'Collaborator access', retention: 'Closed reports', emails: 'Email log', settings: 'Project settings' }[next.view]} · Bug Reporter`;
}
async function go(changes, { reload = true } = {}) {
  const next = readRoute(routeHref(nextRoute(changes)).split('?')[1] || '');
  const destination = routeHref(next);
  if (destination !== location.pathname + location.search) {
    history.replaceState({ ...history.state, scrollY: window.scrollY }, '');
    history.pushState({ scrollY: 0 }, '', destination);
  }
  await applyRoute(next, reload);
  if (reload && destination === location.pathname + location.search) window.scrollTo(0, 0);
}
async function restoreLocation(event) {
  if (!session.value || isConnect) return;
  const target = location.href;
  await applyRoute(readRoute(location.search));
  if (location.href === target || !event) requestAnimationFrame(() => window.scrollTo(0, (event ? event.state : history.state)?.scrollY || 0));
}
function saveScroll() { if (!isConnect) history.replaceState({ ...history.state, scrollY: window.scrollY }, ''); }
function openProjectSelector() { projectSearch.value = ''; key.value = ''; authError.value = ''; modal.value = { type: 'project' }; }
function changeProject(id) { modal.value = null; if (id !== projectId.value) go(restorePreferences({ ...readRoute(''), projectId: id }, session.value.identity)); }
function replaceProject(updated) { session.value.projects = session.value.projects.map(item => item.id === updated.id ? updated : item); }
function openSite(site) {
  error.value = '';
  siteDraft.value = { id: site?.id || (project.value.sites.length ? '' : 'production'), origin: site?.origin || '', aliases: (site?.aliases || []).join('\n'), editing: !!site };
  modal.value = { type: 'site' };
}
async function saveSite() {
  busy.value = true; error.value = '';
  const draft = siteDraft.value;
  try {
    const result = await mutate(`${base.value}/sites/${encodeURIComponent(draft.id)}`, { origin: draft.origin, aliases: draft.aliases.split('\n').map(line => line.trim()).filter(Boolean) }, 'PUT');
    replaceProject(result.project); modal.value = null; notice.value = draft.editing ? 'Website updated.' : 'Website added. Install the snippet on the website to show the bug icon.';
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
const copiedSite = ref('');
let copiedTimer;
async function copySnippet(site) {
  try { await navigator.clipboard.writeText(snippet(site)); copiedSite.value = site.id; clearTimeout(copiedTimer); copiedTimer = setTimeout(() => { copiedSite.value = ''; }, 2000); }
  catch { error.value = 'The code could not be copied. Select it and copy it manually.'; }
}
function openRename() { error.value = ''; projectName.value = project.value.name; modal.value = { type: 'project-rename' }; }
async function renameProject() {
  busy.value = true; error.value = '';
  try {
    const result = await mutate(`${base.value}/name`, { name: projectName.value }, 'PUT');
    replaceProject(result.project); modal.value = null; notice.value = 'Project renamed.';
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
function confirmRemoveSite(site) { error.value = ''; modal.value = { type: 'site-remove', site }; }
// Turning reporting off asks first; turning it back on takes effect directly.
function toggleReporting(site) { error.value = ''; if (site.reportingEnabled === false) setReporting(site, true); else modal.value = { type: 'site-reporting', site }; }
async function setReporting(site, enabled) {
  busy.value = true; error.value = '';
  try {
    const result = await mutate(`${base.value}/sites/${encodeURIComponent(site.id)}/reporting`, { enabled }, 'PUT');
    replaceProject(result.project); modal.value = null;
    notice.value = enabled ? `Reporting is on for ${site.origin}. Open pages show the bug icon within a minute.` : `Reporting is off for ${site.origin}. Open pages hide the bug icon within a minute.`;
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
// Page text editing adds Edit page text to the website's bug icon. It is off by default and takes effect directly either way.
async function setEditing(site, enabled) {
  busy.value = true; error.value = '';
  try {
    const result = await mutate(`${base.value}/sites/${encodeURIComponent(site.id)}/editing`, { enabled }, 'PUT');
    replaceProject(result.project);
    notice.value = enabled ? `Page text editing is on for ${site.origin}. Open pages offer Edit page text within a minute.` : `Page text editing is off for ${site.origin}. Open pages stop offering Edit page text within a minute.`;
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function removeSite() {
  busy.value = true; error.value = '';
  try { const result = await mutate(`${base.value}/sites/${encodeURIComponent(modal.value.site.id)}`, undefined, 'DELETE'); replaceProject(result.project); modal.value = null; notice.value = 'Website removed.'; }
  catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function disconnectAssistant() {
  busy.value = true; error.value = '';
  try { await mutate(`/api/assistant-connections/${encodeURIComponent(modal.value.connection.id)}`, undefined, 'DELETE'); assistantConnections.value = assistantConnections.value.filter(item => item.id !== modal.value.connection.id); modal.value = null; notice.value = 'Assistant disconnected.'; }
  catch (e) { showFailure(e); } finally { busy.value = false; }
}
function reviewProjectSetup(item) { error.value = ''; modal.value = { type: 'project-setup', item }; }
async function setUpProject() {
  busy.value = true; error.value = '';
  try {
    const { project: created } = await mutate('/api/projects', { odinProjectId: modal.value.item.odinProjectId });
    session.value = await request('/api/session');
    modal.value = null;
    await go({ projectId: created.id, view: 'settings', reportId: '' });
    notice.value = `${created.name} is set up. Add the websites that will show the bug icon.`;
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
function navigate(tab) { go({ view: tab, reportId: '' }); }
function filterReports() { go({ filters: filters.value, offset: 0 }); }
function page(delta) { go({ offset: offset.value + delta * 25 }); }
// Dates and counts read best largest first; status follows the workflow from New.
function sortReports(column) {
  const applied = route.value.filters;
  const direction = applied.sort === column ? (applied.direction === 'ascending' ? 'descending' : 'ascending') : column === 'status' ? 'ascending' : 'descending';
  go({ filters: { ...applied, sort: column, direction }, offset: 0 });
}
const ATTENTION = { report: { icon: 'inbox', label: 'New report' }, addition: { icon: 'comment', label: 'New reply' }, reopening: { icon: 'retry', label: 'New reopen' } };
const MESSAGE_KINDS = { addition: { icon: 'comment', label: 'reporter' }, update: { icon: 'mail', label: 'update' }, comment: { icon: 'lock', label: 'internal' } };
function filterAdmin() { go({ adminSearch: adminSearch.value, adminSort: adminSort.value, adminOffset: 0 }); }
function pageAdmin(delta) { go({ adminOffset: adminOffset.value + delta * 25 }); }
function filterEmails() { go({ emailSearch: emailSearch.value, emailType: emailType.value, emailDelivery: emailDelivery.value, emailFrom: emailFrom.value, emailTo: emailTo.value, emailOffset: 0 }); }
function sortEmails(column) { go({ emailSort: column, emailDirection: emailSort.value === column && emailDirection.value === 'ascending' ? 'descending' : 'ascending', emailOffset: 0 }); }
function pageEmails(delta) { go({ emailOffset: emailOffset.value + delta * 25 }); }
async function openEmail(item) {
  const endpoint = base.value, id = item.id;
  selectedEmail.value = item; emailLoading.value = true; error.value = ''; modal.value = { type: 'email', email: item };
  try {
    const data = await request(`${endpoint}/emails/${encodeURIComponent(id)}`);
    if (base.value === endpoint && modal.value?.type === 'email' && modal.value.email.id === id) selectedEmail.value = data.email;
  } catch (e) { if (base.value === endpoint && modal.value?.type === 'email') { selectedEmail.value = null; showFailure(e); } }
  finally { if (base.value === endpoint && modal.value?.type === 'email') emailLoading.value = false; }
}
async function fetchReport(id) {
  const version = ++loadVersion;
  loading.value = true; error.value = ''; report.value = null; edit.value = false; comment.value = '';
  try {
    const [data, team] = await Promise.all([request(`${base.value}/reports/${encodeURIComponent(id)}`), internal.value ? request(`${base.value}/members`) : Promise.resolve(null)]);
    await activity();
    if (version === loadVersion) { report.value = data.report; if (team) members.value = team.members; }
  }
  catch (e) { if (version === loadVersion) showFailure(e); }
  finally { if (version === loadVersion) loading.value = false; }
}
async function connectFaultline() {
  const version = loadVersion, endpoint = base.value;
  busy.value = true; error.value = '';
  try { const data = await request(`${endpoint}/faultline`); if (version !== loadVersion) return; faultlineConnection.value = data; connectionText.value = ''; modal.value = { type: 'faultline-connect' }; }
  catch (e) { if (version === loadVersion) showFailure(e); } finally { busy.value = false; }
}
async function saveFaultline() {
  busy.value = true; error.value = '';
  try { const config = JSON.parse(connectionText.value); const result = await mutate(`${base.value}/faultline`, config, 'PUT'); faultlineConnection.value = { ...faultlineConnection.value, ...result }; modal.value = null; connectionText.value = ''; notice.value = 'FaultLine connected.'; }
  catch (e) { if (e instanceof SyntaxError) error.value = 'Paste the complete connection details from FaultLine.'; else showFailure(e); } finally { busy.value = false; }
}
async function reviewFaultline() {
  busy.value = true; error.value = '';
  const endpoint = base.value, id = report.value.id, version = loadVersion;
  try { const data = await request(`${endpoint}/faultline`); if (version === loadVersion && report.value?.id === id) { faultlineConnection.value = data; modal.value = { type: 'faultline-send' }; } }
  catch (e) { if (version === loadVersion) showFailure(e); } finally { busy.value = false; }
}
async function sendFaultline() {
  busy.value = true; error.value = '';
  const id = report.value.id, endpoint = base.value;
  try { const { report: updated, ...link } = await mutate(`${endpoint}/reports/${encodeURIComponent(id)}/faultline`, {}); if (report.value?.id === id && base.value === endpoint) report.value = { ...report.value, ...updated, faultline: link }; modal.value = null; notice.value = updated?.assigneeId === session.value?.identity.id && updated?.status === 'In progress' ? 'Sent to FaultLine. Assigned to you and marked In progress.' : 'Linked to FaultLine. The current assignment and status have been preserved.'; }
  catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function reviewResend() {
  busy.value = true; error.value = '';
  const endpoint = base.value, id = report.value.id, version = loadVersion;
  try { const data = await request(`${endpoint}/faultline`); if (version === loadVersion && report.value?.id === id) { faultlineConnection.value = data; modal.value = { type: 'faultline-resend', reportId: id }; } }
  catch (e) { if (version === loadVersion) showFailure(e); } finally { busy.value = false; }
}
async function reviewReopenIncident() {
  busy.value = true; error.value = '';
  const endpoint = base.value, id = report.value.id, version = loadVersion;
  try { const data = await request(`${endpoint}/faultline`); if (version === loadVersion && report.value?.id === id) { faultlineConnection.value = data; modal.value = { type: 'faultline-reopen', reportId: id }; } }
  catch (e) { if (version === loadVersion) showFailure(e); } finally { busy.value = false; }
}
async function reopenIncident() {
  const { reportId } = modal.value, endpoint = base.value;
  busy.value = true; error.value = '';
  try {
    await mutate(`${endpoint}/reports/${encodeURIComponent(reportId)}/faultline/reopenings`, {});
    // Reloaded so each reopening shows where it went.
    if (report.value?.id === reportId && base.value === endpoint) report.value = (await request(`${endpoint}/reports/${encodeURIComponent(reportId)}`)).report;
    modal.value = null;
    notice.value = 'The FaultLine incident is reopening with the new reason and files. Assigned to you and marked In progress.';
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function resendFaultline() {
  const { reportId } = modal.value, endpoint = base.value;
  busy.value = true; error.value = '';
  try {
    const { report: updated } = await mutate(`${endpoint}/reports/${encodeURIComponent(reportId)}/faultline/incidents`, {});
    // Reloaded so each reopening shows where it went.
    if (report.value?.id === reportId && base.value === endpoint) report.value = (await request(`${endpoint}/reports/${encodeURIComponent(reportId)}`)).report;
    modal.value = null;
    notice.value = updated?.assigneeId === session.value?.identity.id && updated?.status === 'In progress' ? 'Sent to FaultLine as a new incident. Assigned to you and marked In progress.' : 'Sent to FaultLine as a new incident. The current assignment and status have been preserved.';
  } catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function reviewBulk(type) {
  if (!internal.value || busy.value || !selectedRows.value.length) return;
  const endpoint = base.value, version = loadVersion;
  const entries = selectedRows.value.map(item => ({ report: { ...item }, state: type === 'bulk-send' && item.faultline ? 'skipped' : 'pending', message: '' }));
  error.value = '';
  modal.value = { type, endpoint, version, entries, patch: { status: '', priority: '', assigneeId: '' }, subscribers: [], collaborators: null, collaboratorError: '', customerComment: '', started: false, reviewLoading: type === 'bulk-send' };
  const job = modal.value;
  // Subscribers are picked from the project's collaborators. The other changes stay available if they cannot load.
  if (type === 'bulk-edit')
    request(`${endpoint}/collaborators`).then(data => { if (bulkCurrent(job)) job.collaborators = [...data.collaborators].sort((a, b) => String(a.name).localeCompare(String(b.name))); })
      .catch(e => { if (!bulkCurrent(job)) return; job.collaborators = []; job.collaboratorError = 'Collaborators could not be loaded, so subscribers cannot be added right now.'; if (e.status === 401 || e.status === 403) showFailure(e); });
  if (type === 'bulk-send') {
    busy.value = true;
    try { const data = await request(`${endpoint}/faultline`); if (!bulkCurrent(job)) return; faultlineConnection.value = data; job.reviewLoading = false; }
    catch (e) { if (version === loadVersion) showFailure(e); return; }
    finally { if (version === loadVersion) busy.value = false; }
  }
}
const bulkSubscriberOptions = computed(() => (modal.value?.collaborators || []).map(person => ({ value: person.id, label: person.name || person.email || person.id })));
function bulkCurrent(job) { return modal.value === job && job.version === loadVersion && job.endpoint === base.value && internal.value; }
async function runBulk() {
  const job = modal.value;
  if (busy.value || !bulkCurrent(job)) return;
  const changes = Object.fromEntries(Object.entries(job.patch).filter(([, value]) => value !== ''));
  const subscribers = job.type === 'bulk-edit' ? (job.collaborators || []).filter(person => job.subscribers.includes(person.id)) : [];
  if (job.type === 'bulk-edit' && !Object.keys(changes).length && !subscribers.length) return;
  if (changes.assigneeId === 'unassigned') changes.assigneeId = null;
  job.started = true; busy.value = true;
  try {
    for (const entry of job.entries.filter(item => ['pending', 'failed'].includes(item.state) && !item.conflict)) {
      if (!bulkCurrent(job)) break;
      entry.state = 'working'; entry.message = '';
      try {
        const path = `${job.endpoint}/reports/${encodeURIComponent(entry.report.id)}`;
        const closes = ['Closed', 'Resolved'].includes(changes.status) && changes.status !== entry.report.status;
        // Subscribing first means people added here also get the email when this edit resolves or closes the report.
        // Subscribing is idempotent, so retrying a failed report repeats it safely. The reporter already gets updates.
        const reporter = entry.report.reporter?.kind === 'collaborator' ? entry.report.reporter.id : null, added = [];
        for (const person of subscribers.filter(item => item.id !== reporter)) {
          await mutate(`${path}/subscribers`, { collaboratorId: person.id });
          if (!bulkCurrent(job)) break;
          added.push(person.name);
        }
        if (!bulkCurrent(job)) break;
        const result = job.type === 'bulk-send'
          ? await mutate(`${path}/faultline`, {})
          : Object.keys(changes).length ? await mutate(path, { ...changes, version: entry.report.version, ...(closes ? { customerComment: job.customerComment } : {}) }, 'PATCH') : {};
        if (!bulkCurrent(job)) break;
        const updated = { ...entry.report, ...result.report };
        if (job.type === 'bulk-send') { const { report: ignored, ...link } = result; updated.faultline = link; }
        entry.report = updated; entry.state = 'done';
        entry.message = job.type === 'bulk-send' ? 'Sent to FaultLine' : [
          added.length ? `Subscribed ${added.join(', ')}.` : '',
          subscribers.some(item => item.id === reporter) ? `${entry.report.reporter.name} reported it and already gets its updates.` : '',
          Object.keys(changes).length ? (closes ? 'Updated; emails queued.' : 'Updated.') : '',
        ].filter(Boolean).join(' ');
        rows.value = rows.value.map(item => item.id === updated.id ? updated : item);
        selectedReports.value = selectedReports.value.filter(id => id !== updated.id);
      } catch (e) {
        if (!bulkCurrent(job)) break;
        entry.state = 'failed'; entry.conflict = job.type === 'bulk-edit' && e.code === 'VERSION_CONFLICT';
        entry.message = e.message;
        if (e.status === 401 || e.status === 403) { showFailure(e); selectedReports.value = []; break; }
      }
    }
  } finally { if (job.version === loadVersion) busy.value = false; }
}
async function refreshBulkEntry(entry) {
  const job = modal.value;
  if (busy.value || !bulkCurrent(job)) return;
  busy.value = true;
  try {
    const data = await request(`${job.endpoint}/reports/${encodeURIComponent(entry.report.id)}`);
    if (!bulkCurrent(job)) return;
    entry.report = data.report; entry.conflict = false;
    entry.message = 'Latest values loaded. Review them before retrying.';
    rows.value = rows.value.map(item => item.id === data.report.id ? data.report : item);
  } catch (e) { if (bulkCurrent(job)) { entry.message = e.message; if (e.status === 401 || e.status === 403) showFailure(e); } }
  finally { if (job.version === loadVersion) busy.value = false; }
}
function editAutoPromotion() {
  error.value = '';
  modal.value = { type: 'faultline-auto', autoPromote: !!faultlineConnection.value?.autoPromote, endpoint: base.value, version: loadVersion };
}
async function saveAutoPromotion() {
  const job = modal.value;
  if (busy.value || !bulkCurrent(job)) return;
  busy.value = true; error.value = '';
  try {
    const data = await mutate(`${job.endpoint}/faultline`, { autoPromote: job.autoPromote }, 'PATCH');
    if (!bulkCurrent(job)) return;
    faultlineConnection.value = { ...faultlineConnection.value, ...data }; modal.value = null; notice.value = 'Automatic promotion saved.';
  } catch (e) { if (bulkCurrent(job)) showFailure(e); }
  finally { if (job.version === loadVersion) busy.value = false; }
}
function openNewBug() {
  // A draft belongs to one person and project; anyone else starts empty.
  const owner = `${session.value.identity.kind}:${session.value.identity.id}`;
  if (!newBug.value || newBug.value.projectId !== projectId.value || newBug.value.owner !== owner) newBug.value = { owner, projectId: projectId.value, clientReportId: crypto.randomUUID(), description: '', attachments: [] };
  error.value = ''; modal.value = { type: 'new-bug' };
}
async function addBugFiles(event) {
  const files = [...event.target.files]; event.target.value = '';
  const problem = attachmentProblem(newBug.value.attachments, files);
  if (problem) { error.value = problem; return; }
  try { newBug.value.attachments = [...newBug.value.attachments, ...await Promise.all(files.map(readAttachment))]; error.value = ''; }
  catch (e) { error.value = e.message; }
}
async function createBug() {
  if (!newBug.value.description.trim()) return;
  busy.value = true; error.value = '';
  try {
    const { clientReportId, description, attachments } = newBug.value;
    const data = await mutate(`${base.value}/dashboard-reports`, { clientReportId, description, attachments: attachments.map(({ name, data }) => ({ name, data })) });
    newBug.value = null; busy.value = false; modal.value = null;
    await go({ view: 'reports', reportId: data.report.id, evidence: 'image', original: false });
    notice.value = 'Bug created.';
  } catch (e) { showFailure(e); }
  finally { busy.value = false; }
}
function beginReopen() {
  // A draft belongs to one report and survives closing the dialog until it is sent.
  if (reopenDraft.value?.reportId !== report.value.id) reopenDraft.value = { reportId: report.value.id, requestId: crypto.randomUUID(), reason: '', attachments: [] };
  error.value = ''; modal.value = { type: 'reopen' };
}
async function addReopenFiles(event) {
  const files = [...event.target.files]; event.target.value = '';
  const problem = attachmentProblem(reopenDraft.value.attachments, files);
  if (problem) { error.value = problem; return; }
  try { reopenDraft.value.attachments = [...reopenDraft.value.attachments, ...await Promise.all(files.map(readAttachment))]; error.value = ''; }
  catch (e) { error.value = e.message; }
}
async function submitReopen() {
  const draft = reopenDraft.value;
  if (!draft?.reason.trim()) return;
  busy.value = true; error.value = '';
  try {
    const data = await mutate(`${base.value}/reports/${encodeURIComponent(draft.reportId)}/reopen`, { requestId: draft.requestId, version: report.value.version, reason: draft.reason, attachments: draft.attachments.map(({ name, data }) => ({ name, data })) });
    if (report.value?.id === draft.reportId) report.value = { ...report.value, ...data.report };
    reopenDraft.value = null; modal.value = null;
    notice.value = internal.value && report.value.faultline ? 'Report reopened. In the FaultLine section, choose whether to reopen its FaultLine incident or send it as a new one.' : 'Report reopened.';
  } catch (e) {
    if (e.code === 'VERSION_CONFLICT' || e.code === 'NOT_REOPENABLE') {
      try { const data = await request(`${base.value}/reports/${encodeURIComponent(draft.reportId)}`); report.value = data.report; }
      catch { /* The original error explains what to do next. */ }
      error.value = e.code === 'NOT_REOPENABLE' ? 'This report is already open. Your text is kept if you need it later.' : 'This report changed. The latest version is loaded; review it and reopen again.';
      if (e.code === 'NOT_REOPENABLE') modal.value = null;
    } else showFailure(e);
  } finally { busy.value = false; }
}
function beginAddition() {
  // Like a reopen draft, it survives closing the dialog until it is sent.
  if (additionDraft.value?.reportId !== report.value.id) additionDraft.value = { reportId: report.value.id, requestId: crypto.randomUUID(), text: '', attachments: [] };
  error.value = ''; modal.value = { type: 'addition' };
}
async function addAdditionFiles(event) {
  const files = [...event.target.files]; event.target.value = '';
  const problem = attachmentProblem(additionDraft.value.attachments, files);
  if (problem) { error.value = problem; return; }
  try { additionDraft.value.attachments = [...additionDraft.value.attachments, ...await Promise.all(files.map(readAttachment))]; error.value = ''; }
  catch (e) { error.value = e.message; }
}
async function submitAddition() {
  const draft = additionDraft.value;
  if (!draft?.text.trim() && !draft?.attachments.length) return;
  busy.value = true; error.value = '';
  try {
    const data = await mutate(`${base.value}/reports/${encodeURIComponent(draft.reportId)}/additions`, { requestId: draft.requestId, text: draft.text, attachments: draft.attachments.map(({ name, data }) => ({ name, data })) });
    if (report.value?.id === draft.reportId) report.value = data.report;
    additionDraft.value = null; modal.value = null; notice.value = 'Information added to the report.';
  } catch (e) {
    if (e.code === 'ADDITION_LIMIT') {
      try { report.value = (await request(`${base.value}/reports/${encodeURIComponent(draft.reportId)}`)).report; }
      catch { /* The original error explains what happened. */ }
      error.value = `${e.message} Your text is kept if you need it later.`;
    } else showFailure(e);
  } finally { busy.value = false; }
}
function beginEdit() { customerComment.value = ''; patch.value = { status: report.value.status, priority: report.value.priority, assigneeId: report.value.assigneeId || '' }; edit.value = true; conflict.value = false; error.value = ''; }
async function saveReport(confirmed = false) {
  if (closingReport.value && confirmed !== true) { modal.value = { type: 'status-update' }; return; }
  const notifyReporter = closingReport.value;
  busy.value = true; error.value = '';
  try {
    const data = await mutate(`${base.value}/reports/${encodeURIComponent(report.value.id)}`, { ...patch.value, ...(closingReport.value ? { customerComment: customerComment.value } : {}), assigneeId: patch.value.assigneeId || null, version: report.value.version }, 'PATCH');
    report.value = { ...report.value, ...data.report }; edit.value = false; conflict.value = false; notice.value = notifyReporter ? `Report updated. ${queuedNotice.value}` : 'Report updated.'; modal.value = null; customerComment.value = '';
  } catch (e) { if (e.status === 409) { conflict.value = true; error.value = 'Someone updated this report. Your edits are preserved. Load the latest values before trying again.'; } else showFailure(e); }
  finally { busy.value = false; }
}
function beginUpdate() {
  if (manualUpdate.value?.reportId !== report.value.id) manualUpdate.value = { reportId: report.value.id, requestId: crypto.randomUUID(), version: report.value.version, comment: '' };
  updateConflict.value = manualUpdate.value.version !== report.value.version;
  error.value = ''; modal.value = { type: 'manual-update' };
}
async function refreshUpdateDetails() {
  busy.value = true; error.value = '';
  try { const data = await request(`${base.value}/reports/${encodeURIComponent(report.value.id)}`); report.value = data.report; manualUpdate.value.version = data.report.version; manualUpdate.value.requestId = crypto.randomUUID(); updateConflict.value = false; }
  catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function sendUpdate() {
  if (!manualUpdate.value?.comment.trim()) return;
  busy.value = true; error.value = '';
  try {
    const data = await mutate(`${base.value}/reports/${encodeURIComponent(report.value.id)}/updates`, manualUpdate.value);
    report.value.updates = data.updates; manualUpdate.value = null; modal.value = null; notice.value = `Update saved. ${queuedNotice.value}`;
  } catch (e) { if (e.code === 'VERSION_CONFLICT') updateConflict.value = true; showFailure(e); }
  finally { busy.value = false; }
}
async function refreshNotifications() {
  busy.value = true; error.value = '';
  const id = report.value.id, endpoint = base.value;
  try { const data = await request(`${endpoint}/reports/${encodeURIComponent(id)}`); if (report.value?.id === id && endpoint === base.value) report.value.updates = data.report.updates; }
  catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function retryNotification(id) {
  busy.value = true; error.value = '';
  try { const data = await mutate(`${base.value}/reports/${encodeURIComponent(report.value.id)}/updates/${encodeURIComponent(id)}/retry`, {}); report.value.updates = data.updates; notice.value = 'Email queued for retry.'; }
  catch (e) { showFailure(e); } finally { busy.value = false; }
}
async function refreshConflict() {
  busy.value = true;
  try { const data = await request(`${base.value}/reports/${encodeURIComponent(report.value.id)}`); report.value = data.report; conflict.value = false; error.value = ''; notice.value = 'Latest saved values loaded. Your proposed changes are still in the form; review them before saving.'; }
  catch (e) { showFailure(e); }
  finally { busy.value = false; }
}
async function addComment() {
  if (!comment.value.trim()) return;
  busy.value = true; error.value = '';
  try { const data = await mutate(`${base.value}/reports/${encodeURIComponent(report.value.id)}/comments`, { body: comment.value }); report.value.comments = [...(report.value.comments || []), data.comment]; comment.value = ''; notice.value = 'Internal comment added.'; }
  catch (e) { showFailure(e); }
  finally { busy.value = false; }
}
async function keyAction(action, person) {
  busy.value = true; error.value = ''; notice.value = '';
  const path = action === 'issue' ? `${base.value}/collaborators/${encodeURIComponent(person.id)}/keys` : action === 'revoke-access' ? `${base.value}/collaborators/${encodeURIComponent(person.id)}/revoke-access` : `${base.value}/keys/${encodeURIComponent(person.key.id)}/${action}`;
  try { await mutate(path, {}); modal.value = null; await load(); notice.value = action === 'revoke-access' ? 'Reporting access and keys revoked for this project.' : action === 'revoke' ? 'Key revoked.' : 'Delivery requested. The row shows its current delivery state.'; }
  catch (e) { showFailure(e); modal.value = null; }
  finally { busy.value = false; }
}
async function setReportScope(person, reportScope) {
  busy.value = true; error.value = ''; notice.value = '';
  try { await mutate(`${base.value}/collaborators/${encodeURIComponent(person.id)}/report-access`, { reportScope }, 'PUT'); modal.value = null; await load(); notice.value = reportScope === 'all' ? `${person.name} can now see every report in this project.` : `${person.name} now sees only their own and subscribed reports.`; }
  catch (e) { showFailure(e); modal.value = null; }
  finally { busy.value = false; }
}
// Subscribers are chosen from the project's collaborators, leaving out the reporter and anyone already subscribed.
async function beginSubscribe() {
  const id = report.value.id, endpoint = base.value;
  busy.value = true; error.value = '';
  try {
    const { collaborators } = await request(`${endpoint}/collaborators`);
    if (report.value?.id !== id || base.value !== endpoint) return;
    const taken = new Set((report.value.subscribers || []).map(person => person.id));
    const reporter = report.value.reporter?.kind === 'collaborator' ? report.value.reporter.id : null;
    const options = collaborators.filter(person => person.id !== reporter && !taken.has(person.id)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    modal.value = { type: 'subscribe', options, collaboratorId: options[0]?.id || '' };
  } catch (e) { showFailure(e); }
  finally { busy.value = false; }
}
async function subscribe() {
  const id = report.value.id, person = modal.value.options.find(item => item.id === modal.value.collaboratorId);
  if (!person) return;
  busy.value = true; error.value = '';
  try { const data = await mutate(`${base.value}/reports/${encodeURIComponent(id)}/subscribers`, { collaboratorId: person.id }); if (report.value?.id === id) report.value.subscribers = data.subscribers; modal.value = null; notice.value = `${person.name} will receive this report's updates.`; }
  catch (e) { if (e.status === 401 || e.status === 403) { modal.value = null; showFailure(e); } else error.value = e.message; }
  finally { busy.value = false; }
}
async function unsubscribe(person) {
  const id = report.value.id;
  busy.value = true; error.value = '';
  try { const data = await mutate(`${base.value}/reports/${encodeURIComponent(id)}/subscribers/${encodeURIComponent(person.id)}`, undefined, 'DELETE'); if (report.value?.id === id) report.value.subscribers = data.subscribers; notice.value = `${person.name || 'The subscriber'} no longer receives this report's updates.`; }
  catch (e) { showFailure(e); }
  finally { busy.value = false; }
}
async function retentionAction(item, action) {
  busy.value = true; error.value = '';
  try {
    // Reopening asks why, so it happens on the report itself.
    if (action === 'reopen') { busy.value = false; await go({ view: 'reports', reportId: item.id, evidence: 'image', original: false }); if (report.value?.id === item.id && reopenable.value) beginReopen(); return; }
    await mutate(`${base.value}/retention/${encodeURIComponent(item.id)}/retry`, {});
    await load(); notice.value = 'Cleanup retry requested.';
  } catch (e) { showFailure(e); }
  finally { busy.value = false; }
}
async function authorize() {
  authBusy.value = true; authError.value = '';
  try {
    if (!connect || !window.opener) throw new Error('Open reporting access from the website’s reporting icon.');
    const data = await mutate('/api/widget/authorize', connect);
    window.opener.postMessage({ type: 'bugreporter:authorization', nonce: connect.nonce, code: data.code }, connect.origin);
    connected.value = true;
  } catch (e) { authError.value = e.message; }
  finally { authBusy.value = false; }
}
onMounted(async () => {
  if (!isConnect) history.scrollRestoration = 'manual';
  window.addEventListener('popstate', restoreLocation);
  window.addEventListener('pagehide', saveScroll);
  request('/api/config').then(data => { fixtureMode.value = data.fixtureMode === true; }).catch(() => {});
  await loadSession();
});
onUnmounted(() => { window.removeEventListener('popstate', restoreLocation); window.removeEventListener('pagehide', saveScroll); history.scrollRestoration = previousScrollRestoration; });
</script>

<template>
  <div v-if="booting" class="auth-shell" role="status">Loading reporting access…</div>
  <main v-else-if="!session" class="auth-shell">
    <h1>Bug Reporter</h1><p>Sign in to report and review website problems.</p>
    <p v-if="authError" class="message error" role="alert">{{ authError }}</p>
    <button class="primary full" @click="odinLogin">Sign in with Odin</button>
    <div class="separator">or use a collaborator key</div>
    <form @submit.prevent="signIn('/api/auth/key', { key: key.trim() })">
      <label>One-time key<input v-model="key" autocomplete="one-time-code" required :disabled="authBusy"></label>
      <button class="primary full" :disabled="authBusy || !key.trim()">{{ authBusy ? 'Checking access…' : 'Continue with key' }}</button>
    </form>
    <details><summary>About collaborator access</summary><p>An internal project member can email a key to your recorded collaborator address. Unused keys expire after 7 days. A key also restores the other projects that gave you access at the same address. Sign-in ends after 30 days without activity or when you sign out; your project access stays until a project member removes it.</p></details>
    <details v-if="fixtureMode"><summary>Local synthetic test identities</summary><p>Fixture mode is enabled on this local server.</p><div class="stack"><button v-for="id in ['member-a', 'member-b', 'collaborator-a', 'collaborator-b', 'outsider']" :key="id" :disabled="authBusy" @click="signIn('/api/dev/login', { identityId: id })">{{ id }}</button></div></details>
    <button v-if="authError" class="full" @click="loadSession">Check existing access again</button>
  </main>
  <main v-else-if="isConnect" class="auth-shell">
    <h1>Connect reporting access</h1><p>Signed in as {{ session.identity.name }}.</p>
    <p v-if="authError" class="message error" role="alert">{{ authError }}</p>
    <template v-if="connected"><p role="status">Access connected. Return to your website to enable reporting.</p><button @click="closePopup">Close this window</button></template>
    <template v-else-if="connect"><dl><dt>Website</dt><dd class="break">{{ connect.origin }}</dd><dt>Project</dt><dd>{{ session.projects.find(p => p.id === connect.projectId)?.name || 'Not connected yet' }}</dd></dl>
      <template v-if="session.projects.some(p => p.id === connect.projectId)"><p>Connecting access does not start log collection. Enable reporting on the website when you are ready.</p><button class="primary full" :disabled="authBusy" @click="authorize">{{ authBusy ? 'Connecting…' : 'Connect website' }}</button></template>
      <form v-else-if="session.identity.kind === 'collaborator'" @submit.prevent="addProjectKey"><p>Enter the one-time key you received for this project. Your other projects stay connected.</p><label>One-time key<input v-model="key" autocomplete="one-time-code" required :disabled="authBusy"></label><button class="primary full" :disabled="authBusy || !key.trim()">{{ authBusy ? 'Checking access…' : 'Add project access' }}</button></form>
      <p v-else class="message error">Your access does not include this project.</p></template>
    <p v-else class="message error">This reporting link is incomplete. Open access from the website’s reporting icon.</p>
    <button class="full" @click="logout">Sign out</button>
  </main>
  <div v-else class="app-shell">
    <header class="app-header"><div class="product-title"><strong>Bug Reporter:</strong><button class="project-link" :disabled="busy || !(session.projects.length || availableProjects.length)" aria-haspopup="dialog" @click="openProjectSelector"><Icon name="project"/><span>{{ project?.name || 'No assigned project' }}</span><Icon name="chevron"/></button></div><div class="identity"><span>{{ session.identity.name }}</span><span v-if="fixtureMode" class="badge">Synthetic fixture</span><ThemeToggle/><button :disabled="busy" @click="logout">Sign out</button></div></header>
    <aside class="navigation">
      <div v-if="project?.sites?.length" class="website-links"><a v-for="site in project.sites" :key="site.id" :href="site.origin" target="_blank" rel="noopener">Open website<span v-if="project.sites.length > 1"> · {{ site.id }}</span> ↗</a><p class="small muted">Use the bug icon on the website to report an issue. Review your reports here.</p></div>
      <nav aria-label="Project" :inert="busy"><a :href="href({ view: 'reports', reportId: '' })" :aria-current="screen === 'reports' ? 'page' : undefined" @click="follow($event, { view: 'reports', reportId: '' })"><Icon name="inbox"/>{{ reportsHeading }}</a><template v-if="internal"><a :href="href({ view: 'collaborators', reportId: '' })" :aria-current="screen === 'collaborators' ? 'page' : undefined" @click="follow($event, { view: 'collaborators', reportId: '' })"><Icon name="people"/>Collaborator access</a><a :href="href({ view: 'emails', reportId: '' })" :aria-current="screen === 'emails' ? 'page' : undefined" @click="follow($event, { view: 'emails', reportId: '' })"><Icon name="mail"/>Email log</a><a :href="href({ view: 'retention', reportId: '' })" :aria-current="screen === 'retention' ? 'page' : undefined" @click="follow($event, { view: 'retention', reportId: '' })"><Icon name="archive"/>Closed reports</a><a :href="href({ view: 'settings', reportId: '' })" :aria-current="screen === 'settings' ? 'page' : undefined" @click="follow($event, { view: 'settings', reportId: '' })"><Icon name="settings"/>Project settings</a></template></nav>
    </aside>
    <main class="workspace" :aria-busy="loading">
      <div v-if="!project" class="empty"><h1>No project access</h1><template v-if="availableProjects.length"><p>Your Odin projects are not set up in Bug Reporter yet.</p><button class="primary" @click="openProjectSelector"><Icon name="plus"/>Set up a project</button></template><p v-else>You need a project assignment or collaborator invitation to view reports.</p></div>
      <template v-else>
        <div v-if="error" class="message error" role="alert">{{ error }} <button v-if="!report" @click="load">Retry</button></div>
        <p v-if="notice" class="message" role="status">{{ notice }}</p>
        <div v-if="loading" class="empty" role="status">Loading…</div>
        <template v-else-if="report">
          <a class="back action-link" :href="href({ view: 'reports', reportId: '' })" @click="follow($event, { view: 'reports', reportId: '' })"><Icon name="back"/>All reports</a>
          <div class="detail-grid"><section class="evidence">
            <div class="row wrap"><span class="mono muted">{{ report.id }}</span><span v-if="content" class="badge content"><Icon name="text"/>Content</span><span class="badge" :class="{ reopened: report.status === 'Reopened' }"><Icon v-if="report.status === 'Reopened'" name="retry"/>{{ report.status }}</span></div>
            <h1 class="description">{{ reportTitle(report) }}</h1><p class="muted">Reported by {{ report.reporter?.name }} · {{ date(report.createdAt) }}</p>
            <section v-if="report.metadata?.summary" class="report-summary" aria-label="Report summary"><p>{{ report.metadata.summary }}</p><div v-if="report.metadata.category || report.metadata.tags?.length" class="row wrap"><span v-if="report.metadata.category" class="badge">{{ report.metadata.category }}</span><span v-for="tag in report.metadata.tags || []" :key="tag" class="metadata-tag">{{ tag }}</span></div></section>
            <section v-if="!content" class="report-description" aria-label="Reporter description"><h2>Description</h2><div v-if="safeDescription" class="rich-description" v-html="safeDescription"></div><p v-else class="plain-description">{{ report.description }}</p></section>
            <section v-else-if="content.note" class="report-description" aria-label="Note from the reporter"><h2>Note</h2><p class="plain-description">{{ content.note }}</p></section>
            <section v-if="content?.changeSet?.length" class="report-description" aria-labelledby="change-set-heading"><h2 id="change-set-heading">Sent with {{ content.changeSet.length }} other {{ content.changeSet.length === 1 ? 'page' : 'pages' }}</h2><ul class="change-set"><li v-for="item in content.changeSet" :key="item.id"><a class="action-link" :href="href(reportRoute(item.id))" @click="follow($event, reportRoute(item.id))">{{ item.title }}</a><span class="sub">{{ [item.pageUrl, item.status].filter(Boolean).join(' · ') }}</span></li></ul></section>
            <section v-if="report.attachments?.length" class="report-attachments" aria-label="Attachments"><h2><Icon name="attach"/>Attachments · {{ report.attachments.length }}</h2><ul class="attachment-list"><li v-for="item in report.attachments" :key="item.id"><Icon :name="item.mediaType.startsWith('image/') ? 'image' : 'file'"/><a class="attachment-name" :href="item.url + (item.preview ? '?inline=1' : '')" target="_blank" rel="noopener" :title="item.name">{{ item.name }}</a><span class="muted small">{{ fileSize(item.size) }}</span><a class="icon-link" :href="item.url" :download="item.name" :aria-label="`Download ${item.name}`"><Icon name="download"/></a></li></ul></section>
            <section class="conversation" aria-labelledby="comments-heading">
              <div class="row between wrap"><h2 id="comments-heading" class="icon-heading"><Icon name="comment"/>Comments</h2><div class="row wrap"><button v-if="internal && commentsView === 'public' && report.updates?.some(item => item.delivery === 'queued' || item.copies?.some(copy => copy.delivery === 'queued'))" :disabled="busy" @click="refreshNotifications"><Icon name="retry"/>Refresh delivery</button><div class="row choice" role="group" aria-label="Comment order"><button :aria-pressed="!newestFirst" @click="selectOrder(false)"><Icon name="sort-up"/>Oldest first</button><button :aria-pressed="newestFirst" @click="selectOrder(true)"><Icon name="sort-down"/>Newest first</button></div></div></div>
              <div v-if="internal" class="tabs" role="group" aria-label="Comment audience"><button :aria-pressed="commentsView === 'public'" @click="selectComments('public')"><Icon name="people"/>Public · {{ publicComments.length }}</button><button :aria-pressed="commentsView === 'internal'" @click="selectComments('internal')"><Icon name="lock"/>Internal · {{ report.comments?.length || 0 }}</button></div>
              <div v-if="!internal || commentsView === 'public'" class="thread"><p v-if="internal" class="small muted">{{ report.subscribers?.length ? 'The reporter and subscribers see these comments.' : 'The reporter sees these comments.' }}</p><p v-if="!publicComments.length" class="muted">No comments yet.</p>
                <article v-for="entry in ordered(publicComments)" :key="entry.key" class="comment" :class="entry.kind"><div class="row wrap"><strong>{{ entry.author }}</strong><span class="pill kind"><Icon :name="entry.icon"/>{{ entry.label }}</span><span v-if="entry.kind === 'update' && entry.item.priority" class="pill">{{ entry.item.priority }} priority</span><span v-if="entry.item.source === 'email'" class="pill"><Icon name="mail"/>By email</span><time class="muted small" :datetime="entry.item.createdAt">{{ date(entry.item.createdAt) }}</time><span v-if="internal && entry.kind === 'update'" class="pill"><Icon name="mail"/>{{ entry.item.copies ? `${report.reporter?.name || 'Reporter'}: ` : '' }}{{ deliveryLabel(entry.item.delivery) }}</span><button v-if="internal && entry.kind === 'update' && entry.item.delivery === 'failed'" :disabled="busy" @click="retryNotification(entry.item.id)"><Icon name="retry"/>Retry email</button><template v-for="copy in (internal && entry.kind === 'update' && entry.item.copies) || []" :key="copy.id"><span class="pill"><Icon name="mail"/>{{ copy.recipient.name || 'Subscriber' }}: {{ deliveryLabel(copy.delivery) }}</span><button v-if="copy.delivery === 'failed'" :disabled="busy" @click="retryNotification(copy.id)"><Icon name="retry"/>Retry email to {{ copy.recipient.name || 'subscriber' }}</button></template><span v-if="internal && entry.item.faultline" class="pill"><Icon :name="entry.item.faultline.status === 'added' ? 'check' : 'retry'"/>{{ reopeningLabel(entry.item) }}</span></div><div v-if="entry.html" class="public-comment markdown" v-html="entry.html"></div><p v-if="internal && entry.item.faultline?.error" class="small error-text">{{ entry.item.faultline.error }}</p><ul v-if="entry.attachments.length" class="attachment-list" :aria-label="`Files from ${entry.author}`"><li v-for="file in entry.attachments" :key="file.id"><Icon :name="file.mediaType.startsWith('image/') ? 'image' : 'file'"/><a class="attachment-name" :href="file.url + (file.preview ? '?inline=1' : '')" target="_blank" rel="noopener">{{ file.name }}</a><span class="muted small">{{ fileSize(file.size) }}</span><a class="icon-link" :href="file.url" :download="file.name" :aria-label="`Download ${file.name}`"><Icon name="download"/></a></li></ul></article>
              </div>
              <div v-else class="thread"><p class="small muted">Only internal project members can read these comments.</p><template v-if="!newestFirst"><article v-for="item in ordered(internalComments)" :key="item.id" class="comment"><strong>{{ item.authorName }}</strong><span class="muted small"> · {{ date(item.createdAt) }}</span><div class="internal-comment markdown" v-html="item.html"></div></article></template><form @submit.prevent="addComment"><RichText v-model="comment" :limit="COMMENT_LIMIT" :disabled="busy">Add an internal comment</RichText><button class="primary" :disabled="busy || !comment.trim() || comment.length > COMMENT_LIMIT">Add comment</button></form><template v-if="newestFirst"><article v-for="item in ordered(internalComments)" :key="item.id" class="comment"><strong>{{ item.authorName }}</strong><span class="muted small"> · {{ date(item.createdAt) }}</span><div class="internal-comment markdown" v-html="item.html"></div></article></template></div>
            </section>
            <template v-if="content">
              <div class="tabs" role="group" aria-label="Report evidence"><button aria-pressed="true"><Icon name="text"/>Changes · {{ edits.length }}</button></div>
              <p v-if="!capture" class="empty compact">No screenshots were sent with these changes.</p>
              <div v-else class="content-screenshots">
                <div class="row wrap between image-controls"><div v-if="content.captures.length > 1" class="row wrap" role="group" aria-label="Screenshot"><button v-for="(item, index) in content.captures" :key="item.id" :aria-pressed="item.id === capture.id" @click="pickCapture(item.id)">Screenshot {{ index + 1 }}</button></div><div class="row" role="group" aria-label="Before or after the changes"><button :aria-pressed="!originalImage" @click="selectOriginal(false)">After</button><button :aria-pressed="originalImage" @click="selectOriginal(true)">Before</button></div></div>
                <p v-if="content.captures.length > 1" class="small muted">Taken {{ date(capture.capturedAt) }}<template v-if="boxedChanges"> · Boxes for changes {{ boxedChanges }}</template></p>
                <p v-if="content.alsoShows?.length" class="small">The after screenshots also show changes from <template v-for="(id, index) in content.alsoShows" :key="id">{{ joiner(index, content.alsoShows.length) }}<a class="mono break" :href="href(reportRoute(id))" @click="follow($event, reportRoute(id))">{{ id }}</a></template>.</p>
                <p v-if="imageFailed" class="message error" role="alert">The screenshot could not be loaded. <button @click="retryImage">Retry image</button></p>
                <div v-else ref="contentFrame" class="content-frame"><button class="image-button" aria-label="Expand screenshot" @click="modal = { type: 'image' }; imageActual = false"><span class="content-image"><img :src="currentImage" :width="capture[side].width" :height="capture[side].height" :alt="imageAlt" @load="revealHighlight" @error="imageFailed = true"><span v-if="highlight" ref="editHighlight" class="edit-highlight" :style="highlight"></span></span></button></div>
                <button @click="modal = { type: 'image' }; imageActual = false"><Icon name="expand"/>Zoom screenshot</button>
              </div>
              <section v-for="group in editGroups" :key="group.heading" class="content-changes" :aria-label="group.heading"><h3>{{ group.heading }}</h3>
                <ol class="content-edits"><li v-for="change in group.items" :key="change.id" :class="{ selected: change.id === selectedEdit }">
                  <component :is="change.box ? 'button' : 'div'" class="content-edit-head" :aria-pressed="change.box ? change.id === selectedEdit : undefined" @click="change.box && selectEdit(change)"><span v-if="change.box" class="sr-only">Show on screenshot: </span><span class="edit-number">{{ change.number }}</span><span class="edit-place"><strong>{{ change.place }}</strong><span v-if="change.element?.heading" class="sub">Under “{{ change.element.heading }}”</span></span><Icon v-if="change.box" name="image"/></component>
                  <p class="content-diff"><template v-for="(part, index) in change.parts" :key="index"><del v-if="part.removed">{{ part.value }}</del><ins v-else-if="part.added">{{ part.value }}</ins><template v-else>{{ part.value }}</template></template></p>
                  <p v-if="change.statusLabel || (change.target === 'text' && !change.box)" class="row wrap edit-notes"><span v-if="change.statusLabel" class="badge caution">{{ change.statusLabel }}</span><span v-if="change.target === 'text' && !change.box" class="small muted">Not visible in the screenshots</span></p>
                  <p v-if="change.supersedes" class="small">Replaces wording sent in <a class="mono break" :href="href(reportRoute(change.supersedes.reportId))" @click="follow($event, reportRoute(change.supersedes.reportId))">{{ change.supersedes.reportId }}</a></p>
                  <dl v-if="change.element" class="edit-hints"><dt>Selector</dt><dd class="mono">{{ change.element.selector }}</dd><template v-if="change.sources.length"><dt>Source</dt><dd class="mono"><span v-for="[name, value] in change.sources" :key="name">{{ name }}="{{ value }}"</span></dd></template></dl>
                  <details v-if="change.beforeHtml != null"><summary>Original and new markup</summary><span class="field-label">Original</span><pre class="snippet mono">{{ change.beforeHtml }}</pre><span class="field-label">New</span><pre class="snippet mono">{{ change.afterHtml }}</pre></details>
                </li></ol>
              </section>
            </template>
            <template v-else>
            <div class="tabs" role="group" aria-label="Report evidence"><button :aria-pressed="evidenceView === 'image'" @click="selectEvidence('image')"><Icon name="image"/>Screenshot</button><button :aria-pressed="evidenceView === 'logs'" @click="selectEvidence('logs')"><Icon name="terminal"/>Console · {{ report.logs?.length || 0 }}</button><button v-if="trail.length" :aria-pressed="evidenceView === 'pages'" @click="selectEvidence('pages')"><Icon name="numbered"/>Pages · {{ trail.length }}</button></div>
            <p v-if="evidenceView === 'image' && !report.imageUrl" class="empty compact">This bug was created in Bug Reporter, so it has no screenshot or console capture.</p><div v-else-if="evidenceView === 'image'"><div v-if="report.originalImageUrl" class="row image-controls"><button :aria-pressed="!originalImage" @click="selectOriginal(false)">Annotated</button><button :aria-pressed="originalImage" @click="selectOriginal(true)">Original capture</button></div><p v-if="imageFailed" class="message error" role="alert">The screenshot could not be loaded. <button @click="retryImage">Retry image</button></p><button v-else class="image-button" aria-label="Expand screenshot" @click="modal = { type: 'image' }; imageActual = false"><img :src="currentImage" @error="imageFailed = true" :alt="originalImage ? 'Original captured page' : 'Captured page with reporter annotations'"></button><button @click="modal = { type: 'image' }; imageActual = false"><Icon name="expand"/>Zoom screenshot</button></div>
            <div v-else-if="evidenceView === 'logs'">
              <p class="message">{{ report.logs?.length || 0 }} entries · {{ ((report.completeness?.bytes || 0) / 1024).toFixed(1) }} KiB. <template v-if="report.completeness?.droppedEntries || report.completeness?.shortenedValues">Truncated: {{ report.completeness.droppedEntries || 0 }} entries dropped; {{ report.completeness.shortenedValues || 0 }} values shortened.</template><template v-else>No truncation recorded.</template></p>
              <p v-if="!report.logs?.length" class="empty">No console entries were captured.</p><ol v-else class="console"><li v-for="(entry, index) in report.logs" :key="index"><div class="muted small">{{ entry.level || entry.type || 'log' }} · {{ entry.timestamp || entry.time || '' }}</div><pre>{{ logText(entry) }}</pre></li></ol>
            </div>
            <div v-else-if="evidenceView === 'pages'"><p class="muted small">Pages this tab visited while reporting was on, oldest first.</p><p v-if="droppedPages" class="muted small">{{ droppedPages }} earlier {{ droppedPages === 1 ? 'page was' : 'pages were' }} dropped to stay within the 200-page limit.</p><ol class="trail" aria-label="Pages visited"><li v-for="(entry, index) in trail" :key="index"><div class="trail-head"><strong>{{ entry.label }}</strong><time v-if="entry.time" class="muted small" :datetime="entry.at">{{ entry.time }}</time><span v-if="index === trail.length - 1" class="badge">Reported here</span></div><div v-if="entry.title" class="trail-title">{{ entry.title }}</div><div class="trail-url mono"><a v-if="entry.href" :href="entry.href" target="_blank" rel="noopener noreferrer">{{ entry.url }}</a><template v-else>{{ entry.url }}</template></div><span v-if="entry.referrer" class="sub">Came from {{ entry.referrer }}</span></li></ol></div>
            </template>
          </section><aside class="properties"><h2>Report details</h2>
            <form v-if="edit && internal" @submit.prevent="saveReport"><label>Status<select v-model="patch.status" :disabled="busy"><option v-for="status in statuses" :key="status">{{ status }}</option></select></label><label>Priority<select v-model="patch.priority" :disabled="busy"><option v-for="priority in priorities" :key="priority">{{ priority }}</option></select></label><label>Assignee<select v-model="patch.assigneeId" :disabled="busy"><option value="">Unassigned</option><option v-for="member in members" :key="member.id" :value="member.id">{{ member.name }}</option></select></label><button v-if="conflict" type="button" :disabled="busy" @click="refreshConflict">Load latest saved values</button><div class="row wrap"><button class="primary" :disabled="busy || conflict">Save changes</button><button type="button" :disabled="busy" @click="edit = false; conflict = false; error = ''">Cancel</button></div></form>
            <template v-else><dl><dt>Status</dt><dd>{{ report.status }}</dd><dt>Priority</dt><dd>{{ report.priority }}</dd><dt>Assignee</dt><dd>{{ members.find(m => m.id === report.assigneeId)?.name || (report.assigneeId ? 'Assigned member' : 'Unassigned') }}</dd><template v-if="!internal && report.subscribers?.length"><dt>Also receiving updates</dt><dd>{{ report.subscribers.map(person => person.name || 'Subscriber').join(', ') }}</dd></template></dl><div v-if="internal" class="row wrap"><button @click="beginEdit"><Icon name="pen"/>Edit report</button><button @click="beginUpdate"><Icon name="mail"/>Send update</button></div><button v-if="reopenable" class="full" :disabled="busy" @click="beginReopen"><Icon name="retry"/>Reopen report</button><button v-if="report.addInformation?.allowed" class="full" :disabled="busy" @click="beginAddition"><Icon name="plus"/>Add information</button><p v-else-if="report.addInformation?.reason === 'limit'" class="small muted">This report has 50 additions, the most it can take. Create a new bug for anything else.</p></template>
            <section v-if="internal && !edit" class="faultline-action" aria-labelledby="subscribers-heading"><div class="row between"><h2 id="subscribers-heading" class="icon-heading"><Icon name="people"/>Subscribers</h2><button class="icon-button" :disabled="busy" aria-label="Add subscriber" @click="beginSubscribe"><Icon name="plus"/><span class="control-tooltip" aria-hidden="true">Add subscriber</span></button></div><p v-if="!report.subscribers?.length" class="small muted">Add collaborators who should get the updates sent to the reporter.</p><ul v-else class="attachment-list" aria-label="Subscribers"><li v-for="person in report.subscribers" :key="person.id"><Icon name="mail"/><span class="attachment-name">{{ person.name || person.id }}</span><button class="icon-button" :disabled="busy" :aria-label="`Remove ${person.name || person.id}`" @click="unsubscribe(person)"><Icon name="close"/><span class="control-tooltip" aria-hidden="true">Remove</span></button></li></ul></section>
            <section v-if="internal" class="faultline-action" aria-labelledby="faultline-action-heading"><div class="row between wrap"><h2 id="faultline-action-heading" class="icon-heading"><Icon name="link"/>FaultLine</h2><span v-if="report.faultline" class="badge">Sent</span></div><template v-if="report.faultline"><p class="muted">This report is linked to a FaultLine incident.</p><p v-if="report.faultline.syncStatus === 'retrying'" class="small muted" role="status">Merge synchronization will retry automatically.</p><a class="action-link" :href="report.faultline.url" target="_blank" rel="noopener"><Icon name="external"/>View FaultLine incident</a><template v-if="report.faultline.earlierIncidents?.length"><p class="small muted">Earlier incidents for this report:</p><ul class="incident-history"><li v-for="item in report.faultline.earlierIncidents" :key="item.incidentId"><a :href="item.url" target="_blank" rel="noopener">{{ item.incidentId }}</a> <span class="small muted">replaced {{ date(item.replacedAt) }}</span></li></ul></template><template v-if="faultlineChoices.newIncident"><p class="small muted">{{ faultlineChoices.reopenIncident ? 'This report was reopened. Reopen its FaultLine incident with the new reason and files, or send it as a new incident with everything it holds now.' : 'This report was reopened, and its reopening already went to this FaultLine incident. You can send it as a new incident with everything it holds now.' }}</p><div class="choice-actions"><button v-if="faultlineChoices.reopenIncident" class="full" :disabled="busy" @click="reviewReopenIncident"><Icon name="retry"/>Reopen FaultLine incident</button><button class="full" :disabled="busy" @click="reviewResend"><Icon name="send"/>Send as a new incident</button></div></template></template><template v-else><template v-if="report.faultlinePromotion"><p role="status">{{ promotionLabel(report) }}</p><p v-if="report.faultlinePromotion.error" class="small error-text">{{ report.faultlinePromotion.error }}</p><p v-if="report.faultlinePromotion.status === 'paused'" class="small muted">Enable automatic promotion in project settings to resume, or send this report now.</p><p v-else class="small muted">This report will create a separate incident. Automatic sending continues in the background.</p></template><p v-else class="muted">Create an incident for your team to investigate.</p><button class="full" :disabled="busy" @click="reviewFaultline"><Icon name="send"/>Send to FaultLine</button></template></section>
            <section v-if="internal && report.odin" class="faultline-action" aria-labelledby="odin-sync-heading"><div class="row between wrap"><h2 id="odin-sync-heading" class="icon-heading"><Icon name="project"/>Odin ticket</h2><span class="badge">{{ report.odin.state === 'synced' ? 'Synced' : report.odin.state === 'failed' ? 'Not synced' : 'Syncing' }}</span></div><p v-if="report.odin.state === 'failed'" class="small error-text" role="status">{{ report.odin.error }} Synchronization will retry.</p><p v-else class="muted">Status, priority, assignee, comments, and attachments stay in step with Odin.</p><p v-if="report.odin.notice" class="small muted" role="status">{{ report.odin.notice }}</p><a v-if="report.odin.url" class="action-link" :href="report.odin.url" target="_blank" rel="noopener"><Icon name="external"/>Open project tickets in Odin</a></section>
            <dl><template v-if="content"><dt>Page</dt><dd class="break mono">{{ report.environment?.pageUrl || report.pageUrl }}</dd><dt>Page title</dt><dd class="break">{{ content.pageTitle || 'Not supplied' }}</dd><dt>Captured</dt><dd>{{ date(report.capturedAt) }}</dd><dt>Application version</dt><dd>{{ report.environment?.appVersion || 'Not supplied' }}</dd><dt>Browser</dt><dd class="break">{{ environment?.userAgent || 'Not supplied' }}</dd></template><template v-else-if="environment"><dt>Page</dt><dd class="break mono">{{ report.environment?.pageUrl || report.pageUrl }}</dd><dt>Captured</dt><dd>{{ date(report.capturedAt) }}</dd><template v-if="environment.capture"><dt>Screenshot</dt><dd>{{ environment.capture }}<span v-if="environment.captureNote" class="sub">{{ environment.captureNote }}</span></dd></template><template v-if="environment.viewport"><dt>Viewport</dt><dd>{{ environment.viewport }}</dd></template><template v-if="environment.screen"><dt>Screen</dt><dd>{{ environment.screen }}</dd></template><template v-if="environment.touch"><dt>Touch</dt><dd>{{ environment.touch }}</dd></template><template v-if="environment.orientation"><dt>Orientation</dt><dd>{{ environment.orientation }}</dd></template><template v-if="environment.zoom"><dt>Zoom</dt><dd>{{ environment.zoom }}</dd></template><dt>Application version</dt><dd>{{ report.environment?.appVersion || 'Not supplied' }}</dd><dt>Browser</dt><dd class="break">{{ environment.userAgent || 'Not supplied' }}<span v-if="environment.likelyIpad" class="sub">Touch device reporting as a Mac, likely an iPad.</span></dd></template><template v-else><dt>Source</dt><dd>Created in Bug Reporter</dd></template><dt>Retention</dt><dd>{{ report.closedAt ? 'Deletion scheduled 90 days after ' + date(report.closedAt) : 'No deletion scheduled' }}</dd></dl>
          </aside></div>
        </template>
        <template v-else-if="screen === 'settings' && internal">
          <div class="screen-heading"><div><h1>Project settings</h1><p class="muted">{{ project.name }}</p></div><button :disabled="busy" @click="openRename"><Icon name="pen"/>Rename project</button></div>
          <section class="integration-section" aria-labelledby="websites-heading"><div class="integration-heading"><div><h2 id="websites-heading" class="icon-heading"><Icon name="external"/>Websites</h2><p class="muted">The bug icon works only on these addresses.</p></div><button :class="{ primary: !project.sites.length }" :disabled="busy" @click="openSite()"><Icon name="plus"/>Add website</button></div>
            <p v-if="!project.sites.length" class="empty compact">No websites yet. Add one, then install the reporter on it.</p>
            <ul v-else class="site-list"><li v-for="site in project.sites" :key="site.id"><div class="site-row"><div class="break"><strong>{{ site.origin }}</strong><span class="sub">Site <span class="mono">{{ site.id }}</span><template v-if="site.aliases?.length"> · Also {{ site.aliases.join(', ') }}</template></span></div><div class="row wrap"><span class="badge" :class="{ off: site.reportingEnabled === false }"><Icon :name="site.reportingEnabled === false ? 'close' : 'check'"/>{{ site.reportingEnabled === false ? 'Reporting off' : 'Reporting on' }}</span><button :disabled="busy" :aria-label="`${site.reportingEnabled === false ? 'Turn on' : 'Turn off'} reporting for ${site.origin}`" @click="toggleReporting(site)">{{ site.reportingEnabled === false ? 'Turn on' : 'Turn off' }}</button><button :disabled="busy" :aria-label="`Edit ${site.origin}`" @click="openSite(site)"><Icon name="pen"/>Edit</button><button :disabled="busy" :aria-label="`Remove ${site.origin}`" @click="confirmRemoveSite(site)"><Icon name="trash"/>Remove</button></div></div><div class="site-editing row wrap between"><p class="small muted">Page text editing lets editors change this website's text in place and send the changes as content change requests.</p><div class="row wrap"><span class="badge" :class="{ off: !site.contentEditing }"><Icon :name="site.contentEditing ? 'check' : 'close'"/>{{ site.contentEditing ? 'Editing on' : 'Editing off' }}</span><button :disabled="busy" :aria-label="`${site.contentEditing ? 'Turn off' : 'Turn on'} page text editing for ${site.origin}`" @click="setEditing(site, !site.contentEditing)">{{ site.contentEditing ? 'Turn off editing' : 'Turn on editing' }}</button></div></div><div class="install-code"><div class="install-heading"><span class="field-label">Code to add to this website</span><button type="button" :aria-label="`Copy code for ${site.origin}`" @click="copySnippet(site)"><Icon :name="copiedSite === site.id ? 'check' : 'file'"/>{{ copiedSite === site.id ? 'Copied' : 'Copy code' }}</button></div><pre class="snippet mono">{{ snippet(site) }}</pre><p class="small muted">Add it to every page, before the website's application code. The website's Content Security Policy must allow {{ serviceOrigin }}.</p></div></li></ul>
          </section>
          <section v-if="faultlineConnection" class="integration-section" aria-labelledby="integration-heading"><div class="integration-heading"><div><h2 id="integration-heading" class="icon-heading"><Icon name="link"/>FaultLine connection</h2><p class="muted">Send reports to the repository your team investigates in FaultLine.</p></div><span class="badge">{{ faultlineConnection.connected ? 'Connected' : 'Not connected' }}</span></div>
            <dl class="connection-details"><dt>Repository</dt><dd>{{ faultlineConnection.repositorySlug || 'No repository connected' }}</dd><dt>Project</dt><dd>{{ project.name }}</dd><dt>Automatic promotion</dt><dd>{{ faultlineConnection.autoPromote ? 'On for new reports' : 'Off' }}</dd></dl>
            <div class="integration-footer"><button :class="{ primary: !faultlineConnection.connected }" :disabled="busy" @click="connectFaultline"><Icon :name="faultlineConnection.connected ? 'pen' : 'link'"/>{{ faultlineConnection.connected ? 'Edit connection' : 'Connect FaultLine' }}</button><button v-if="faultlineConnection.connected" :disabled="busy" @click="editAutoPromotion"><Icon name="pen"/>Edit automatic promotion</button></div>
          </section>
          <section v-if="assistantConnections" class="integration-section" aria-labelledby="assistants-heading"><div class="integration-heading"><div><h2 id="assistants-heading" class="icon-heading"><Icon name="link"/>Your assistant connections</h2><p class="muted">Assistants you connected act with your Bug Reporter access in every project.</p></div></div>
            <p v-if="!assistantConnections.length" class="muted">No assistants are connected.</p>
            <ul v-else class="site-list"><li v-for="item in assistantConnections" :key="item.id"><div class="site-row"><div class="break"><strong>{{ item.clientName }}</strong><span class="sub">Connected {{ date(item.createdAt) }} · Last used {{ date(item.lastUsedAt) }}</span></div><button :disabled="busy" :aria-label="`Disconnect ${item.clientName}`" @click="error = ''; modal = { type: 'assistant-disconnect', connection: item }"><Icon name="close"/>Disconnect</button></div></li></ul>
          </section>
        </template>
        <template v-else-if="screen === 'reports'">
          <div class="screen-heading"><h1>{{ reportsHeading }}</h1><button class="primary" :disabled="busy" @click="openNewBug"><Icon name="plus"/>New bug</button></div>
          <form class="filters" @submit.prevent="filterReports"><label class="search">Search<input v-model="filters.search" type="search" placeholder="Search descriptions"></label><MultiFilter label="Status" v-model="filters.status" :options="statusOptions"/><MultiFilter label="Priority" v-model="filters.priority" :options="priorityOptions"/><MultiFilter v-if="internal" label="Assignee" v-model="filters.assignee" :options="assigneeOptions"/><MultiFilter label="Kind" v-model="filters.kind" :options="kindOptions"/><label>From<input v-model="filters.from" type="date"></label><label>Through<input v-model="filters.to" type="date"></label><button class="primary"><Icon name="filter"/>Apply filters</button></form>
          <div v-if="internal && rows.length" class="bulk-toolbar row wrap" aria-label="Selected report actions"><strong role="status">{{ selectedRows.length }} selected</strong><button :disabled="busy || !selectedRows.length" @click="reviewBulk('bulk-edit')"><Icon name="pen"/>Update selected</button><button :disabled="busy || !selectedRows.length" @click="reviewBulk('bulk-send')"><Icon name="send"/>Send selected to FaultLine</button><button :disabled="busy || !selectedRows.length" @click="selectedReports = []">Clear selection</button></div>
          <div class="table-wrap"><table class="report-table"><thead><tr><th v-if="internal" class="selection-cell"><label class="selection-control"><input type="checkbox" aria-label="Select all reports on this page" :checked="allReportsSelected" :indeterminate="selectedRows.length > 0 && !allReportsSelected" :disabled="busy || !rows.length" @change="selectAllReports"></label></th><th>Report</th><SortHeader label="Status" column="status" :active="route.filters.sort === 'status'" :direction="route.filters.direction" @sort="sortReports"/><SortHeader label="Priority" column="priority" :active="route.filters.sort === 'priority'" :direction="route.filters.direction" @sort="sortReports"/><th v-if="internal">Assignee</th><SortHeader label="Last activity" column="activity" :active="route.filters.sort === 'activity'" :direction="route.filters.direction" @sort="sortReports"/><SortHeader class="count-heading" label="Messages" column="messages" :active="route.filters.sort === 'messages'" :direction="route.filters.direction" @sort="sortReports"/><SortHeader class="count-heading" label="Reopens" column="reopens" :active="route.filters.sort === 'reopens'" :direction="route.filters.direction" @sort="sortReports"/><SortHeader label="Reported" column="created" :active="route.filters.sort === 'created'" :direction="route.filters.direction" @sort="sortReports"/></tr></thead><tbody><tr v-for="item in rows" :key="item.id" :class="{ attention: item.attention }"><td v-if="internal" class="selection-cell"><label class="selection-control"><input v-model="selectedReports" type="checkbox" :value="item.id" :aria-label="`Select report ${item.id}`" :disabled="busy"></label></td><td><a class="report-link" :href="href({ view: 'reports', reportId: item.id, evidence: 'image', original: false })" @click="follow($event, { view: 'reports', reportId: item.id, evidence: 'image', original: false })"><span class="report-flags"><span class="mono small muted">{{ item.id }}</span><span v-if="item.kind === 'content'" class="badge content"><Icon name="text"/>Content</span><span v-if="ATTENTION[item.attention]" class="badge attention"><Icon :name="ATTENTION[item.attention].icon"/>{{ ATTENTION[item.attention].label }}</span></span><strong>{{ reportTitle(item) }}</strong><span v-if="internal && (item.faultline || item.faultlinePromotion)" class="small muted">{{ item.faultline ? 'Sent to FaultLine' : promotionLabel(item) }}</span><span v-if="item.metadata?.summary" class="report-excerpt">{{ item.metadata.summary }}</span><span class="sub">{{ item.reporter?.name }} · {{ item.pageUrl || 'Created in Bug Reporter' }}</span></a></td><td><span class="badge" :class="{ reopened: item.status === 'Reopened' }"><Icon v-if="item.status === 'Reopened'" name="retry"/>{{ item.status }}</span></td><td>{{ item.priority }}</td><td v-if="internal">{{ members.find(m => m.id === item.assigneeId)?.name || 'Unassigned' }}</td><td class="activity-cell"><span>{{ shortDate(item.lastActivityAt) }}</span><span v-if="item.latestMessage" class="latest-message"><Icon :name="MESSAGE_KINDS[item.latestMessage.kind].icon"/><span><strong>{{ item.latestMessage.authorName || 'Unknown' }}</strong> <span class="muted">({{ MESSAGE_KINDS[item.latestMessage.kind].label }})</span> {{ item.latestMessage.excerpt }}</span></span></td><td class="count-cell">{{ item.messageCount }}</td><td class="count-cell">{{ item.reopenCount }}</td><td class="date-cell">{{ shortDate(item.createdAt) }}</td></tr></tbody></table></div>
          <p v-if="!rows.length && !error" class="empty">No reports match this view. Adjust the filters, report from your website, or create a new bug here.</p>
          <div class="pagination"><span>{{ total }} reports · {{ total ? offset + 1 : 0 }}–{{ Math.min(offset + 25, total) }}<template v-if="attentionTotal"> · <strong>{{ attentionTotal }} with new activity</strong></template></span><div class="row"><button :disabled="offset === 0" @click="page(-1)">Previous</button><button :disabled="offset + 25 >= total" @click="page(1)">Next</button></div></div>
        </template>
        <template v-else-if="screen === 'collaborators' && internal">
          <div class="row between"><h1>Collaborator access</h1><button :disabled="busy" @click="load">Refresh delivery</button></div><form class="filters" @submit.prevent="filterAdmin"><label>Search collaborators<input v-model="adminSearch" type="search"></label><label>Sort<select v-model="adminSort"><option value="ascending">Name A–Z</option><option value="descending">Name Z–A</option></select></label><button class="primary"><Icon name="filter"/>Apply filters</button></form><p v-if="!rows.length && !error" class="empty">No collaborators are assigned to this project.</p>
          <div v-for="person in adminPage" :key="person.id" class="collaborator-row"><div><strong>{{ person.name }}</strong><p class="muted break">{{ person.email || 'No email recorded' }}</p></div><div><span class="badge">{{ person.key?.status || 'No key issued' }}</span><p v-if="person.key" class="small muted">Expires {{ date(person.key.expiresAt) }}</p><p v-if="person.key?.error" class="error-text">{{ person.key.error }}</p><p class="small">{{ person.reportScope === 'all' ? 'Sees all project reports' : 'Sees own and subscribed reports' }}</p></div><div class="row wrap"><button :disabled="busy" @click="modal = { type: 'scope', person }">{{ person.reportScope === 'all' ? 'Limit to own reports' : 'Show all reports' }}</button><button v-if="person.key?.status === 'failed'" :disabled="busy" @click="keyAction('retry', person)">Retry email</button><button :disabled="busy || !person.email" @click="modal = { type: 'key', person }">Email new key</button><button v-if="person.key && !['revoked', 'redeemed', 'expired'].includes(person.key.status)" :disabled="busy" @click="modal = { type: 'revoke', person }">Revoke key</button><button v-if="person.hasActiveAccess" :disabled="busy" @click="modal = { type: 'access', person }">Revoke access</button></div></div>
        </template>
        <template v-else-if="screen === 'emails' && internal">
          <div class="screen-heading"><div><h1 class="icon-heading"><Icon name="mail"/>Email log</h1><p class="muted">Outbound messages from Bug Reporter for {{ project.name }}.</p></div><button :disabled="loading" @click="load"><Icon name="retry"/>Refresh</button></div>
          <form class="filters email-filters" @submit.prevent="filterEmails"><label class="search">Search emails<input v-model="emailSearch" type="search" placeholder="Recipient, subject, or report"></label><MultiFilter label="Type" v-model="emailType" :options="emailTypeOptions"/><MultiFilter label="Delivery" v-model="emailDelivery" :options="emailDeliveryOptions"/><label>From<input v-model="emailFrom" type="date"></label><label>Through<input v-model="emailTo" type="date"></label><button class="primary"><Icon name="filter"/>Apply filters</button></form>
          <div class="table-wrap"><table class="email-table"><thead><tr><SortHeader label="Created" column="createdAt" :active="emailSort === 'createdAt'" :direction="emailDirection" @sort="sortEmails"/><SortHeader label="Recipient" column="recipient" :active="emailSort === 'recipient'" :direction="emailDirection" @sort="sortEmails"/><SortHeader label="Subject" column="subject" :active="emailSort === 'subject'" :direction="emailDirection" @sort="sortEmails"/><SortHeader label="Type" column="type" :active="emailSort === 'type'" :direction="emailDirection" @sort="sortEmails"/><SortHeader label="Delivery" column="delivery" :active="emailSort === 'delivery'" :direction="emailDirection" @sort="sortEmails"/></tr></thead><tbody><tr v-for="item in rows" :key="item.id"><td>{{ date(item.createdAt) }}</td><td>{{ recipient(item) }}</td><td><button class="email-subject" :aria-label="`Read email: ${emailSubject(item)}`" @click="openEmail(item)"><Icon name="mail"/><span>{{ emailSubject(item) }}</span></button><span v-if="item.reportId" class="sub mono">Report {{ item.reportId }}</span></td><td>{{ emailTypeLabel(item.type) }}</td><td><span class="badge"><Icon :name="item.delivery === 'failed' ? 'close' : item.delivery === 'sent' ? 'check' : 'retry'"/>{{ item.delivery || 'queued' }}</span></td></tr></tbody></table></div>
          <p v-if="!rows.length && !error" class="empty">No emails match this view.</p>
          <div class="pagination"><span>{{ total }} emails · {{ total ? emailOffset + 1 : 0 }}–{{ Math.min(emailOffset + 25, total) }}</span><div class="row"><button :disabled="emailOffset === 0" @click="pageEmails(-1)">Previous</button><button :disabled="emailOffset + 25 >= total" @click="pageEmails(1)">Next</button></div></div>
        </template>
        <template v-else-if="screen === 'retention' && internal">
          <div class="row between"><h1>Closed reports</h1><button @click="modal = { type: 'retention' }">Details</button></div><form class="filters" @submit.prevent="filterAdmin"><label>Search closed reports<input v-model="adminSearch" type="search"></label><label>Sort<select v-model="adminSort"><option value="ascending">Earliest closure first</option><option value="descending">Latest closure first</option></select></label><button class="primary"><Icon name="filter"/>Apply filters</button></form>
          <div class="table-wrap"><table><thead><tr><th>Report</th><th>Closed</th><th>Deletion</th><th>Cleanup</th><th>Actions</th></tr></thead><tbody><tr v-for="item in adminPage" :key="item.id"><td><strong>{{ item.id }}</strong><span class="sub">{{ item.description }}</span></td><td>{{ date(item.closedAt) }}</td><td>{{ date(item.deleteAfter) }}</td><td>{{ item.cleanupStatus || 'Scheduled' }}</td><td><div class="row wrap"><button :disabled="busy" @click="retentionAction(item, 'reopen')">Reopen</button><button v-if="item.cleanupStatus === 'failed'" :disabled="busy" @click="retentionAction(item, 'retry')">Retry cleanup</button></div></td></tr></tbody></table></div><p v-if="!rows.length && !error" class="empty">No closed reports are scheduled for deletion.</p>
        </template>
        <div v-if="!report && !loading && ['collaborators', 'retention'].includes(screen) && internal" class="pagination"><span>{{ adminRows.length }} results</span><div class="row"><button :disabled="adminOffset === 0" @click="pageAdmin(-1)">Previous</button><button :disabled="adminOffset + 25 >= adminRows.length" @click="pageAdmin(1)">Next</button></div></div>
      </template>
    </main>
  </div>
  <Modal :open="!!modal" :busy="busy" :wide="modal?.type === 'image'" :large="['email', 'new-bug', 'reopen', 'bulk-edit', 'bulk-send'].includes(modal?.type)" :heading="modalHeading" @close="closeModal">
    <p v-if="error && modal?.type?.startsWith('faultline-')" class="message error" role="alert">{{ error }}</p>
    <template v-if="modal?.type === 'faultline-auto'">
      <form @submit.prevent="saveAutoPromotion"><dl class="transfer-destination"><dt>Project</dt><dd>{{ project.name }}</dd><dt>Destination repository</dt><dd>{{ faultlineConnection.repositorySlug }}</dd></dl><label class="selection-control auto-promotion"><input v-model="modal.autoPromote" type="checkbox" :disabled="busy">Automatically send new reports to FaultLine</label><p>Each new report creates a separate incident. Existing reports will not be sent when you enable this setting.</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy">{{ busy ? 'Saving…' : 'Save setting' }}</button></div></form>
    </template>
    <template v-else-if="['bulk-edit', 'bulk-send'].includes(modal?.type)">
      <p>{{ modal.entries.length }} selected reports · {{ project.name }}</p>
      <p v-if="modal.reviewLoading" role="status">{{ error || 'Loading destination…' }}</p>
      <template v-else-if="modal.type === 'bulk-send' && !faultlineConnection?.connected"><p>Connect this project to a FaultLine repository before sending reports.</p><button class="primary" @click="navigate('settings')">Open project settings</button></template>
      <form v-else @submit.prevent="runBulk">
        <template v-if="modal.type === 'bulk-send'"><dl class="transfer-destination"><dt>Destination repository</dt><dd>{{ faultlineConnection.repositorySlug }}</dd><dt>New incidents</dt><dd>{{ modal.entries.filter(item => item.state !== 'skipped').length }}</dd><dt>Assigned to</dt><dd>{{ session.identity.name }}</dd><dt>Status after sending</dt><dd>In progress</dd></dl><p>Each report is sent as a separate incident. Reports already linked to FaultLine are skipped.</p><p class="small muted">When FaultLine confirms the fix PRs are merged, the report closes and the reporter receives an email explaining the fix.</p></template>
        <template v-else><div class="bulk-fields"><label>Status<select aria-label="Status" v-model="modal.patch.status" :disabled="busy || modal.started"><option value="">Keep current</option><option v-for="value in statuses" :key="value">{{ value }}</option></select></label><label>Priority<select aria-label="Priority" v-model="modal.patch.priority" :disabled="busy || modal.started"><option value="">Keep current</option><option v-for="value in priorities" :key="value">{{ value }}</option></select></label><label>Assignee<select aria-label="Assignee" v-model="modal.patch.assigneeId" :disabled="busy || modal.started"><option value="">Keep current</option><option value="unassigned">Unassigned</option><option v-for="member in members" :key="member.id" :value="member.id">{{ member.name }}</option></select></label><div><MultiFilter label="Add subscribers" empty="None" v-model="modal.subscribers" :options="bulkSubscriberOptions" :disabled="busy || modal.started || !modal.collaborators?.length"/><p v-if="!modal.collaborators" class="small muted" role="status">Loading collaborators…</p><p v-else-if="modal.collaboratorError" class="small error-text">{{ modal.collaboratorError }}</p><p v-else-if="!modal.collaborators.length" class="small muted">This project has no collaborators.</p><p v-else-if="modal.subscribers.length" class="small muted">They get each report's updates from now on, like its reporter.</p></div></div><template v-if="bulkCloses"><p class="notification-intro"><Icon name="mail"/>The reporter and subscribers of each report that changes to {{ modal.patch.status }} will receive an email.</p><RichText v-model="modal.customerComment" :limit="COMMENT_LIMIT" :disabled="busy || modal.started">Customer-facing comment <span class="muted">(optional)</span></RichText><p class="small muted">The same comment will appear on each changed report and in its email. Internal comments stay private.</p></template></template>
        <ul class="bulk-results" aria-label="Report results"><li v-for="entry in modal.entries" :key="entry.report.id"><div><strong>{{ reportTitle(entry.report) }}</strong><span class="mono small muted">{{ entry.report.id }}</span><span class="small muted">{{ entry.report.status }} · {{ entry.report.priority }} · {{ members.find(member => member.id === entry.report.assigneeId)?.name || 'Unassigned' }}</span></div><span class="badge">{{ { pending: 'Ready', working: 'Working…', done: 'Done', failed: 'Failed', skipped: 'Already linked' }[entry.state] }}</span><p v-if="entry.message" :class="{ 'error-text': entry.state === 'failed' }">{{ entry.message }}</p><button v-if="entry.conflict" type="button" :disabled="busy" @click="refreshBulkEntry(entry)">Load latest values for {{ entry.report.id }}</button></li></ul>
        <p v-if="modal.started" role="status">{{ modal.entries.filter(item => item.state === 'done').length }} completed · {{ modal.entries.filter(item => item.state === 'failed').length }} failed · {{ modal.entries.filter(item => ['pending', 'working'].includes(item.state)).length }} remaining</p>
        <div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">{{ modal.started ? 'Done' : 'Cancel' }}</button><button class="primary" :disabled="busy || !bulkPending.length || (modal.type === 'bulk-edit' && !Object.values(modal.patch).some(Boolean) && !modal.subscribers.length) || (bulkCloses && modal.customerComment.length > COMMENT_LIMIT)"><Icon :name="modal.type === 'bulk-send' ? 'send' : 'check'"/>{{ busy ? 'Working…' : modal.started ? 'Retry failed reports' : modal.type === 'bulk-send' ? 'Create separate incidents' : bulkCloses ? 'Update and notify reporters' : 'Apply updates' }}</button></div>
      </form>
    </template>
    <template v-else-if="modal?.type === 'project'"><label class="project-search">Search projects<input v-model="projectSearch" type="search" placeholder="Find a project" autofocus></label><div class="project-list"><button v-for="item in projectOptions" :key="item.id" type="button" :class="{ selected: item.id === projectId }" :aria-pressed="item.id === projectId" @click="changeProject(item.id)"><Icon name="project"/><span>{{ item.name }}</span><Icon v-if="item.id === projectId" name="check"/></button></div><p v-if="!projectOptions.length" class="empty compact">No projects match your search.</p><template v-if="availableProjects.length"><h3>Set up an Odin project</h3><div class="project-list"><button v-for="item in availableProjects" :key="item.odinProjectId" type="button" @click="reviewProjectSetup(item)"><Icon name="plus"/><span>{{ item.name }}</span></button></div></template><details v-if="session.identity.kind === 'collaborator'" :open="!!authError"><summary>Add a project with a key</summary><form @submit.prevent="addProjectKey"><p class="small muted">Enter the one-time key emailed to you for another project. Your current projects stay connected.</p><label>One-time key<input v-model="key" autocomplete="one-time-code" required :disabled="authBusy"></label><p v-if="authError" role="alert" class="message error">{{ authError }}</p><button class="primary" :disabled="authBusy || !key.trim()"><Icon name="plus"/>{{ authBusy ? 'Checking access…' : 'Add project' }}</button></form></details></template>
    <template v-else-if="modal?.type === 'project-setup'"><p class="review-title">{{ modal.item.name }}</p><p>This creates a reporting project for the Odin project. Its team and collaborators come from Odin. Next, add the websites that will show the bug icon.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="openProjectSelector">Back</button><button class="primary" :disabled="busy" @click="setUpProject"><Icon name="plus"/>{{ busy ? 'Setting up…' : 'Set up project' }}</button></div></template>
    <template v-else-if="modal?.type === 'site' && siteDraft"><form @submit.prevent="saveSite"><label>Website address<input v-model="siteDraft.origin" type="url" required autocomplete="off" spellcheck="false" placeholder="https://www.example.com" :disabled="busy" autofocus></label><label>Site identifier<input v-model="siteDraft.id" required maxlength="64" pattern="[a-z0-9]([a-z0-9\-]*[a-z0-9])?" autocomplete="off" spellcheck="false" :disabled="busy || siteDraft.editing" aria-describedby="site-id-help"></label><p id="site-id-help" class="small muted">{{ siteDraft.editing ? 'The identifier is part of the installed snippet and cannot change.' : 'Lowercase letters, numbers, and hyphens, such as production or staging. It becomes data-site in the snippet.' }}</p><label>Additional addresses <span class="muted">(optional)</span><textarea v-model="siteDraft.aliases" rows="3" autocomplete="off" spellcheck="false" placeholder="https://example.com" :disabled="busy" aria-describedby="site-alias-help"></textarea></label><p id="site-alias-help" class="small muted">One per line, for other hostnames that serve the same website.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy"><Icon name="check"/>{{ busy ? 'Saving…' : 'Save website' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'assistant-disconnect'"><p class="review-title break">{{ modal.connection.clientName }}</p><p>The assistant loses access immediately, and its event subscriptions stop. Changes it already made are kept.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy" @click="disconnectAssistant"><Icon name="close"/>{{ busy ? 'Disconnecting…' : 'Disconnect assistant' }}</button></div></template>
    <template v-else-if="modal?.type === 'site-reporting'"><p class="review-title break">{{ modal.site.origin }}</p><p>The bug icon disappears from this website, and it accepts no new reports or connections. The install code can stay on the website. Reports already submitted are kept, and turning reporting back on shows the icon again.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy" @click="setReporting(modal.site, false)"><Icon name="close"/>{{ busy ? 'Turning off…' : 'Turn off reporting' }}</button></div></template>
    <template v-else-if="modal?.type === 'project-rename'"><form @submit.prevent="renameProject"><label>Project name<input v-model="projectName" required maxlength="200" autocomplete="off" :disabled="busy" aria-describedby="project-name-help" autofocus></label><p id="project-name-help" class="small muted">The name changes in Bug Reporter only. The project in Odin and the code installed on websites stay the same.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy || !projectName.trim()"><Icon name="check"/>{{ busy ? 'Saving…' : 'Save name' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'site-remove'"><p class="review-title break">{{ modal.site.origin }}</p><p>The bug icon stops working on this website immediately. Reports already submitted from it are kept.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy" @click="removeSite"><Icon name="trash"/>{{ busy ? 'Removing…' : 'Remove website' }}</button></div></template>
    <template v-else-if="modal?.type === 'email'"><div v-if="emailLoading" class="empty compact" role="status">Loading email…</div><template v-else-if="selectedEmail"><dl class="email-meta"><dt>Created</dt><dd>{{ date(selectedEmail.createdAt) }}</dd><dt v-if="selectedEmail.sentAt">Sent</dt><dd v-if="selectedEmail.sentAt">{{ date(selectedEmail.sentAt) }}</dd><dt>Recipient</dt><dd class="break">{{ recipient(selectedEmail) }}</dd><dt>Type</dt><dd>{{ emailTypeLabel(selectedEmail.type) }}</dd><dt>Delivery</dt><dd><span class="badge"><Icon :name="selectedEmail.delivery === 'failed' ? 'close' : selectedEmail.delivery === 'sent' ? 'check' : 'retry'"/>{{ selectedEmail.delivery || 'queued' }}</span></dd><dt v-if="selectedEmail.reportId">Report</dt><dd v-if="selectedEmail.reportId" class="mono break">{{ selectedEmail.reportId }}</dd></dl><article class="email-preview"><h3>{{ emailSubject(selectedEmail) }}</h3><p v-if="selectedEmail.contentAvailable === false" class="message">{{ selectedEmail.unavailableReason || 'The message body is unavailable.' }}</p><pre v-else>{{ selectedEmail.body || 'No message body was recorded.' }}</pre></article></template><p v-else-if="error" class="message error" role="alert">{{ error }}</p></template>
    <template v-else-if="modal?.type === 'faultline-connect'"><p>Choose this project’s repository in FaultLine under Settings → Odin ingestion, then paste its connection details below.</p><details><summary>Project reference for FaultLine</summary><dl><dt>Odin project</dt><dd class="break mono">{{ faultlineConnection?.odinProjectId }}</dd><dt>Odin tenant</dt><dd class="break mono">{{ faultlineConnection?.odinTenantId }}</dd><dt>Reporting origin</dt><dd class="break">{{ faultlineConnection?.reporterOrigin }}</dd></dl></details><form @submit.prevent="saveFaultline"><label>Connection details<textarea v-model="connectionText" rows="6" required autocomplete="off" spellcheck="false" placeholder="Paste connection details from FaultLine" :disabled="busy"></textarea></label><div class="modal-actions"><button type="button" :disabled="busy" @click="modal = null; connectionText = ''">Cancel</button><button class="primary" :disabled="busy || !connectionText.trim()"><Icon name="link"/>{{ busy ? 'Verifying…' : 'Verify and connect' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'manual-update'"><form @submit.prevent="sendUpdate"><p class="review-title">{{ reportTitle(report) }}</p><p class="notification-intro"><Icon name="mail"/><span>Email {{ updateRecipients }} with a customer-facing update.</span></p><dl class="transfer-destination"><dt>Current status</dt><dd>{{ report.status }}</dd><dt>Current priority</dt><dd>{{ report.priority }}</dd></dl><RichText v-model="manualUpdate.comment" :limit="COMMENT_LIMIT" :disabled="busy" placeholder="Share progress, ask a question, or explain the next step." autofocus>Customer-facing message</RichText><p class="small muted">The email includes this message, the status and priority shown above, and a link to the report. Internal comments stay private.</p><p v-if="error" role="alert" class="error">{{ error }}</p><button v-if="updateConflict" type="button" :disabled="busy" @click="refreshUpdateDetails"><Icon name="retry"/>Review latest status and priority</button><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy || updateConflict || !manualUpdate.comment.trim() || manualUpdate.comment.length > COMMENT_LIMIT"><Icon name="send"/>{{ busy ? 'Queuing…' : 'Send update' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'status-update'"><form @submit.prevent="saveReport(true)"><p class="review-title">{{ reportTitle(report) }}</p><p class="notification-intro"><Icon name="mail"/><span>{{ updateRecipients }} will receive an email that this report has been {{ patch.status.toLowerCase() }}.</span></p><RichText v-model="customerComment" :limit="COMMENT_LIMIT" :disabled="busy" placeholder="Explain what was fixed or why this report is being closed." autofocus>Customer-facing comment <span class="muted">(optional)</span></RichText><p class="small muted">This message will appear in the email and on the report. Internal comments stay private.</p><p v-if="error" role="alert" class="error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Back to editing</button><button class="primary" :disabled="busy || conflict || customerComment.length > COMMENT_LIMIT"><Icon name="send"/>{{ busy ? 'Saving…' : patch.status === 'Resolved' ? 'Resolve and notify' : 'Close and notify' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'faultline-send'"><template v-if="faultlineConnection?.connected"><p class="review-title">{{ reportTitle(report) }}</p><dl class="transfer-destination"><dt>Destination repository</dt><dd>{{ faultlineConnection.repositorySlug }}</dd><dt>Assigned to</dt><dd>{{ session.identity.name }}</dd><dt>Status after sending</dt><dd>In progress</dd></dl><p class="small muted">After FaultLine confirms the fix PRs are merged, this bug will close and the reporter will receive an email explaining the fix.</p><h3>Included in the incident</h3><ul class="transfer-list"><li>Description and report details</li><li v-if="content">{{ content.captures?.length ? 'Before and after screenshots and the requested changes' : 'The requested changes' }}</li><template v-else><li>Screenshots and annotations</li><li>Console logs and page information</li></template><li v-if="report.attachments?.length">{{ report.attachments.length }} {{ report.attachments.length === 1 ? 'attachment' : 'attachments' }}</li></ul><p class="small muted">Internal comments stay in Bug Reporter.</p><div class="modal-actions"><button :disabled="busy" @click="modal = null">Cancel</button><button class="primary" :disabled="busy" @click="sendFaultline"><Icon name="send"/>{{ busy ? 'Sending…' : 'Create incident' }}</button></div></template><template v-else><p>Connect this project to a FaultLine repository before sending a report.</p><button class="primary" @click="navigate('settings')">Open project settings</button></template></template>
    <template v-else-if="modal?.type === 'new-bug'"><form @submit.prevent="createBug"><label>What went wrong?<textarea v-model="newBug.description" required maxlength="20000" rows="10" :disabled="busy" placeholder="What happened? List the steps to reproduce it, what you expected, and what you saw instead." autofocus></textarea></label><div class="attachment-heading"><span class="field-label">Attachments <span class="muted">(optional)</span></span><button type="button" :disabled="busy" @click="bugFiles.click()"><Icon name="attach"/>Add files</button><input ref="bugFiles" type="file" multiple :accept="ACCEPTED" hidden @change="addBugFiles"></div><ul v-if="newBug.attachments.length" class="attachment-list"><li v-for="(item, index) in newBug.attachments" :key="index"><Icon :name="item.type.startsWith('image/') ? 'image' : 'file'"/><span class="attachment-name" :title="item.name">{{ item.name }}</span><span class="muted small">{{ fileSize(item.size) }}</span><button type="button" class="icon-button" :disabled="busy" :aria-label="`Remove ${item.name}`" @click="newBug.attachments.splice(index, 1)"><Icon name="close"/></button></li></ul><p class="small muted" role="status">{{ newBug.attachments.length ? `${newBug.attachments.length} ${newBug.attachments.length === 1 ? 'file' : 'files'} · ${fileSize(newBug.attachments.reduce((sum, item) => sum + item.size, 0))} of ${LIMIT_TEXT}` : `PDF, Word, Excel, PowerPoint, or image files. Less than ${LIMIT_TEXT} combined.` }}</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy || !newBug.description.trim()"><Icon name="send"/>{{ busy ? 'Creating…' : 'Create bug' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'addition' && additionDraft"><form @submit.prevent="submitAddition"><p class="review-title">{{ reportTitle(report) }}</p><RichText v-model="additionDraft.text" :limit="ADDITION_LIMIT" :disabled="busy" placeholder="More steps to reproduce, what you tried, when it happens, or anything you noticed since reporting." autofocus>What else should the team know? <span class="muted">(optional with files)</span></RichText><div class="attachment-heading"><span class="field-label">Screenshots and files</span><button type="button" :disabled="busy" @click="additionFiles.click()"><Icon name="attach"/>Add files</button><input ref="additionFiles" type="file" multiple :accept="ACCEPTED" hidden @change="addAdditionFiles"></div><ul v-if="additionDraft.attachments.length" class="attachment-list"><li v-for="(item, index) in additionDraft.attachments" :key="index"><Icon :name="item.type.startsWith('image/') ? 'image' : 'file'"/><span class="attachment-name">{{ item.name }}</span><span class="muted small">{{ fileSize(item.size) }}</span><button type="button" class="icon-button" :disabled="busy" :aria-label="`Remove ${item.name}`" @click="additionDraft.attachments.splice(index, 1)"><Icon name="close"/></button></li></ul><p class="small muted" role="status">{{ additionDraft.attachments.length ? `${additionDraft.attachments.length} ${additionDraft.attachments.length === 1 ? 'file' : 'files'} · ${fileSize(additionTotal)} of ${LIMIT_TEXT}` : `PDF, Word, Excel, PowerPoint, or image files. Less than ${LIMIT_TEXT} combined.` }}</p><p class="small muted">The team sees this with your report.<template v-if="reopenable"> Adding information does not reopen it. If the problem still happens, reopen the report instead.</template></p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy || (!additionDraft.text.trim() && !additionDraft.attachments.length) || additionDraft.text.length > ADDITION_LIMIT"><Icon name="plus"/>{{ busy ? 'Adding…' : 'Add to report' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'faultline-reopen' && report"><p class="review-title">{{ reportTitle(report) }}</p><dl class="transfer-destination"><dt>FaultLine incident</dt><dd class="break">{{ report.faultline?.incidentId }}</dd><dt>Assigned to</dt><dd>{{ session.identity.name }}</dd><dt>Status after reopening</dt><dd>In progress</dd></dl><p>The reason and files of {{ report.reopenings.filter(item => !item.faultline).length === 1 ? 'this reopening' : report.reopenings.filter(item => !item.faultline).length + ' reopenings' }} are added to the incident's evidence, and the incident reopens. FaultLine does not start a run; start one from the incident.</p><p class="small muted">Use Send as a new incident instead when the earlier work no longer applies.</p><div class="modal-actions"><button :disabled="busy" @click="modal = null">Cancel</button><button class="primary" :disabled="busy" @click="reopenIncident"><Icon name="retry"/>{{ busy ? 'Reopening…' : 'Reopen incident' }}</button></div></template>
    <template v-else-if="modal?.type === 'faultline-resend' && report"><p class="review-title">{{ reportTitle(report) }}</p><dl class="transfer-destination"><dt>Destination repository</dt><dd>{{ faultlineConnection?.repositorySlug }}</dd><dt>Assigned to</dt><dd>{{ session.identity.name }}</dd><dt>Status after sending</dt><dd>In progress</dd></dl><h3>Included in the new incident</h3><ul class="transfer-list"><li v-for="line in resendContents" :key="line">{{ line }}</li></ul><p class="small muted">FaultLine takes up to 20 files under {{ LIMIT_TEXT }}. Files added since the bug was last resolved go first, then the original report's files, then the rest. Files left out are listed by name. Internal comments are included.</p><div class="modal-actions"><button :disabled="busy" @click="modal = null">Cancel</button><button class="primary" :disabled="busy" @click="resendFaultline"><Icon name="send"/>{{ busy ? 'Sending…' : 'Create new incident' }}</button></div></template>
    <template v-else-if="modal?.type === 'reopen' && reopenDraft"><form @submit.prevent="submitReopen"><p class="review-title">{{ reportTitle(report) }}</p><RichText v-model="reopenDraft.reason" :limit="ADDITION_LIMIT" :disabled="busy" placeholder="Describe what you saw after the fix. Refine the steps to reproduce it, what you expected, and what happened instead." autofocus>What still goes wrong?</RichText><div class="attachment-heading"><span class="field-label">Screenshots and files <span class="muted">(optional)</span></span><button type="button" :disabled="busy" @click="reopenFiles.click()"><Icon name="attach"/>Add files</button><input ref="reopenFiles" type="file" multiple :accept="ACCEPTED" hidden @change="addReopenFiles"></div><ul v-if="reopenDraft.attachments.length" class="attachment-list"><li v-for="(item, index) in reopenDraft.attachments" :key="index"><Icon :name="item.type.startsWith('image/') ? 'image' : 'file'"/><span class="attachment-name">{{ item.name }}</span><span class="muted small">{{ fileSize(item.size) }}</span><button type="button" class="icon-button" :disabled="busy" :aria-label="`Remove ${item.name}`" @click="reopenDraft.attachments.splice(index, 1)"><Icon name="close"/></button></li></ul><p class="small muted" role="status">{{ reopenDraft.attachments.length ? `${reopenDraft.attachments.length} ${reopenDraft.attachments.length === 1 ? 'file' : 'files'} · ${fileSize(reopenTotal)} of ${LIMIT_TEXT}` : `PDF, Word, Excel, PowerPoint, or image files. Less than ${LIMIT_TEXT} combined.` }}</p><p v-if="internal && report.faultline" class="small muted">Afterwards, choose in the FaultLine section whether to reopen its FaultLine incident with the reason and files, or send the report as a new incident.</p><p v-else class="small muted">The report is marked Reopened and moves to the top of the team's report list.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy || !reopenDraft.reason.trim() || reopenDraft.reason.length > ADDITION_LIMIT"><Icon name="retry"/>{{ busy ? 'Reopening…' : 'Reopen report' }}</button></div></form></template>
    <template v-else-if="modal?.type === 'image'"><button @click="imageActual = !imageActual">{{ imageActual ? 'Fit image' : 'Actual size' }}</button><div class="zoom-scroll"><img :class="{ actual: imageActual }" :src="currentImage" :alt="imageAlt"></div></template>
    <template v-else-if="modal?.type === 'retention'"><p>Closed reports are deleted after 90 days, including screenshots, logs, annotations, and internal comments.</p><p>Reopening cancels the deadline. Resolved reports stay available.</p><details><summary>If cleanup fails</summary><p>Retry removes remaining assets after checking that the report is still eligible for deletion.</p></details></template>
    <template v-else-if="modal?.type === 'scope'"><p class="review-title break">{{ modal.person.name }}</p><p v-if="modal.person.reportScope === 'all'">They will see only the reports they made or subscribe to in {{ project?.name }}.</p><template v-else><p>They will see every report in {{ project?.name }}, from all of its websites, including reports by other people: descriptions, screenshots, console logs, files, and public comments. Internal comments stay private.</p><p class="small muted">They can add information to or reopen only their own reports and the ones they subscribe to. Seeing a report sends them no email.</p></template><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button class="primary" :disabled="busy" @click="setReportScope(modal.person, modal.person.reportScope === 'all' ? 'own' : 'all')"><Icon name="people"/>{{ busy ? 'Saving…' : modal.person.reportScope === 'all' ? 'Limit to own reports' : 'Show all reports' }}</button></div></template>
    <template v-else-if="modal?.type === 'subscribe' && report"><form @submit.prevent="subscribe"><p class="review-title">{{ reportTitle(report) }}</p><template v-if="modal.options.length"><label>Collaborator<select v-model="modal.collaboratorId" :disabled="busy" autofocus><option v-for="person in modal.options" :key="person.id" :value="person.id">{{ person.name }}{{ person.email ? ` · ${person.email}` : '' }}</option></select></label><p class="small muted">From now on, they receive every update and status email sent to the reporter, and can open the report, add information, and reopen it. Adding them sends nothing by itself. To open the report, they sign in with a collaborator key.</p></template><p v-else class="empty compact">Every other collaborator on this project already receives this report's updates.</p><p v-if="error" role="alert" class="message error">{{ error }}</p><div class="modal-actions"><button type="button" :disabled="busy" @click="closeModal">Cancel</button><button v-if="modal.options.length" class="primary" :disabled="busy || !modal.collaboratorId"><Icon name="plus"/>{{ busy ? 'Adding…' : 'Add subscriber' }}</button></div></form></template>
    <template v-else-if="modal?.person"><p><strong>{{ modal.person.name }}</strong><br>{{ modal.person.email }}</p><p>Project: {{ project?.name }}</p><template v-if="modal.type === 'key'"><details><summary>Key details</summary><p>The unused key expires in 7 days. After redemption, activity renews access; 30 days of inactivity ends it.</p></details><button class="primary" :disabled="busy" @click="keyAction('issue', modal.person)">Email key</button></template><template v-else><p v-if="modal.type === 'access'">This ends all reporting logins for this collaborator in this project and revokes all unused keys. They will need a new key to sign in again.</p><p v-else>This unused key will no longer grant access.</p><button class="primary" :disabled="busy" @click="keyAction(modal.type === 'access' ? 'revoke-access' : 'revoke', modal.person)">{{ modal.type === 'access' ? 'Revoke access' : 'Revoke key' }}</button></template></template>
  </Modal>
</template>
