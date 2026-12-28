import { readRoute, routeHref } from './navigation.js';

const key = identity => `bugreporter:filters:v1:${encodeURIComponent(identity.kind)}:${encodeURIComponent(identity.id)}`;
function read(identity, storage) {
  try { return JSON.parse((storage || localStorage).getItem(key(identity))) || {}; } catch { return {}; }
}
export function preferredProject(identity, storage) { return read(identity, storage).projectId || ''; }
export function restorePreferences(route, identity, storage) {
  const saved = read(identity, storage).projects?.[route.projectId];
  if (!saved) return route;
  try {
    const filters = readRoute(saved.filters).filters;
    const admin = readRoute(saved[route.view]);
    const email = saved.emails ? readRoute(saved.emails) : null;
    return { ...route,
      ...(!route.filtersSpecified ? { filters } : {}),
      ...(!route.adminFiltersSpecified ? { adminSearch: admin.adminSearch, adminSort: admin.adminSort } : {}),
      ...(!route.emailFiltersSpecified && email ? { emailSearch: email.emailSearch, emailSort: email.emailSort, emailDirection: email.emailDirection, emailType: email.emailType, emailDelivery: email.emailDelivery, emailFrom: email.emailFrom, emailTo: email.emailTo } : {}),
    };
  } catch { return route; }
}
export function savePreferences(route, identity, storage) {
  try {
    const target = storage || localStorage, saved = read(identity, target);
    const projects = saved.projects && typeof saved.projects === 'object' ? saved.projects : {};
    const project = projects[route.projectId] || {};
    project.filters = routeHref({ ...readRoute(''), filters: route.filters }).split('?')[1] || '';
    if (['collaborators', 'retention'].includes(route.view)) project[route.view] = new URLSearchParams({ adminSearch: route.adminSearch, adminSort: route.adminSort }).toString();
    if (route.view === 'emails') project.emails = routeHref({ ...readRoute(''), view: 'emails', emailSearch: route.emailSearch, emailSort: route.emailSort, emailDirection: route.emailDirection, emailType: route.emailType, emailDelivery: route.emailDelivery, emailFrom: route.emailFrom, emailTo: route.emailTo }).split('?')[1] || '';
    projects[route.projectId] = project;
    target.setItem(key(identity), JSON.stringify({ projectId: route.projectId, projects }));
  } catch { /* Navigation remains available when browser storage is blocked. */ }
}
// Comment order is one choice per browser, kept across reports and projects.
const orderKey = 'bugreporter:comment-order:v1';
export function commentOrder(storage) {
  try { return (storage || localStorage).getItem(orderKey) === 'newest' ? 'newest' : 'oldest'; } catch { return 'oldest'; }
}
export function saveCommentOrder(value, storage) {
  try { (storage || localStorage).setItem(orderKey, value === 'newest' ? 'newest' : 'oldest'); } catch { /* The choice lasts until reload when browser storage is blocked. */ }
}
// Theme is one choice per browser. No stored value means the page follows the system setting.
const themeKey = 'bugreporter:theme:v1';
export function themeChoice(storage) {
  try { const value = (storage || localStorage).getItem(themeKey); return value === 'light' || value === 'dark' ? value : 'system'; } catch { return 'system'; }
}
export function saveThemeChoice(value, storage) {
  try { const target = storage || localStorage; value === 'light' || value === 'dark' ? target.setItem(themeKey, value) : target.removeItem(themeKey); } catch { /* The choice lasts until reload when browser storage is blocked. */ }
}
export function applyTheme(value, root = document.documentElement) {
  if (value === 'light' || value === 'dark') root.dataset.theme = value;
  else delete root.dataset.theme;
}
