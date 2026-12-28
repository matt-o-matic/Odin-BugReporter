import { createServer } from 'node:http';
import { readFile, mkdir, mkdtemp } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

// The installed Firefox exercises the no-tab-capture path without a
// Playwright-patched Firefox or a simulated user agent.
const base = 'http://127.0.0.1:4327';
let finish;
const result = new Promise(resolve => finish = resolve);
const server = createServer(async (req, res) => {
  if (req.url.startsWith('/api/')) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ expiresAt: new Date(Date.now() + 3600000).toISOString(), identity: { id: 'fixture' }, reportingEnabled: true })); return; }
  if (req.url === '/result') { let body = ''; for await (const chunk of req) body += chunk; finish(JSON.parse(body)); res.end('ok'); return; }
  if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><html><head><title>Actual Firefox capture choice check</title><script>sessionStorage.setItem('bugreporter:${base}:project-a:site-a', JSON.stringify({ token: 'fixture-only', expiresAt: new Date(Date.now() + 3600000).toISOString(), enabled: true })); const attachShadow = Element.prototype.attachShadow; Element.prototype.attachShadow = function(options) { return attachShadow.call(this, this.hasAttribute("data-bugreporter") ? {...options, mode:"open"} : options); };</script><script src="/widget.js" data-project="project-a" data-site="site-a" data-service="${base}"></script></head><body><h1>Actual Firefox fixture</h1><input id="host" value="Host still usable"><script>
  window.addEventListener('DOMContentLoaded', async () => {
    let captureCalls = 0; navigator.mediaDevices.getDisplayMedia = async () => { captureCalls++; throw Error('Capture must not start in Firefox'); };
    const root = document.querySelector('[data-bugreporter]').shadowRoot;
    root.querySelector('.launcher').click();
    const menu = setInterval(() => { if (root.querySelector('.reporter-menu').hidden) return; clearInterval(menu); root.querySelector('[data-report]').click(); }, 50);
    const timer = setInterval(async () => {
      const dialog = root.querySelector('dialog'); if (!dialog) return;
      clearInterval(timer); document.querySelector('#host').value = 'Usable';
      await fetch('/result', { method:'POST', body:JSON.stringify({ userAgent:navigator.userAgent, title:dialog.getAttribute('aria-label'), actions:[...dialog.querySelectorAll('footer button')].map(b=>b.textContent), captureCalls, connectVisible:[...root.querySelectorAll('button')].some(b=>b.textContent.includes('Connect and enable')), hostValue:document.querySelector('#host').value }) });
    }, 50);
  });
  </script></body></html>`); return; }
  try { const data = await readFile(new URL('../dist' + req.url, import.meta.url)); res.setHeader('Content-Type', 'text/javascript'); res.end(data); } catch { res.statusCode = 404; res.end(); }
});
await new Promise(resolve => server.listen(4327, '127.0.0.1', resolve));
await mkdir(new URL('./evidence/', import.meta.url), { recursive: true });
const profile = await mkdtemp(join(tmpdir(), 'bugreporter-firefox-profile-'));
const child = spawn('C:/Program Files/Mozilla Firefox/firefox.exe', ['--headless', '--no-remote', '--profile', profile, base], { windowsHide: true, stdio: 'ignore' });
let timer;
try {
  const evidence = await Promise.race([result, new Promise((_, reject) => timer = setTimeout(() => reject(Error('Firefox fixture timed out')), 20000))]);
  assert.match(evidence.userAgent, /Firefox\//); assert.equal(evidence.title, 'Add a screenshot'); assert.deepEqual(evidence.actions, ['Use a screenshot', 'Capture this page']); assert.equal(evidence.captureCalls, 0); assert.equal(evidence.connectVisible, false); assert.equal(evidence.hostValue, 'Usable');
  console.log(JSON.stringify({ checks: 6, browser: 'Installed Firefox', evidence }, null, 2));
} finally { clearTimeout(timer); child.kill(); await new Promise(resolve => server.close(resolve)); }
