import test from "node:test";
import assert from "node:assert/strict";
import { odinAdapter } from "../src/adapters/odin.js";
import { createProjectRegistry } from "../src/projects.js";
const mappings = [
  {
    id: "local-a",
    name: "Project A",
    odinProjectId: "11",
    odinTenantId: "tenant-a",
    sites: [{ id: "site-a", origin: "https://host.example" }],
  },
];
test("Odin adapter requires delegated identity and tenant/project matches", async () => {
  let projects = [{ id: "11", tenantId: "tenant-b", role: "internal" }],
    calls = [];
  const adapter = odinAdapter({
    baseUrl: "https://odin.example",
    clientId: "client",
    clientSecret: "private",
    projects: createProjectRegistry({ seed: mappings }),
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return {
        ok: true,
        json: async () => ({
          identity: {
            id: "person",
            kind: "internal",
            name: "Person",
            tenantId: "tenant-a",
          },
          projects,
        }),
      };
    },
  });
  const identity = {
    id: "person",
    kind: "internal",
    tenantId: "tenant-a",
    accessToken: "delegated",
  };
  assert.equal((await adapter.getAccess(identity)).projects.length, 0);
  projects = [{ id: "11", tenantId: "tenant-a", role: "internal" }];
  assert.equal((await adapter.getAccess(identity)).projects[0].id, "local-a");
  assert.equal(calls[0].options.headers.Authorization, "Bearer delegated");
  await assert.rejects(
    adapter.getAccess({ id: "person", kind: "internal" }),
    /delegated/,
  );
  const url = new URL(
    adapter.authorizationUrl({
      state: "state",
      codeChallenge: "base64challenge",
      redirectUri: "https://reporter.example/api/auth/odin/callback",
    }),
  );
  assert.equal(url.pathname, "/app/oauth/authorize");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("scope"), "projects.read");
});
test("Odin collaborator lookup uses app token only for stakeholder lookup and fails closed", async () => {
  let tenant = "tenant-a",
    removed = false,
    calls = [];
  const adapter = odinAdapter({
    baseUrl: "https://odin.example",
    clientId: "client",
    clientSecret: "private",
    projects: createProjectRegistry({ seed: mappings }),
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith("/oauth/token"))
        return {
          ok: true,
          json: async () => ({ access_token: "app-token", expires_in: 3600 }),
        };
      if (removed) return { ok: false, status: 404 };
      return {
        ok: true,
        json: async () => ({
          collaborator: {
            id: "stakeholder",
            name: "Tester",
            email: "tester@example.test",
            projectId: "11",
            tenantId: tenant,
          },
        }),
      };
    },
  });
  const identity = {
    id: "stakeholder",
    kind: "collaborator",
    projectId: "local-a",
  };
  assert.equal(
    (await adapter.getAccess(identity)).projects[0].role,
    "collaborator",
  );
  assert.equal(
    JSON.parse(calls[0].options.body).grant_type,
    "client_credentials",
  );
  assert.match(calls[1].url, /collaborators\/stakeholder$/);
  assert.equal(calls[1].options.headers.Authorization, "Bearer app-token");
  tenant = "tenant-b";
  assert.equal((await adapter.getAccess(identity)).projects.length, 0);
  removed = true;
  assert.equal((await adapter.getAccess(identity)).projects.length, 0);
});

test("Odin adapter renews one-hour access without extending inactivity on background checks", async () => {
  let now = 1000000,
    serial = 0;
  const calls = [];
  const access = {
    identity: {
      id: "person",
      kind: "internal",
      name: "Person",
      tenantId: "tenant-a",
    },
    projects: [{ id: "11", tenantId: "tenant-a", role: "internal" }],
  };
  const adapter = odinAdapter({
    baseUrl: "https://odin.example",
    clientId: "client",
    clientSecret: "synthetic-private",
    projects: createProjectRegistry({ seed: mappings }),
    clock: () => now,
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname,
        body = options.body ? JSON.parse(options.body) : null;
      calls.push({ path, body });
      let value;
      if (path === "/api/v1/oauth/token")
        value = { access_token: "initial-delegated", expires_in: 3600 };
      else if (path === "/api/v1/bug-reporter/session")
        value = { refresh_token: "synthetic-refresh" };
      else if (path.endsWith("/session/refresh"))
        value = { access_token: "renewed-" + ++serial, expires_in: 3600 };
      else if (path.endsWith("/session/revoke")) value = { ok: true };
      else value = access;
      return { ok: true, json: async () => value };
    },
  });
  const identity = await adapter.exchangeCode({
    code: "code",
    codeVerifier: "verifier",
    redirectUri: "https://reporter.example/callback",
  });
  assert.equal(identity.refreshToken, "synthetic-refresh");
  now += 2 * 3600000;
  assert.equal((await adapter.getAccess(identity)).projects.length, 1);
  assert.equal(identity.accessToken, "renewed-1");
  assert.equal(
    calls.find((c) => c.path.endsWith("/session/refresh")).body.activity,
    false,
  );
  await adapter.getAccess(identity, { activity: true });
  assert.equal(identity.accessToken, "renewed-2");
  assert.equal(
    calls.filter((c) => c.path.endsWith("/session/refresh")).at(-1).body
      .activity,
    true,
  );
  await adapter.revoke(identity);
  assert.equal(calls.at(-1).path, "/api/v1/bug-reporter/session/revoke");
});

