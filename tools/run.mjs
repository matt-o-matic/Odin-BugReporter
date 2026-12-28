import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.env.npm_execpath || resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
const mode = process.argv[2];
const packages = ['backend', 'widget', 'frontend'];
function run(args, cwd = root) {
  return new Promise((done, fail) => { const child = spawn(process.execPath, args, { cwd, stdio: 'inherit' }); child.once('error', fail); child.once('exit', code => code === 0 ? done() : fail(new Error(`${args.join(' ')} exited ${code}`))); });
}
if (['install', 'build', 'test'].includes(mode)) {
  for (const name of packages) await run([npm, ...(mode === 'install' ? ['ci'] : ['run', mode]), '--prefix', name]);
  if (mode === 'test') await run(['--test', 'integrations/odin/test/apply.test.mjs']);
} else if (mode === 'dev') {
  const children = [spawn(process.execPath, ['backend/src/server.js'], { cwd: root, stdio: 'inherit' }), spawn(process.execPath, [npm, '--prefix', 'frontend', 'run', 'dev'], { cwd: root, stdio: 'inherit' }), spawn(process.execPath, ['tools/fixtures.mjs'], { cwd: root, stdio: 'inherit' })];
  const stop = () => children.forEach(child => child.kill());
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  for (const child of children) child.once('error', error => { console.error(error.message); stop(); process.exitCode = 1; });
} else throw new Error('Expected install, build, test, or dev.');
