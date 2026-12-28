import assert from 'node:assert/strict';
import test from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createTokenService } from '../src/lib/auth/token-service.js';
import { createInMemoryAuthRepository } from '../src/modules/auth/auth.repository.js';
import { createInMemoryPlatformRepository } from '../src/modules/platform/platform.repository.js';
import { createInMemoryProjectsRepository } from '../src/modules/projects/projects.repository.js';
import { createInMemorySessionsRepository } from '../src/modules/sessions/sessions.repository.js';
import { createInMemoryWorkflowRepository } from '../src/modules/workflows/workflows.repository.js';
import { ensureTicketWorkflowBinding } from '../src/modules/workflows/ticket-workflow.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
const reportId = '22222222-2222-4222-8222-222222222222';
const reportUrl = `http://127.0.0.1:4320/?projectId=demo&reportId=${reportId}`;

async function fixture(scopes = ['projects.read', 'projects.write']) {
  const users = [
    { id: 'admin', name: 'Tenant admin', email: 'admin@example.test', password: 'Fixture-pass-123!', authMethod: 'basic', memberships: [{ tenantId, role: 'admin' }] },
    { id: 'member', name: 'Project member', email: 'member@example.test', password: 'Fixture-pass-123!', authMethod: 'basic', memberships: [{ tenantId, role: 'user' }] },
    { id: 'outsider', name: 'Other user', email: 'outsider@example.test', password: 'Fixture-pass-123!', authMethod: 'basic', memberships: [{ tenantId, role: 'user' }] },
  ];
  const authRepository = await createInMemoryAuthRepository({ disableDemoUser: true, tenants: [{ id: tenantId, name: 'Fixture tenant' }], users });
  const projectRepository = createInMemoryProjectsRepository({ authRepository, seed: { projects: [{ id: 'project-a', tenantId, name: 'Project A', epics: [] }, { id: 'project-b', tenantId, name: 'Project B', epics: [] }] } });
  projectRepository.state.projectMemberships.set('project-a', [{ id: 'member', role: 'editor' }]);
  const sessionsRepository = createInMemorySessionsRepository();
  const tokenService = createTokenService({ issuer: 'bugreporter-fixture', secret: 'only-a-local-fixture-signing-key-12345' });
  const token = tokenService.signSessionToken({ ...users[0], tenantId });
  await sessionsRepository.createSession({ expiryDate: new Date(tokenService.verifySessionToken(token).exp * 1000), token, userId: 'admin' });
  const platformRepository = createInMemoryPlatformRepository();
  // Odin binds the default ticket lifecycle to every new project.
  const workflowRepository = createInMemoryWorkflowRepository();
  await ensureTicketWorkflowBinding({ projectId: 'project-a', repository: workflowRepository, tenantId });
  const app = createApp({ authRepository, projectRepository, platformRepository, sessionsRepository, tokenService, workflowRepository, webhookSweepIntervalMs: 0 });
  const created = await request(app).post('/api/integrations/oauth-applications').set('Authorization', `Bearer ${token}`).send({ name: 'Bug Reporter fixture', projectIds: ['project-a'], redirectUris: ['http://127.0.0.1:4320/api/auth/odin/callback'], scopes });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const basic = `Basic ${Buffer.from(created.body.value.clientId + ':' + created.body.clientSecret).toString('base64')}`;
  const issued = await request(app).post('/api/v1/oauth/token').set('Authorization', basic).type('form').send({ grant_type: 'client_credentials', scope: scopes.join(' ') });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  return { app, projectRepository, workflowRepository, auth: `Bearer ${issued.body.access_token}` };
}
const body = (fields = {}, extra = {}) => ({ title: 'Checkout total is wrong', description: 'Steps: add two items. Expected $20; saw $10.', reportUrl, reporter: { kind: 'collaborator', id: 'stakeholder-1', name: 'External tester' }, fields, ...extra });