test("Odin mail adapter exposes only the narrow key delivery contract", async () => {
  const calls = [];
  const adapter = odinAdapter({
    baseUrl: "https://odin.example",
    clientId: "client",
    clientSecret: "synthetic-private",
    projects: createProjectRegistry({ seed: mappings }),
    fetchImpl: async (url, options) => {
      const path = new URL(url).pathname;
      calls.push({
        path,
        body: options.body ? JSON.parse(options.body) : null,
      });
      if (path.endsWith("/oauth/token"))
        return {
          ok: true,
          json: async () => ({
            access_token: "synthetic-app-token",
            expires_in: 3600,
          }),
        };
      return {
        ok: true,
        json: async () => ({
          delivery: { status: "queued", retryVersion: 0, error: null },
        }),
      };
    },
  });
  const message = {
    projectId: "local-a",
    collaboratorId: "stakeholder",
    keyId: "key-id",
    key: "a".repeat(43),
    expiresAt: "2026-09-25T12:00:00Z",
    reporterOrigin: "https://reporter.example",
    retryVersion: 0,
    to: "ignored@example.test",
    subject: "Ignored subject",
    text: "Ignored body",
  };
  assert.equal((await adapter.mailer.send(message)).status, "queued");
  const posted = calls.at(-1);
  assert.match(
    posted.path,
    /projects\/11\/collaborators\/stakeholder\/key-deliveries\/key-id$/,
  );
  assert.deepEqual(Object.keys(posted.body).sort(), [
    "expiresAt",
    "key",
    "reporterOrigin",
    "retryVersion",
    "websiteUrls",
  ]);
  assert.equal((await adapter.mailer.status(message)).status, "queued");
  assert.equal(calls.at(-1).body, null);
  const update = { kind: 'report-update', projectId: 'local-a', notificationId: 'notice-id', reporterId: 'viewer', reporterKind: 'internal', reportId: 'report-id', reportUrl: 'https://reporter.example/?reportId=report-id', title: 'Import failed', status: 'Resolved', comment: 'Fixed', to: 'ignored@example.test' };
  await adapter.mailer.send(update);
  assert.match(calls.at(-1).path, /projects\/11\/report-updates\/notice-id$/);
  assert.deepEqual(Object.keys(calls.at(-1).body).sort(), ['comment', 'reportId', 'reportUrl', 'reporterId', 'reporterKind', 'retryVersion', 'status', 'title']);
  await adapter.mailer.status(update); assert.equal(calls.at(-1).body, null);
});

test("Odin replies adapter lists and settles email replies with the application token", async () => {
  const calls = [];
  const reply = { id: "00000000-0000-4000-8000-000000000001", reportId: "report-id", reporterKind: "collaborator", reporterId: "stakeholder", receivedAt: "2026-09-25T12:00:00Z", text: "Still broken", attachments: [] };
  const adapter = odinAdapter({
    baseUrl: "https://odin.example",
    clientId: "client",
    clientSecret: "synthetic-private",
    projects: createProjectRegistry({ seed: mappings }),
    fetchImpl: async (url, options) => {
      const target = new URL(url);
      calls.push({ path: target.pathname, search: target.search, method: options.method, auth: options.headers.Authorization, body: options.body ? JSON.parse(options.body) : null });
      if (target.pathname.endsWith("/oauth/token")) return { ok: true, json: async () => ({ access_token: "synthetic-app-token", expires_in: 3600 }) };
      if (target.pathname.endsWith("/replies")) return { ok: true, json: async () => ({ replies: [reply] }) };
      if (target.pathname.includes("/missing/")) return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  assert.deepEqual(await adapter.replies.list("local-a"), [reply]);
  assert.equal(calls[0].body.scope, "projects.read");
  assert.deepEqual({ ...calls.at(-1), body: undefined }, { path: "/api/v1/bug-reporter/projects/11/replies", search: "?limit=10", method: "GET", auth: "Bearer synthetic-app-token", body: undefined });
  await adapter.replies.settle("local-a", reply.id, { outcome: "rejected", reason: "addition_limit" });
  assert.deepEqual(calls.at(-1), { path: `/api/v1/bug-reporter/projects/11/replies/${reply.id}/outcome`, search: "", method: "POST", auth: "Bearer synthetic-app-token", body: { outcome: "rejected", reason: "addition_limit" } });
  await assert.rejects(adapter.replies.settle("local-a", "missing", { outcome: "added" }), (error) => error.status === 404, "the status reaches the poller");
});

test("Odin adapter offers only assigned, unmapped internal projects for setup", async () => {
  const adapter = odinAdapter({
    baseUrl: "https://odin.example",
    clientId: "client",
    clientSecret: "private",
    projects: createProjectRegistry({ seed: mappings }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        identity: { id: "person", kind: "internal", name: "Person", tenantId: "tenant-a" },
        projects: [
          { id: "11", tenantId: "tenant-a", name: "Mapped", role: "internal" },
          { id: "12", tenantId: "tenant-a", name: "Second website", role: "internal" },
          { id: "13", tenantId: "tenant-a", name: "Stakeholder only", role: "collaborator" },
          { id: 14, tenantId: "tenant-a", role: "internal" },
        ],
      }),
    }),
  });
  const access = await adapter.getAccess({ id: "person", kind: "internal", tenantId: "tenant-a", accessToken: "delegated" });
  assert.deepEqual(access.projects.map((p) => p.id), ["local-a"]);
  assert.deepEqual(access.available, [
    { odinProjectId: "12", odinTenantId: "tenant-a", name: "Second website" },
    { odinProjectId: "14", odinTenantId: "tenant-a", name: "Odin project" },
  ]);
  adapter.projects.create(access.available[0]);
  assert.deepEqual((await adapter.getAccess({ id: "person", kind: "internal", tenantId: "tenant-a", accessToken: "delegated" })).available.map((p) => p.odinProjectId), ["14"]);
});
