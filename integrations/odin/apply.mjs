import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareReportingSessionRepository } from './repository-patch.mjs';
import { prepareReportingMail } from './mail-patch.mjs';

const source = dirname(fileURLToPath(import.meta.url));
const target = process.argv[2] && resolve(process.argv[2]);
if (!target) throw new Error('Usage: node apply.mjs /absolute/path/to/isolated/odin-checkout');
const routes = join(target, 'backend/src/modules/platform/platform.routes.js');
const router = join(target, 'frontend/src/router/index.js');
const client = join(target, 'frontend/src/lib/api/client.js');
const changes = [
  [routes, "import express, { Router } from 'express';", "import express, { Router } from 'express';\nimport { createBugReporterRouter } from '../bug-reporter/bug-reporter.routes.js';"],
  [routes, "  const router = Router();\n  router.post('/oauth/authorize'", "  const router = Router();\n  router.use('/bug-reporter', createBugReporterRouter({ authRepository, platformRepository, projectRepository, tokenService, ...dependencies }));\n  router.post('/oauth/authorize'"],
  [router, "import IntegrationAdminView from '../views/IntegrationAdminView.vue';", "import IntegrationAdminView from '../views/IntegrationAdminView.vue';\nimport BugReporterConsentView from '../views/BugReporterConsentView.vue';"],
  [router, 'const routes = [', "const routes = [\n  { path: '/oauth/authorize', name: 'bug-reporter-consent', component: BugReporterConsentView, meta: { requiresAuth: true } },"],
  [client, '    async getIntegrationWorkspace(', "    async getBugReporterConsent(input, token) { return (await request('/api/v1/bug-reporter/consent-info?' + new URLSearchParams(input), { token })).data; },\n    async authorizeBugReporter(input, token) { return (await request('/api/v1/oauth/authorize', { method: 'POST', body: input, token })).data; },\n    async getIntegrationWorkspace("],
];
const content = new Map();
for (const [file, before, after] of process.argv.includes('--refresh-only') ? [] : changes) {
  const value = content.get(file) ?? await readFile(file, 'utf8');
  if (!value.includes(before) || value.includes(after)) throw new Error('Patch anchor missing or already applied: ' + file);
  content.set(file, value.replace(before, after));
}
const repositoryPatch = await prepareReportingSessionRepository(target);
const mailChanges = await prepareReportingMail(target);
// Validate every patch anchor before changing any target file.
for (const [file, value] of content) await writeFile(file, value);
if (repositoryPatch.changed) await writeFile(repositoryPatch.file, repositoryPatch.value);
for (const change of mailChanges) await writeFile(change.file, change.value);
const moduleDir = join(target, 'backend/src/modules/bug-reporter');
await mkdir(moduleDir, { recursive: true });
await copyFile(join(source, 'backend/bug-reporter.routes.js'), join(moduleDir, 'bug-reporter.routes.js'));
await copyFile(join(source, 'backend/bug-reporter.sessions.js'), join(moduleDir, 'bug-reporter.sessions.js'));
await copyFile(join(source, 'backend/bug-reporter.updates.js'), join(moduleDir, 'bug-reporter.updates.js'));
await copyFile(join(source, 'backend/bug-reporter.mail.js'), join(moduleDir, 'bug-reporter.mail.js'));
await copyFile(join(source, 'backend/bug-reporter.mail-repository.js'), join(moduleDir, 'bug-reporter.mail-repository.js'));
await copyFile(join(source, 'backend/bug-reporter.tickets.js'), join(moduleDir, 'bug-reporter.tickets.js'));
await copyFile(join(source, 'backend/bug-reporter.tickets.test.js'), join(target, 'backend/test/bug-reporter.tickets.test.js'));
await copyFile(join(source, 'frontend/BugReporterConsentView.vue'), join(target, 'frontend/src/views/BugReporterConsentView.vue'));
await copyFile(join(source, 'backend/bug-reporter.test.js'), join(target, 'backend/test/bug-reporter.test.js'));
await copyFile(join(source, 'backend/bug-reporter.mysql.test.js'), join(target, 'backend/test/bug-reporter.mysql.test.js'));
await mkdir(join(target, 'backend/scripts'), { recursive:true });
await copyFile(join(source, 'backend/bug-reporter.migrate.mjs'), join(target, 'backend/scripts/bug-reporter-migrate.mjs'));
console.log('Applied the reporting bridge and consent screen to the isolated checkout.');
