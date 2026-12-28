export class ApiError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
export async function request(path, { method = 'GET', body, csrfToken, signal } = {}) {
  const response = await fetch(path, {
    method, credentials: 'same-origin', signal,
    headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data?.error?.message || `Request failed (${response.status}).`, data?.error?.code);
  return data;
}
export function connectParameters(search) {
  const params = new URLSearchParams(search);
  const result = Object.fromEntries(['projectId', 'siteId', 'origin', 'nonce'].map(key => [key, params.get(key)]));
  if (Object.values(result).some(value => !value)) return null;
  try {
    const url = new URL(result.origin);
    if (url.origin !== result.origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return result;
  } catch { return null; }
}
export function reportQuery(filters, offset = 0) {
  const params = new URLSearchParams({ limit: '25', offset: String(offset) });
  for (const [key, value] of Object.entries(filters)) if (value) {
    // The list filters on one kind, so choosing both kinds is the same as choosing neither.
    if (key === 'kind') { if (value.length === 1) params.set(key, value[0]); continue; }
    if (Array.isArray(value)) { for (const item of value) params.append(key, item); continue; }
    if (['from', 'to'].includes(key) && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const instant = new Date(value + (key === 'from' ? 'T00:00:00.000' : 'T23:59:59.999'));
      params.set(key, instant.toISOString());
    } else params.set(key, value);
  }
  return params.toString();
}
export function emailQuery({ search = '', sort = 'createdAt', direction = 'descending', type = [], delivery = [], from = '', to = '' } = {}, offset = 0) {
  const params = new URLSearchParams({ limit: '25', offset: String(Math.max(0, Number(offset) || 0)), sort, direction });
  if (search.trim()) params.set('search', search.trim());
  for (const value of type) params.append('type', value);
  for (const value of delivery) params.append('delivery', value);
  for (const [key, value] of [['from', from], ['to', to]]) if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const instant = new Date(value + (key === 'from' ? 'T00:00:00.000' : 'T23:59:59.999'));
    params.set(key, instant.toISOString());
  }
  return params.toString();
}
export function logText(entry) {
  if (typeof entry === 'string') return entry;
  const values = entry.args ?? entry.values ?? entry.message ?? entry;
  return typeof values === 'string' ? values : JSON.stringify(values, null, 2);
}