test('Bug Reporter tickets sync fields, comments and files through the application token', async () => {
  const { app, projectRepository, workflowRepository, auth } = await fixture();
  const put = (payload, id = reportId, project = 'project-a') => request(app).put(`/api/v1/bug-reporter/projects/${project}/tickets/${id}`).set('Authorization', auth).send(payload);

  assert.equal((await put(body({ status: 'New', priority: 'Normal', assigneeId: null }), reportId, 'project-b')).status, 404);
  assert.equal((await put(body({ status: 'New' }), 'not-a-uuid')).status, 404);
  assert.equal((await put(body({ status: 'Waiting' }))).status, 400);
  assert.equal((await put(body({ status: 'toString' }))).status, 400);
  assert.equal((await put(body({ assigneeId: ' ' }))).status, 400);
  assert.equal((await put(body({ priority: '__proto__' }))).status, 400);
  assert.equal((await put({ ...body(), reportUrl: `${reportUrl}&pad=${'x'.repeat(3000)}` })).status, 400);
  assert.equal((await put(body({ title: 'Two\nlines' }))).status, 400);
  assert.equal((await put({ ...body(), reportUrl: `https://evil.example/?reportId=${reportId}` })).status, 403);

  const created = await put(body({ status: 'New', priority: 'High', assigneeId: null }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual({ ...created.body.ticket, updatedAt: undefined, version: undefined }, { ticketId: reportId, status: 'New', odinStatus: 'new', priority: 'High', odinPriority: 2, assigneeId: null, title: 'Checkout total is wrong', updatedAt: undefined, version: undefined });
  const stored = (await projectRepository.getProjectDetail({ projectId: 'project-a', tenantId })).tickets.find(ticket => ticket.id === reportId);
  assert.equal(stored.category, 'defect');
  assert.equal(stored.externalReviewState, 'pending');
  assert.match(stored.description, /Reported by External tester in Bug Reporter/);

  const replay = await put(body({ status: 'New', priority: 'High', assigneeId: null }));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.ticket.version, created.body.ticket.version);

  assert.equal((await put(body({ assigneeId: 'outsider' }))).status, 409);
  const renamedInBody = await put(body({}, { title: 'Ignored after creation' }));
  assert.equal(renamedInBody.body.ticket.title, 'Checkout total is wrong');
  const updated = await put(body({ status: 'In progress', assigneeId: 'member', priority: 'Urgent', title: 'Checkout total halves' }, { actorId: 'member' }));
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.ticket.status, 'In progress');
  assert.equal(updated.body.ticket.assigneeId, 'member');
  assert.equal(updated.body.ticket.odinPriority, 1);
  assert.equal(updated.body.ticket.title, 'Checkout total halves');
  // In progress is reached through the workflow, one recorded transition at a time.
  const history = (await workflowRepository.listSnapshot({ tenantId })).histories.filter(item => item.itemId === reportId);
  assert.deepEqual(history.map(item => item.toState), ['triage', 'open', 'in_progress']);
  assert.equal(history[0].userId, 'member');
  const blocked = await put(body({ status: 'New' }));
  assert.equal(blocked.body.ticket.statusBlocked, true);
  assert.equal(blocked.body.ticket.status, 'In progress');

  const listed = await request(app).get(`/api/v1/bug-reporter/projects/project-a/tickets?reportIds=${reportId}`).set('Authorization', auth);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.tickets[0].status, 'In progress');

  const comments = `/api/v1/bug-reporter/projects/project-a/tickets/${reportId}/comments`;
  assert.equal((await request(app).post(comments).set('Authorization', auth).send({ authorId: 'outsider', body: 'Nope' })).status, 409);
  const comment = await request(app).post(comments).set('Authorization', auth).send({ authorId: 'member', body: 'Reproduced <b>locally</b>.\nSecond line.' });
  assert.equal(comment.status, 201, JSON.stringify(comment.body));
  const read = await request(app).get(comments).set('Authorization', auth);
  assert.deepEqual(read.body.comments.map(item => [item.id, item.authorId, item.authorName, item.body]), [[comment.body.comment.id, 'member', 'Project member', 'Reproduced <b>locally</b>.\nSecond line.']]);

  assert.equal((await request(app).put(`/api/v1/bug-reporter/projects/project-a/tickets/${reportId}/files/notes.pdf`).set('Authorization', auth).set('Content-Type', 'application/pdf').send(Buffer.from('%PDF'))).status, 400);
  const file = `/api/v1/bug-reporter/projects/project-a/tickets/${reportId}/files/bug-reporter-1-notes.pdf`;
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
  assert.equal((await request(app).put(file).set('Authorization', auth).set('Content-Type', 'image/svg+xml').send(Buffer.from('<svg/>'))).status, 400);
  const saved = await request(app).put(file).set('Authorization', auth).set('Content-Type', 'application/pdf').send(pdf);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  await request(app).put(file).set('Authorization', auth).set('Content-Type', 'application/pdf').send(pdf);
  const files = await projectRepository.listFiles({ projectId: 'project-a', targetId: reportId, targetType: 'ticket', tenantId });
  assert.deepEqual(files.map(item => item.fileName), ['bug-reporter-1-notes.pdf']);
  assert.equal(files[0].uploadedBy?.id ?? files[0].userId, 'admin');
});

test('ticket synchronization requires projects.write', async () => {
  const { app, auth } = await fixture(['projects.read']);
  assert.equal((await request(app).put(`/api/v1/bug-reporter/projects/project-a/tickets/${reportId}`).set('Authorization', auth).send(body({ status: 'New' }))).status, 403);
});

test('long descriptions fit the Odin item limit and keep the report link', async () => {
  const { app, projectRepository, auth } = await fixture();
  const created = await request(app).put(`/api/v1/bug-reporter/projects/project-a/tickets/${reportId}`).set('Authorization', auth).send(body({ status: 'New' }, { description: 'x'.repeat(20000) }));
  assert.equal(created.status, 201);
  const stored = (await projectRepository.getProjectDetail({ projectId: 'project-a', tenantId })).tickets.find(ticket => ticket.id === reportId);
  assert.ok(stored.description.length <= 5000);
  assert.ok(stored.description.includes(reportUrl));
});

test('a ticket binding to a workflow that no longer supports tickets is rejected', async () => {
  const { app, workflowRepository, auth } = await fixture();
  const workflow = (await workflowRepository.listSnapshot({ tenantId })).workflows[0];
  await workflowRepository.updateWorkflow({ tenantId, workflowId: workflow.id, input: { itemTypes: ['task'], expectedVersion: workflow.version } });
  const response = await request(app).put(`/api/v1/bug-reporter/projects/project-a/tickets/${reportId}`).set('Authorization', auth).send(body({ status: 'New' }));
  assert.equal(response.status, 409);
});
