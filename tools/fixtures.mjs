import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const [port, file] of [[4322, 'plain.html'], [4323, 'framework.html']]) {
  createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const paths = { '/': ['text/html', resolve(root, 'fixtures', file)], '/style.css': ['text/css', resolve(root, 'fixtures/style.css')], '/vue.js': ['text/javascript', resolve(root, 'frontend/node_modules/vue/dist/vue.esm-browser.js')] };
    if (pathname === '/embedded') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end('<body style="font-family:system-ui;background:#e8f1e9;padding:16px">Cross-origin frame · visible in native tab capture</body>'); return; }
    const item = paths[pathname];
    if (!item) { res.writeHead(404); res.end(); return; }
    try { res.writeHead(200, { 'Content-Type': item[0], 'Cache-Control': 'no-store' }); res.end(await readFile(item[1])); }
    catch { res.writeHead(503); res.end('Build and install the frontend before using the framework fixture.'); }
  }).listen(port, '127.0.0.1', () => console.log(`Synthetic host fixture: ${port === 4322 ? 'http://127.0.0.1' : 'http://localhost'}:${port}`));
}
