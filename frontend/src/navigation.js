export const statuses = ['New', 'Reopened', 'Triaged', 'In progress', 'Resolved', 'Closed'];
export const priorities = ['Low', 'Normal', 'High', 'Urgent'];
// Content reports ask for text changes on a page; every other report is a bug.
export const kinds = ['bug', 'content'];
export const reportSorts = ['created', 'activity', 'messages', 'reopens', 'status', 'priority'];
export const emailSorts = ['createdAt', 'recipient', 'subject', 'type', 'delivery'];
export const emailTypes = ['collaborator-key', 'report-update'];
export const emailDeliveries = ['queued', 'sent', 'failed', 'unknown'];
export const defaultFilters = () => ({ search: '', status: [], priority: [], assignee: [], kind: [], from: '', to: '', sort: 'created', direction: 'descending' });
const pageOffset = value => Number.isFinite(Number(value)) ? Math.min(10000000, Math.max(0, Math.floor((Number(value) || 0) / 25) * 25)) : 0;
// Links saved before internal comments moved beside the public ones use evidence=comments.
export function readRoute(search) {
  const p = new URLSearchParams(search), filters = defaultFilters();
  for (const name of ['status', 'priority', 'assignee', 'kind']) filters[name] = [...new Set(p.getAll(name).filter(Boolean))];
  filters.status = filters.status.filter(value => statuses.includes(value));
  filters.priority = filters.priority.filter(value => priorities.includes(value));
  filters.kind = filters.kind.filter(value => kinds.includes(value));
  for (const name of ['search', 'from', 'to']) filters[name] = p.get(name) || '';
  // Links and saved filters from before column sorting say newest or oldest.
  const sort = p.get('sort');
  filters.sort = reportSorts.includes(sort) ? sort : 'created';
  filters.direction = sort === 'oldest' || (sort !== 'newest' && p.get('direction') === 'ascending') ? 'ascending' : 'descending';
  const selectedEmailTypes = [...new Set(p.getAll('emailType'))].filter(value => emailTypes.includes(value));
  const selectedEmailDeliveries = [...new Set(p.getAll('emailDelivery'))].filter(value => emailDeliveries.includes(value));
  return { filtersSpecified: ['filters', ...Object.keys(filters)].some(key => p.has(key)), adminFiltersSpecified: ['adminFilters', 'adminSearch', 'adminSort'].some(key => p.has(key)), emailFiltersSpecified: ['emailFilters', 'emailSearch', 'emailSort', 'emailDirection', 'emailType', 'emailDelivery', 'emailFrom', 'emailTo'].some(key => p.has(key)), projectId: p.get('projectId') || '', view: ['reports', 'collaborators', 'retention', 'emails', 'settings'].includes(p.get('view')) ? p.get('view') : 'reports', reportId: p.get('reportId') || '', filters, offset: pageOffset(p.get('offset')), evidence: ['logs', 'pages'].includes(p.get('evidence')) ? p.get('evidence') : 'image', comments: p.get('comments') === 'internal' || p.get('evidence') === 'comments' ? 'internal' : 'public', original: p.get('original') === '1', adminSearch: p.get('adminSearch') || '', adminSort: p.get('adminSort') === 'descending' ? 'descending' : 'ascending', adminOffset: pageOffset(p.get('adminOffset')), emailSearch: p.get('emailSearch') || '', emailSort: emailSorts.includes(p.get('emailSort')) ? p.get('emailSort') : 'createdAt', emailDirection: p.get('emailDirection') === 'ascending' ? 'ascending' : 'descending', emailType: selectedEmailTypes, emailDelivery: selectedEmailDeliveries, emailFrom: p.get('emailFrom') || '', emailTo: p.get('emailTo') || '', emailOffset: pageOffset(p.get('emailOffset')) };
}
export function routeHref(route) {
  const p = new URLSearchParams();
  p.set('filters', '1');
  if (route.view !== 'reports') p.set('adminFilters', '1');
  if (route.projectId) p.set('projectId', route.projectId);
  if (route.view !== 'reports') p.set('view', route.view);
  if (route.reportId) p.set('reportId', route.reportId);
  for (const [key, value] of Object.entries(route.filters || {})) {
    if (Array.isArray(value)) for (const item of value) p.append(key, item);
    else if (value && !(key === 'sort' && value === 'created') && !(key === 'direction' && value === 'descending')) p.set(key, value);
  }
  if (route.offset) p.set('offset', route.offset);
  if (route.reportId && route.evidence !== 'image') p.set('evidence', route.evidence);
  if (route.reportId && route.original) p.set('original', '1');
  if (route.reportId && route.comments === 'internal') p.set('comments', 'internal');
  if (route.adminSearch) p.set('adminSearch', route.adminSearch);
  if (route.adminSort === 'descending') p.set('adminSort', route.adminSort);
  if (route.adminOffset) p.set('adminOffset', route.adminOffset);
  if (route.view === 'emails') {
    p.set('emailFilters', '1');
    if (route.emailSearch) p.set('emailSearch', route.emailSearch);
    if (route.emailSort && route.emailSort !== 'createdAt') p.set('emailSort', route.emailSort);
    if (route.emailDirection === 'ascending') p.set('emailDirection', route.emailDirection);
    for (const value of route.emailType || []) p.append('emailType', value);
    for (const value of route.emailDelivery || []) p.append('emailDelivery', value);
    if (route.emailFrom) p.set('emailFrom', route.emailFrom);
    if (route.emailTo) p.set('emailTo', route.emailTo);
    if (route.emailOffset) p.set('emailOffset', route.emailOffset);
  }
  return '/' + (p.size ? '?' + p : '');
}
