import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { odinAdapter } from '../backend/src/adapters/odin.js';
import { createApp } from '../backend/src/app.js';
import { createProjectRegistry } from '../backend/src/projects.js';
import { openStore } from '../backend/src/store.js';

const root = resolve('.local/odin-integration');
mkdirSync(root, { recursive: true });
const config = JSON.parse(readFileSync('.local/odin-fixture.json', 'utf8'));
const { mappings, ...odin } = config;
const store = openStore(resolve(root, 'data'));
const adapter = odinAdapter({ ...odin, projects: createProjectRegistry({ db: store.db, seed: mappings }) });
const service = createApp({ directory: resolve(root, 'data'), store, adapter, origin: 'http://127.0.0.1:4331', mailer: adapter.mailer, frontendDirectory: resolve('frontend/dist'), widgetPath: resolve('widget/dist/widget.js') });
const refresh = () => service.resumeMail().catch(() => console.error('Odin fixture delivery status could not be refreshed.'));
await refresh();
const timer = setInterval(refresh, 30000);
timer.unref();
const server = service.app.listen(4331, '127.0.0.1', () => console.log('Reporter using actual Odin HTTP and mail adapters on 4331.'));
function stop() { clearInterval(timer); server.close(() => service.close()); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
