// Run only in an isolated Odin checkout. All identities and credentials are synthetic.
import express from 'express';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from '../src/app.js';
import { createTokenService } from '../src/lib/auth/token-service.js';
import { createInMemoryAuthRepository } from '../src/modules/auth/auth.repository.js';
import { createInMemoryPlatformRepository } from '../src/modules/platform/platform.repository.js';
import { createOAuthApplicationForUser } from '../src/modules/platform/platform.service.js';
import { createInMemoryProjectsRepository } from '../src/modules/projects/projects.repository.js';
import { createInMemorySessionsRepository } from '../src/modules/sessions/sessions.repository.js';
import { createInMemoryAssistantRepository } from '../src/modules/assistant/assistant.repository.js';
import { createInMemoryMailRepository } from '../src/modules/mail/mail.repository.js';
import { processMailQueueBatch } from '../src/jobs/process-mail-queue.lib.js';
const tenantId = '11111111-1111-4111-8111-111111111111';
const users = [
  { id: 'fixture-admin', name: 'Fixture administrator', email: 'admin@example.test', password: 'Fixture-pass-123!', authMethod: 'basic', memberships: [{ tenantId, role: 'admin' }] },
  { id: 'fixture-viewer', name: 'Assigned viewer', email: 'viewer@example.test', password: 'Fixture-pass-123!', authMethod: 'basic', memberships: [{ tenantId, role: 'user' }] },
];
const authRepository = await createInMemoryAuthRepository({ disableDemoUser: true, tenants: [{ id: tenantId, name: 'Reporting fixture tenant' }], users });
const projectRepository = createInMemoryProjectsRepository({ authRepository, seed: { projects: [{ id: 'fixture-project', tenantId, name: 'Reporting integration fixture', epics: [] }] } });
projectRepository.state.projectMemberships.set('fixture-project', [{ id: 'fixture-viewer', role: 'viewer' }]);
const assistantRepository = createInMemoryAssistantRepository();
const collaborator = await assistantRepository.createProjectStakeholder({ projectId: 'fixture-project', tenantId, value: { name: 'Fixture collaborator', email: 'collaborator@example.test' } });
const platformRepository = createInMemoryPlatformRepository();
const client = await createOAuthApplicationForUser({ input: { name: 'Bug Reporter integration fixture', projectIds: ['fixture-project'], redirectUris: ['http://127.0.0.1:4331/api/auth/odin/callback'], scopes: ['projects.read'] }, projectRepository, repository: platformRepository, user: users[0] });
const tokenService = createTokenService({ issuer: 'bugreporter-integration-fixture', secret: 'local-synthetic-fixture-signing-secret-12345' });
const sessionsRepository = createInMemorySessionsRepository();
const mailRepository = createInMemoryMailRepository(), messages = [];
const odin = createApp({ authRepository, projectRepository, platformRepository, assistantRepository, mailRepository, sessionsRepository, tokenService, frontendAppUrl: 'http://127.0.0.1:4330/app', webhookSweepIntervalMs: 0 });
const app = express();
app.use('/fixture', express.json());
app.get('/fixture/mailbox', (_req, res) => { res.set('Cache-Control','no-store'); res.json({ messages }); });
app.post('/fixture/reset-delivery-blocks', (_req, res) => { mailRepository.state.optOut.clear(); res.json({ ok:true }); });
app.post('/fixture/process-mail', async (req, res, next) => {
  try {
    const summary = await processMailQueueBatch({ assistantRepository, mailRepository, env: { mailFromAddress:'reporting@example.test',mailFromName:'Odin fixture' }, transport: { async sendMail(message) { if(req.body?.fail) throw new Error('Synthetic provider failure'); messages.push({to:message.to,subject:message.subject,html:message.html}); return { messageId:'synthetic-delivery-'+messages.length }; } } });
    res.json(summary);
  } catch(error) { next(error); }
});
app.use((req, res, next) => req.path.startsWith('/api/') ? odin(req, res, next) : next());
app.use('/app', express.static(resolve('../frontend/dist')));
app.get('/app/*', (_req, res) => res.sendFile(resolve('../frontend/dist/index.html')));
const output = resolve('../.local'); mkdirSync(output, { recursive: true, mode: 0o700 });
writeFileSync(resolve(output, 'odin-fixture.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:4330', clientId: client.value.clientId, clientSecret: client.clientSecret, collaboratorId: collaborator.id, mappings: [{ id: 'project-a', name: 'Odin integration fixture', odinProjectId: 'fixture-project', odinTenantId: tenantId, sites: [{ id: 'site-a', origin: 'http://127.0.0.1:4332' }] }] }), { mode: 0o600 });
app.listen(4330, '127.0.0.1', () => console.log('Isolated Odin fixture listening on loopback4330; synthetic configuration written.'));
