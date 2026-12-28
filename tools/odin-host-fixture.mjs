import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const server = createServer(async (req, res) => {
  if (req.url !== '/' && req.url !== '/style.css') { res.writeHead(404); res.end(); return; }
  const stylesheet = req.url === '/style.css';
  const source = await readFile(new URL(stylesheet ? '../fixtures/style.css' : '../fixtures/plain.html', import.meta.url), 'utf8');
  res.writeHead(200, { 'Content-Type': stylesheet ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8' });
  res.end(stylesheet ? source : source.replaceAll(':4320', ':4331'));
});
server.listen(4332, '127.0.0.1', () => console.log('Static host for actual Odin source integration: http://127.0.0.1:4332'));
process.on('SIGINT', () => server.close());
