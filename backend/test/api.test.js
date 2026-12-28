import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, DAY } from "../src/app.js";
import { fixtureAdapter } from "../src/fixtures.js";
import { DatabaseSync } from "node:sqlite";
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=";
const faultlineConfig = { origin: 'https://faultline.example.test', organizationId: 'org_test', sourceId: 'odin_test', token: 'a'.repeat(43) };

test('automatic FaultLine promotion is project scoped, opt-in, durable, and never backfills reports', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'reporter-auto-'));
  let unavailable = true, s;
  t.after(async () => { await s?.stopFaultline(); await s?.close(); rmSync(directory, { recursive: true, force: true }); });
  const sends = [], received = new Map();
  const faultlineFetch = async (url, init) => {
    if (init.method === 'GET') {
      if (url.pathname.endsWith('/resolution')) return Response.json({ reportId: url.pathname.split('/').at(-2), incidentId: received.get(url.pathname.split('/').at(-2)), merged: false });
      return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/site' });
    }
    const data = JSON.parse(init.body); sends.push(data);
    received.set(data.reportId, 'inc_' + data.reportId);
    if (unavailable) throw new Error('Lost reply after accepting report');
    return Response.json({ incidentId: received.get(data.reportId) });
  };
  s = await setup(t, { directory, faultlineFetch });
  const member = await s.login('member-a'), tester = await s.login('collaborator-a'), outsider = await s.login('outsider');
  const project = '/api/projects/project-a', settings = project + '/faultline';
  const toggle = (autoPromote, session = member, path = settings) => s.request(path, { method: 'PATCH', session, body: { autoPromote } });
  assert.equal((await toggle(true)).status, 409);
  await s.request(settings, { method: 'PUT', session: member, body: faultlineConfig });
  assert.equal((await s.request(settings, { session: member })).data.autoPromote, false);
  for (const session of [tester, outsider]) assert.equal((await toggle(true, session)).status, 403);
  assert.equal((await toggle(true, await s.login('member-b'), '/api/projects/project-b/faultline')).status, 403);
  assert.equal((await toggle('true')).status, 400);
  const create = async (id, captured = false, projectPath = project) => (await s.request(projectPath + (captured ? '/reports' : '/dashboard-reports'), { method: 'POST', session: tester, body: captured ? payload(id) : { clientReportId: id, description: 'Same bug description' } })).data.report;
  const before = await create('before');
  assert.equal((await toggle(true)).status, 200);
  await s.request(settings, { method: 'PUT', session: member, body: { ...faultlineConfig, token: 'b'.repeat(43) } });
  assert.equal((await s.request(settings, { session: member })).data.autoPromote, true, 'connection replacement preserves preference');
  const dashboard = await create('dashboard'), widget = await create('widget', true);
  const other = (await s.request('/api/projects/project-b/dashboard-reports', { method: 'POST', session: member, body: { clientReportId: 'other-project', description: 'Other project' } })).data.report;
  const detail = async id => (await s.request(project + '/reports/' + id, { session: member })).data.report;
  assert.equal((await detail(dashboard.id)).faultlinePromotion.status, 'pending');
  assert.equal((await s.request(project + '/reports/' + dashboard.id, { session: tester })).data.report.faultlinePromotion, undefined);
  await s.resumeFaultline();
  assert.equal(sends.length, 2);
  assert.equal((await detail(widget.id)).faultlinePromotion.status, 'retrying');
  assert.equal((await detail(dashboard.id)).faultlinePromotion.attempts, 1);
  await s.resumeFaultline(); assert.equal(sends.length, 2, 'backoff prevents immediate retries');
  await toggle(false);
  const disabled = await create('disabled');
  s.advance(120000); await s.resumeFaultline(); assert.equal(sends.length, 2);
  assert.equal((await detail(widget.id)).faultlinePromotion.status, 'paused');
  const changed = await s.request(project + '/reports/' + widget.id, { method: 'PATCH', session: member, body: { version: 1, status: 'Closed', assigneeId: 'member-b' } });
  assert.equal(changed.status, 200);
  await s.stopFaultline(); await s.close();
  s = await setup(t, { directory, faultlineFetch });
  s.advance(120000); unavailable = false;
  await s.resumeFaultline(); assert.equal(sends.length, 2, 'disabled preference survives restart');
  await toggle(true);
  await s.resumeFaultline();
  assert.equal(sends.length, 4);
  assert.equal(received.size, 2, 'retries retain each report identity');
  assert.deepEqual(new Set(sends.map(item => item.reportId)), new Set([dashboard.id, widget.id]));
  for (const id of [dashboard.id, widget.id]) {
    const report = await detail(id);
    assert.equal(report.faultline.incidentId, 'inc_' + id);
    assert.equal(report.faultlinePromotion, null);
    assert.equal(report.status, id === widget.id ? 'Closed' : 'In progress'); assert.equal(report.assigneeId, id === widget.id ? 'member-b' : null);
  }
  for (const id of [before.id, disabled.id, other.id]) assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM faultline_promotions WHERE report_id=?').get(id).n, 0);
  const replay = await create('before'); assert.equal(replay.id, before.id);
  await s.resumeFaultline(); assert.equal(sends.length, 4, 'replayed old submissions are not backfilled');
});

test('concurrent automatic and manual FaultLine sends share one request and preserve edits during delivery', async t => {
  let enter, release, posts = 0;
  const entered = new Promise(resolve => { enter = resolve; });
  const s = await setup(t, { faultlineFetch: async (url, init) => {
    if (init.method === 'GET') {
      if (url.pathname.endsWith('/resolution')) return Response.json({ reportId: url.pathname.split('/').at(-2), incidentId: 'inc_concurrent', merged: false });
      return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/site' });
    }
    posts++; enter(); await new Promise(resolve => { release = resolve; });
    return Response.json({ incidentId: 'inc_concurrent' });
  } });
  const member = await s.login('member-a'), project = '/api/projects/project-a';
  await s.request(project + '/faultline', { method: 'PUT', session: member, body: faultlineConfig });
  await s.request(project + '/faultline', { method: 'PATCH', session: member, body: { autoPromote: true } });
  const report = (await s.request(project + '/dashboard-reports', { method: 'POST', session: member, body: { clientReportId: 'concurrent', description: 'Export fails' } })).data.report;
  const path = project + '/reports/' + report.id;
  const auto = s.resumeFaultline(); await entered;
  const manual = s.request(path + '/faultline', { method: 'POST', session: member, body: {} });
  const edited = await s.request(path, { method: 'PATCH', session: member, body: { version: 1, status: 'Closed', priority: 'Urgent', assigneeId: 'member-b' } });
  assert.equal(edited.status, 200); release(); await auto;
  assert.equal((await manual).status, 200); assert.equal(posts, 1);
  const current = (await s.request(path, { session: member })).data.report;
  assert.equal(current.status, 'Closed'); assert.equal(current.priority, 'Urgent'); assert.equal(current.assigneeId, 'member-b');
  assert.equal(current.version, 3); assert.equal(current.faultline.incidentId, 'inc_concurrent');
  assert.equal(s.store.db.prepare('SELECT generation FROM odin_tickets WHERE report_id=?').get(report.id).generation, 3);
});

test('automatic FaultLine work aborts on shutdown and remains queued for restart', async t => {
  let entered;
  const pending = new Promise(resolve => { entered = resolve; });
  const s = await setup(t, { faultlineFetch: async (_url, init) => {
    if (init.method === 'GET') return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/site' });
    entered();
    await new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }));
  } });
  const member = await s.login('member-a'), project = '/api/projects/project-a';
  await s.request(project + '/faultline', { method: 'PUT', session: member, body: faultlineConfig });
  await s.request(project + '/faultline', { method: 'PATCH', session: member, body: { autoPromote: true } });
  const report = (await s.request(project + '/dashboard-reports', { method: 'POST', session: member, body: { clientReportId: 'shutdown', description: 'Export fails' } })).data.report;
  const running = s.resumeFaultline(); await pending; await s.stopFaultline(); await running;
  assert.equal(s.store.db.prepare('SELECT attempts FROM faultline_promotions WHERE report_id=?').get(report.id).attempts, 0);
  assert.equal(s.store.db.prepare('SELECT COUNT(*) AS n FROM faultline_reports').get().n, 0);
});

test('disabling automatic sending pauses in-flight completion and queued reports never change destination silently', async t => {
  let enter, release, hold = true;
  const entered = new Promise(resolve => { enter = resolve; }), sent = [];
  const s = await setup(t, { faultlineFetch: async (url, init) => {
    if (init.method === 'GET') {
      if (url.pathname.endsWith('/resolution')) return Response.json({ reportId: url.pathname.split('/').at(-2), incidentId: 'inc_paused', merged: false });
      return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/site' });
    }
    sent.push({ url: url.href, data: JSON.parse(init.body) });
    if (hold) { enter(); await new Promise(resolve => { release = resolve; }); }
    return Response.json({ incidentId: 'inc_paused' });
  } });
  const member = await s.login('member-a'), project = '/api/projects/project-a', settings = project + '/faultline';
  const toggle = autoPromote => s.request(settings, { method: 'PATCH', session: member, body: { autoPromote } });
  await s.request(settings, { method: 'PUT', session: member, body: faultlineConfig });
  await toggle(true);
  const report = (await s.request(project + '/dashboard-reports', { method: 'POST', session: member, body: { clientReportId: 'paused', description: 'Export fails' } })).data.report;
  const path = project + '/reports/' + report.id;
  const work = s.resumeFaultline(); await entered; await toggle(false); release(); await work;
  let current = (await s.request(path, { session: member })).data.report;
  assert.equal(current.status, 'New'); assert.equal(current.faultline, null); assert.equal(current.faultlinePromotion.status, 'paused');
  hold = false; await toggle(true);
  await s.request(settings, { method: 'PUT', session: member, body: { ...faultlineConfig, sourceId: 'odin_replacement' } });
  s.advance(60000); await s.resumeFaultline();
  assert.equal(sent.length, 1);
  current = (await s.request(path, { session: member })).data.report;
  assert.match(current.faultlinePromotion.error, /destination changed/);
  await s.request(settings, { method: 'PUT', session: member, body: faultlineConfig });
  s.advance(120000); await s.resumeFaultline();
  assert.equal(sent.length, 2); assert.equal(sent[0].data.reportId, sent[1].data.reportId); assert.equal(sent[0].url, sent[1].url);
  assert.equal((await s.request(path, { session: member })).data.report.faultline.incidentId, 'inc_paused');
});
const fetchBlockedPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77,
  79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135,
  137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6697, 10080,
]);

test('multiple filters union within fields, intersect across fields and preserve ownership', async t => {
  const s = await setup(t), member = await s.login('member-a'), tester = await s.login('collaborator-a');
  const path = '/api/projects/project-a/reports', ids = [];
  for (const [index, status, priority, assigneeId] of [[0, 'New', 'High', null], [1, 'Triaged', 'Urgent', 'member-a'], [2, 'Resolved', 'High', 'member-b'], [3, 'New', 'Low', null]]) {
    const created = await s.request(path, { method: 'POST', session: index === 0 ? tester : member, body: payload('multi-' + index) });
    ids.push(created.data.report.id);
    const updated = await s.request(path + '/' + ids.at(-1), { method: 'PATCH', session: member, body: { version: 1, status, priority, assigneeId } });
    assert.equal(updated.status, 200);
  }
  const query = '?status=New&status=Triaged&priority=High&priority=Urgent&assignee=unassigned&assignee=member-a';
  const result = await s.request(path + query, { session: member });
  assert.equal(result.data.total, 2);
  assert.deepEqual(new Set(result.data.reports.map(r => r.id)), new Set(ids.slice(0, 2)));
  assert.equal((await s.request(path + query + '&limit=1&offset=1', { session: member })).data.reports.length, 1);
  assert.deepEqual((await s.request(path + query, { session: tester })).data.reports.map(r => r.id), [ids[0]]);
  assert.equal((await s.request(path + '?status=Invalid', { session: member })).status, 400);
  assert.equal((await s.request(path + '?assignee=%27%20OR%201%3D1--', { session: member })).data.total, 0);
});

test("FaultLine forwarding is internal-only, checks the Odin mapping and retries with the same report identity", async (t) => {
  const sends = [];
  let unavailable = true;
  const s = await setup(t, { faultlineFetch: async (url, init) => {
    if (init.method === "GET") return Response.json({ ...s.adapter.projectReference("project-a"), reporterOrigin: "http://127.0.0.1:4320", repositorySlug: "acme/website" });
    sends.push(JSON.parse(init.body));
    if (unavailable) throw new Error("Lost reply");
    return Response.json({ incidentId: "inc_test" });
  } });
  const member = await s.login("member-a"), tester = await s.login("collaborator-a"), outsider = await s.login("outsider");
  const project = "/api/projects/project-a", config = { origin: "https://faultline.example.test", organizationId: "org_test", sourceId: "odin_test", token: "a".repeat(43) };
  assert.equal((await s.request(project + "/faultline", { method: "PUT", session: tester, body: config })).status, 403);
  assert.equal((await s.request(project + "/faultline", { method: "PUT", session: outsider, body: config })).status, 403);
  assert.equal((await s.request(project + "/faultline", { method: "PUT", session: member, body: { ...config, origin: "https://evil.example" } })).status, 400);
  assert.equal((await s.request(project + "/faultline", { method: "PUT", session: member, body: config })).status, 200);
  const summary = (await s.request(project + "/faultline", { session: member })).data;
  assert.equal(summary.connected, true);
  assert.equal(JSON.stringify(summary).includes(config.token), false);
  assert.equal(readFileSync(join(s.directory, "reporter.sqlite")).includes(config.token), false);
  const created = await s.request(project + "/reports", { method: "POST", session: tester, body: payload("faultline") });
  const path = project + "/reports/" + created.data.report.id;
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Private team note" } });
  assert.equal((await s.request(path + "/faultline", { method: "POST", session: tester, body: {} })).status, 403);
  assert.equal((await s.request(path + "/faultline", { method: "POST", session: member, body: {} })).status, 502);
  assert.equal((await s.request(path, { session: member })).data.report.status, 'New');
  assert.equal((await s.request(path, { session: member })).data.report.assigneeId, null);
  unavailable = false;
  const sent = await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  assert.equal(sent.status, 200);
  assert.equal(sent.data.incidentId, "inc_test");
  assert.equal(sent.data.report.status, 'In progress');
  assert.equal(sent.data.report.assigneeId, 'member-a');
  assert.equal(sent.data.report.version, 2);
  await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  assert.equal(sends.length, 2);
  assert.equal(sends[0].reportId, sends[1].reportId);
  assert.equal(sends[1].evidence.logs[0].args[0], "password=useful-debug-value");
  assert.equal(sends[1].evidence.screenshot, png.slice(22));
  assert.equal(JSON.stringify(sends[1]).includes("Private team note"), false);
  assert.equal((await s.request(path, { session: member })).data.report.faultline.incidentId, "inc_test");
  assert.equal((await s.request(path, { session: tester })).data.report.faultline, undefined);
  await s.request(path, { method: 'PATCH', session: member, body: { version: 2, status: 'Triaged', assigneeId: 'member-b' } });
  const replay = await s.request(path + '/faultline', { method: 'POST', session: member, body: {} });
  assert.equal(replay.data.report.status, 'Triaged');
  assert.equal(replay.data.report.assigneeId, 'member-b');
});
const payload = (id = "one") => ({
  clientReportId: id,
  siteId: "site-a",
  capturedAt: "2026-09-17T12:00:00Z",
  description: "Checkout broken; do not redact token=useful-debug-value",
  screenshot: png,
  originalScreenshot: png,
  annotations: [{ type: "text", text: "A label" }],
  logs: [{ level: "error", args: ["password=useful-debug-value"] }],
  completeness: { droppedEntries: 12, shortenedValues: 1, bytes: 50 },
  environment: {
    pageUrl: "http://127.0.0.1:4322/cart",
    viewport: { width: 1440, height: 900 },
    userAgent: "Fixture Chrome",
  },
});
async function setup(t, options = {}) {
  const directory =
    options.directory || mkdtempSync(join(tmpdir(), "reporter-test-"));
  let now = Date.parse("2026-09-17T12:00:00Z");
  const adapter = options.adapter || fixtureAdapter(),
    mail = [];
  const service = createApp({
    directory,
    fixture: true,
    adapter,
    clock: () => now,
    mailer: {
      async send(message) {
        mail.push(message);
      },
    },
    ...options,
  });
  const server = service.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  while (fetchBlockedPorts.has(server.address().port)) {
    await new Promise((resolve) => server.close(resolve));
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
  }
  const base = `http://127.0.0.1:${server.address().port}`;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => server.close(resolve));
    service.close();
  }
  t.after(async () => {
    await close();
    if (!options.directory) rmSync(directory, { recursive: true, force: true });
  });
  async function request(
    path,
    { method = "GET", body, session, headers = {}, redirect = "manual" } = {},
  ) {
    const response = await fetch(base + path, {
      method,
      redirect,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(session
          ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf }
          : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = response.headers.get("content-type");
    const data = type?.includes("json")
      ? await response.json()
      : await response.arrayBuffer();
    return { status: response.status, data, response };
  }
  async function login(id) {
    const result = await request("/api/dev/login", {
      method: "POST",
      body: { identityId: id },
    });
    assert.equal(result.status, 200);
    const cookie = result.response.headers.get("set-cookie").split(";")[0];
    const current = await request("/api/session", {
      headers: { Cookie: cookie },
    });
    return { cookie, csrf: current.data.csrfToken };
  }
  return {
    ...service,
    directory,
    adapter,
    mail,
    request,
    login,
    close,
    setTime: (value) => {
      now = value;
    },
    advance: (value) => {
      now += value;
    },
    now: () => now,
  };
}
test("AC-07/08/09 project and ownership matrix includes images, logs, comments and mutations", async (t) => {
  const s = await setup(t),
    internal = await s.login("member-a"),
    a = await s.login("collaborator-a"),
    b = await s.login("collaborator-b"),
    outsider = await s.login("outsider");
  const created = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: a,
    body: payload(),
  });
  assert.equal(created.status, 201);
  const id = created.data.report.id,
    path = `/api/projects/project-a/reports/${id}`;
  assert.equal(
    (
      await s.request(path + "/comments", {
        method: "POST",
        session: internal,
        body: { body: "Internal detail" },
      })
    ).status,
    201,
  );
  for (const suffix of ["", "/image", "/original-image"]) {
    assert.equal((await s.request(path + suffix, { session: a })).status, 200);
    assert.equal((await s.request(path + suffix, { session: b })).status, 404);
    assert.equal(
      (await s.request(path + suffix, { session: outsider })).status,
      403,
    );
    assert.equal((await s.request(path + suffix)).status, 401);
  }
  const detail = (await s.request(path, { session: a })).data.report;
  assert.equal("comments" in detail, false);
  assert.match(detail.logs[0].args[0], /password=useful/);
  assert.equal(
    (await s.request(path, { session: internal })).data.report.comments.length,
    1,
  );
  assert.equal(
    (await s.request("/api/projects/project-a/reports", { session: b })).data
      .total,
    0,
  );
  assert.equal(
    (
      await s.request(path, {
        method: "PATCH",
        session: a,
        body: { version: 1, status: "Closed" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await s.request(path + "/comments", {
        method: "POST",
        session: a,
        body: { body: "No" },
      })
    ).status,
    403,
  );
  for (const suffix of ["members", "collaborators", "retention"])
    assert.equal(
      (await s.request("/api/projects/project-a/" + suffix, { session: a }))
        .status,
      403,
    );
  assert.equal(
    (
      await s.request(
        "/api/projects/project-a/collaborators/collaborator-b/keys",
        { method: "POST", session: a },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await s.request("/api/projects/project-b/reports", {
        method: "POST",
        session: a,
        body: payload("cross"),
      })
    ).status,
    403,
  );
  s.adapter.memberships.set("collaborator-a", []);
  assert.equal((await s.request(path, { session: a })).status, 403);
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        session: a,
        body: payload("removed"),
      })
    ).status,
    403,
  );
});
test("AC-05/06 idempotent submission, full log allowance, persistence and invalid evidence", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-restart-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const s = await setup(t, { directory }),
    member = await s.login("member-a");
  const report = payload("persist");
  report.logs = [{ value: "x".repeat(5 * 1024 * 1024 - 14) }];
  assert.equal(Buffer.byteLength(JSON.stringify(report.logs)), 5 * 1024 * 1024);
  const first = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: member,
    body: report,
  });
  assert.equal(first.status, 201);
  const second = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: member,
    body: report,
  });
  assert.equal(second.data.replayed, true);
  assert.equal(second.data.report.id, first.data.report.id);
  await s.close();
  const restarted = await setup(t, { directory });
  assert.equal(
    (
      await restarted.request("/api/projects/project-a/reports", {
        session: member,
      })
    ).data.total,
    1,
  );
  assert.equal(
    (
      await restarted.request(
        `/api/projects/project-a/reports/${first.data.report.id}/image`,
        { session: member },
      )
    ).status,
    200,
  );
  const tooLarge = payload("too-large");
  tooLarge.logs = [{ value: "x".repeat(5 * 1024 * 1024) }];
  assert.equal(
    (
      await restarted.request("/api/projects/project-a/reports", {
        method: "POST",
        session: member,
        body: tooLarge,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await restarted.request("/api/projects/project-a/reports", {
        method: "POST",
        session: member,
        body: { ...payload("bad"), screenshot: "data:image/png;base64,xxxx" },
      })
    ).status,
    400,
  );
  await restarted.close();
});
test("AC-07 filtering, assignment, all statuses and optimistic conflicts", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  const created = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: member,
    body: payload(),
  });
  let report = created.data.report;
  const path = `/api/projects/project-a/reports/${report.id}`;
  assert.equal(
    (
      await s.request(path, {
        method: "PATCH",
        session: member,
        body: { version: report.version, assigneeId: "outsider" },
      })
    ).status,
    400,
  );
  for (const status of [
    "Triaged",
    "In progress",
    "Resolved",
    "Closed",
    "New",
  ]) {
    const result = await s.request(path, {
      method: "PATCH",
      session: member,
      body: {
        version: report.version,
        status,
        priority: "High",
        assigneeId: "member-b",
      },
    });
    assert.equal(result.status, 200);
    report = result.data.report;
    assert.equal(report.status, status);
    assert.equal(!!report.closedAt, status === "Closed");
  }
  assert.equal(
    (
      await s.request(path, {
        method: "PATCH",
        session: member,
        body: { version: 1, status: "Closed" },
      })
    ).status,
    409,
  );
  const filtered = await s.request(
    "/api/projects/project-a/reports?search=checkout&status=New&priority=High&assignee=member-b&from=2026-09-17&to=2026-09-18",
    { session: member },
  );
  assert.equal(filtered.data.total, 1);
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports?search=absent", {
        session: member,
      })
    ).data.total,
    0,
  );
});
test("AC-14 one-time keys expire exactly at seven days and sessions slide only with activity", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  async function issue() {
    const result = await s.request(
      "/api/projects/project-a/collaborators/collaborator-a/keys",
      { method: "POST", session: member },
    );
    assert.equal(result.status, 201);
    assert.equal(result.data.key.status, "sent");
    assert.equal(JSON.stringify(result.data).includes("one-time"), false);
    return s.mail.at(-1).key;
  }
  const key = await issue();
  assert.equal(s.mail[0].to, "casey@example.test");
  const issued = s.now();
  s.advance(7 * DAY - 1);
  const redemption = await s.request("/api/auth/key", {
    method: "POST",
    body: { key },
  });
  assert.equal(redemption.status, 200);
  assert.equal(
    (await s.request("/api/auth/key", { method: "POST", body: { key } }))
      .status,
    401,
  );
  const cookie = redemption.response.headers.get("set-cookie").split(";")[0],
    sessionResponse = await s.request("/api/session", {
      headers: { Cookie: cookie },
    }),
    session = { cookie, csrf: sessionResponse.data.csrfToken };
  s.advance(29 * DAY);
  assert.equal((await s.request("/api/session", { session })).status, 200);
  assert.equal(
    (await s.request("/api/session/activity", { method: "POST", session }))
      .status,
    200,
  );
  s.advance(29 * DAY);
  assert.equal((await s.request("/api/session", { session })).status, 200);
  s.advance(DAY);
  assert.equal((await s.request("/api/session", { session })).status, 401);
  assert.equal(
    (await s.request("/api/session/activity", { method: "POST", session }))
      .status,
    401,
  );
  s.setTime(issued);
  const exact = await issue();
  s.advance(7 * DAY);
  assert.equal(
    (await s.request("/api/auth/key", { method: "POST", body: { key: exact } }))
      .status,
    401,
  );
  s.advance(1);
  assert.equal(
    (await s.request("/api/auth/key", { method: "POST", body: { key: exact } }))
      .status,
    401,
  );
});
test("AC-14 failed delivery survives restart, retries recorded recipient, revoke and concurrent redemption", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-mail-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const s = await setup(t, {
      directory,
      mailer: {
        async send() {
          throw new Error("smtp secret must not leak");
        },
      },
    }),
    member = await s.login("member-a");
  const first = await s.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    {
      method: "POST",
      session: member,
      body: { email: "attacker@example.test" },
    },
  );
  assert.equal(first.data.key.status, "failed");
  assert.doesNotMatch(first.data.key.error, /secret/);
  const id = first.data.key.id;
  await s.close();
  const restarted = await setup(t, { directory });
  assert.equal(
    (
      await restarted.request("/api/projects/project-a/collaborators", {
        session: member,
      })
    ).data.collaborators[0].key.status,
    "failed",
  );
  assert.equal(
    (
      await restarted.request(`/api/projects/project-a/keys/${id}/retry`, {
        method: "POST",
        session: member,
      })
    ).data.key.status,
    "sent",
  );
  assert.equal(restarted.mail[0].to, "casey@example.test");
  const key = restarted.mail[0].key;
  const results = await Promise.all(
    [1, 2].map(() =>
      restarted.request("/api/auth/key", { method: "POST", body: { key } }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
  const next = await restarted.request(
    "/api/projects/project-a/collaborators/collaborator-b/keys",
    { method: "POST", session: member },
  );
  const revokedKey = restarted.mail.at(-1).key;
  await restarted.request(
    `/api/projects/project-a/keys/${next.data.key.id}/revoke`,
    { method: "POST", session: member },
  );
  assert.equal(
    (
      await restarted.request("/api/auth/key", {
        method: "POST",
        body: { key: revokedKey },
      })
    ).status,
    401,
  );
  assert.equal(
    readFileSync(join(directory, "reporter.sqlite")).includes(
      Buffer.from(revokedKey),
    ),
    false,
  );
  await restarted.close();
});
test("AC-11/14 handoff exact binding, one use, widget CORS, token scope and logout", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  const body = {
    projectId: "project-a",
    siteId: "site-a",
    origin: "http://127.0.0.1:4322",
    nonce: "request-nonce",
  };
  const authorized = await s.request("/api/widget/authorize", {
    method: "POST",
    session: member,
    body,
  });
  assert.equal(authorized.status, 200);
  const exchangeBody = {
    code: authorized.data.code,
    projectId: body.projectId,
    siteId: body.siteId,
    nonce: body.nonce,
  };
  assert.equal(
    (
      await s.request("/api/widget/exchange", {
        method: "POST",
        body: exchangeBody,
        headers: { Origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  const exchange = await s.request("/api/widget/exchange", {
    method: "POST",
    body: exchangeBody,
    headers: { Origin: body.origin },
  });
  assert.equal(exchange.status, 200);
  assert.equal(
    (
      await s.request("/api/widget/exchange", {
        method: "POST",
        body: exchangeBody,
        headers: { Origin: body.origin },
      })
    ).status,
    401,
  );
  const headers = {
    Origin: body.origin,
    Authorization: "Bearer " + exchange.data.token,
  };
  assert.equal(
    (await s.request("/api/widget/session", { headers })).status,
    200,
  );
  assert.equal(
    (await s.request("/api/projects/project-a/reports", { headers })).status,
    403,
  );
  assert.equal(
    (
      await s.request("/api/widget/authorize", {
        method: "POST",
        headers,
        body: {
          ...body,
          projectId: "project-b",
          siteId: "site-b",
          origin: "http://127.0.0.1:4324",
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        body: payload(),
        headers,
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        session: member,
        body: payload("cookie-cross"),
        headers: { Origin: body.origin },
      })
    ).status,
    403,
  );
  s.advance(20 * 60000);
  await s.request("/api/widget/activity", {
    method: "POST",
    body: { activity: "edit" },
    headers,
  });
  s.advance(20 * 60000);
  assert.equal(
    (await s.request("/api/widget/session", { headers })).status,
    200,
  );
  await s.request("/api/logout", { method: "POST", session: member });
  assert.equal(
    (await s.request("/api/widget/session", { headers })).status,
    401,
  );
});
test("AC-13 retention boundaries, statuses, reopened reports, failure and retry", async (t) => {
  let rejectDeletion = true;
  const s = await setup(t, {
      removeFile: (path) => {
        if (rejectDeletion) throw new Error("Storage unavailable");
        unlinkSync(path);
      },
    }),
    member = await s.login("member-a");
  async function make(name, status) {
    const report = (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        session: member,
        body: payload(name),
      })
    ).data.report;
    if (status !== "New")
      return (
        await s.request(`/api/projects/project-a/reports/${report.id}`, {
          method: "PATCH",
          session: member,
          body: { version: 1, status },
        })
      ).data.report;
    return report;
  }
  const closed = await make("closed", "Closed"),
    reopened = await make("reopened", "Closed"),
    resolved = await make("resolved", "Resolved");
  await s.request(`/api/projects/project-a/reports/${reopened.id}`, {
    method: "PATCH",
    session: member,
    body: { version: 2, status: "New" },
  });
  s.advance(90 * DAY - 1);
  assert.equal(s.runRetention().length, 0);
  s.advance(1);
  assert.deepEqual(s.runRetention(), [{ id: closed.id, deleted: false }]);
  assert.equal(
    s.store.db
      .prepare("SELECT cleanup_status FROM reports WHERE id=?")
      .get(closed.id).cleanup_status,
    "failed",
  );
  assert.equal(
    existsSync(join(s.directory, "images", closed.id + ".json")),
    true,
  );
  rejectDeletion = false;
  assert.deepEqual(s.runRetention(), [{ id: closed.id, deleted: true }]);
  assert.equal(
    existsSync(join(s.directory, "images", closed.id + ".json")),
    false,
  );
  assert.equal(
    s.store.db.prepare("SELECT id FROM reports WHERE id=?").get(closed.id),
    undefined,
  );
  assert.ok(
    s.store.db.prepare("SELECT id FROM reports WHERE id=?").get(reopened.id),
  );
  assert.ok(
    s.store.db.prepare("SELECT id FROM reports WHERE id=?").get(resolved.id),
  );
});
test("production fixture guard, csrf, identity outage and no access token leakage", async (t) => {
  assert.throws(
    () =>
      createApp({
        directory: "unused",
        adapter: fixtureAdapter(),
        fixture: true,
        environment: "production",
      }),
    /loopback/,
  );
  const s = await setup(t),
    member = await s.login("member-a");
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        body: payload(),
        headers: { Cookie: member.cookie },
      })
    ).status,
    403,
  );
  s.adapter.getAccess = async () => {
    throw new Error("token=secret");
  };
  const result = await s.request("/api/session", { session: member });
  assert.equal(result.status, 503);
  assert.doesNotMatch(JSON.stringify(result.data), /secret/);
});
test("AC-13 committed deletion claim blocks another connection reopening and resumes missing asset", async (t) => {
  let observer,
    attempts = 0;
  const s = await setup(t, {
    removeFile: (path) => {
      const result = observer
        .prepare(
          "UPDATE reports SET status='New',closed=NULL WHERE cleanup_status!='deleting'",
        )
        .run();
      assert.equal(result.changes, 0);
      attempts++;
      unlinkSync(path);
      throw new Error("Simulated interruption after unlink");
    },
  });
  observer = new DatabaseSync(join(s.directory, "reporter.sqlite"));
  t.after(() => observer.close());
  const member = await s.login("member-a"),
    created = await s.request("/api/projects/project-a/reports", {
      method: "POST",
      session: member,
      body: payload("claimed"),
    }),
    id = created.data.report.id;
  await s.request(`/api/projects/project-a/reports/${id}`, {
    method: "PATCH",
    session: member,
    body: { version: 1, status: "Closed" },
  });
  s.advance(90 * DAY);
  assert.equal(s.runRetention()[0].deleted, false);
  assert.equal(attempts, 1);
  assert.equal(
    observer.prepare("SELECT cleanup_status FROM reports WHERE id=?").get(id)
      .cleanup_status,
    "deleting",
  );
  assert.equal(existsSync(join(s.directory, "images", id + ".json")), false);
  const newMember = await s.login("member-a");
  assert.equal(
    (
      await s.request(`/api/projects/project-a/reports/${id}`, {
        method: "PATCH",
        session: newMember,
        body: { version: 2, status: "New" },
      })
    ).status,
    409,
  );
  assert.equal(s.runRetention()[0].deleted, true);
  assert.equal(
    observer.prepare("SELECT id FROM reports WHERE id=?").get(id),
    undefined,
  );
  observer.close();
  observer = { close() {} };
});

test("AC-08 OAuth browser binding, PKCE, single callback and safe return path", async (t) => {
  const adapter = fixtureAdapter();
  let exchanged;
  adapter.authorizationUrl = ({ state, codeChallenge, redirectUri }) =>
    `https://odin.example/app/oauth/authorize?${new URLSearchParams({ state, code_challenge: codeChallenge, redirect_uri: redirectUri })}`;
  adapter.exchangeCode = async (value) => {
    exchanged = value;
    return adapter.people.get("member-a");
  };
  const s = await setup(t, { adapter });
  const start = await s.request("/api/auth/odin/start?returnTo=//evil.example");
  assert.equal(start.status, 302);
  const location = new URL(start.response.headers.get("location")),
    state = location.searchParams.get("state");
  assert.equal(location.searchParams.get("code_challenge").length, 43);
  const callback = `/api/auth/odin/callback?state=${state}&code=synthetic-code`;
  assert.equal((await s.request(callback)).status, 400);
  const binding = start.response.headers.get("set-cookie").split(";")[0];
  const completed = await s.request(callback, { headers: { Cookie: binding } });
  assert.equal(completed.status, 302);
  assert.equal(completed.response.headers.get("location"), "/");
  assert.equal(exchanged.code, "synthetic-code");
  assert.equal(exchanged.codeVerifier.length, 43);
  assert.equal(
    (await s.request(callback, { headers: { Cookie: binding } })).status,
    400,
  );
});

test("AC-06 evidence completeness is validated and attachment byte count is computed", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  const body = payload("completeness");
  body.completeness.bytes = 0;
  const created = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: member,
    body,
  });
  assert.equal(created.status, 201);
  const detail = await s.request(
    `/api/projects/project-a/reports/${created.data.report.id}`,
    { session: member },
  );
  assert.equal(
    detail.data.report.completeness.bytes,
    Buffer.byteLength(JSON.stringify(body.logs)),
  );
  assert.equal(detail.data.report.completeness.droppedEntries, 12);
  body.clientReportId = "invalid-completeness";
  body.completeness.droppedEntries = -1;
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        session: member,
        body,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await s.request("/api/widget/exchange", {
        method: "OPTIONS",
        headers: { Origin: "https://unconfigured.example" },
      })
    ).status,
    403,
  );
  const preflight = await s.request("/api/widget/exchange", {
    method: "OPTIONS",
    headers: { Origin: "http://127.0.0.1:4322" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.response.headers.get("access-control-allow-origin"),
    "http://127.0.0.1:4322",
  );
  assert.equal(
    preflight.response.headers.get("access-control-allow-credentials"),
    null,
  );
});

test("AC-11/14 revoking a redeemed key invalidates its persisted login and widget token", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  const issued = await s.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    { method: "POST", session: member },
  );
  const key = s.mail.at(-1).key;
  const redeemed = await s.request("/api/auth/key", {
      method: "POST",
      body: { key },
    }),
    cookie = redeemed.response.headers.get("set-cookie").split(";")[0];
  const current = await s.request("/api/session", {
      headers: { Cookie: cookie },
    }),
    session = { cookie, csrf: current.data.csrfToken };
  const binding = {
    projectId: "project-a",
    siteId: "site-a",
    origin: "http://127.0.0.1:4322",
    nonce: "revocation-test",
  };
  const code = await s.request("/api/widget/authorize", {
    method: "POST",
    session,
    body: binding,
  });
  const exchange = await s.request("/api/widget/exchange", {
    method: "POST",
    body: { ...binding, code: code.data.code },
    headers: { Origin: binding.origin },
  });
  assert.equal(exchange.status, 200);
  const headers = {
    Origin: binding.origin,
    Authorization: "Bearer " + exchange.data.token,
  };
  assert.equal(
    (await s.request("/api/widget/session", { headers })).status,
    200,
  );
  assert.equal(
    (
      await s.request(
        `/api/projects/project-a/keys/${issued.data.key.id}/revoke`,
        { method: "POST", session: member },
      )
    ).status,
    200,
  );
  assert.equal((await s.request("/api/session", { session })).status, 401);
  assert.equal(
    (await s.request("/api/widget/session", { headers })).status,
    401,
  );
  assert.equal(
    (
      await s.request("/api/widget/activity", {
        method: "POST",
        headers,
        body: { activity: "edit" },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await s.request("/api/projects/project-a/reports", {
        method: "POST",
        headers,
        body: payload("revoked-key"),
      })
    ).status,
    401,
  );
  assert.equal(
    (await s.request("/api/session", { session: member })).status,
    200,
  );
});

test("AC-11 logout revokes locally during identity outage and accepts an expired session", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  s.adapter.getAccess = async () => {
    throw new Error("Odin offline");
  };
  assert.equal(
    (
      await s.request("/api/logout", {
        method: "POST",
        headers: { Cookie: member.cookie },
      })
    ).status,
    403,
  );
  const logout = await s.request("/api/logout", {
    method: "POST",
    session: member,
  });
  assert.equal(logout.status, 200);
  assert.match(
    logout.response.headers.get("set-cookie"),
    /Expires=Thu, 01 Jan 1970/,
  );
  s.adapter.getAccess = fixtureAdapter().getAccess;
  assert.equal(
    (await s.request("/api/session", { session: member })).status,
    401,
  );
  const second = await s.login("member-b");
  s.advance(30 * DAY);
  assert.equal(
    (await s.request("/api/logout", { method: "POST", session: second }))
      .status,
    200,
  );
});

test("AC-11 collaborator removal blocks existing widget and key redemption rechecks association", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a"),
    collaborator = await s.login("collaborator-a");
  const binding = {
    projectId: "project-a",
    siteId: "site-a",
    origin: "http://127.0.0.1:4322",
    nonce: "removed-project",
  };
  const code = await s.request("/api/widget/authorize", {
    method: "POST",
    session: collaborator,
    body: binding,
  });
  const exchange = await s.request("/api/widget/exchange", {
    method: "POST",
    body: { ...binding, code: code.data.code },
    headers: { Origin: binding.origin },
  });
  const issued = await s.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    { method: "POST", session: member },
  );
  assert.equal(issued.status, 201);
  const key = s.mail.at(-1).key;
  s.adapter.memberships.set("collaborator-a", []);
  assert.equal(
    (
      await s.request("/api/widget/session", {
        headers: {
          Origin: binding.origin,
          Authorization: "Bearer " + exchange.data.token,
        },
      })
    ).status,
    403,
  );
  assert.equal(
    (await s.request("/api/auth/key", { method: "POST", body: { key } }))
      .status,
    403,
  );
});

test("AC-14 revoke access cancels every login and pending key for that project collaborator", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  async function issue(id = "collaborator-a") {
    const result = await s.request(
      `/api/projects/project-a/collaborators/${id}/keys`,
      { method: "POST", session: member },
    );
    assert.equal(result.status, 201);
    return { id: result.data.key.id, raw: s.mail.at(-1).key };
  }
  async function redeem(key) {
    const result = await s.request("/api/auth/key", {
      method: "POST",
      body: { key: key.raw },
    });
    assert.equal(result.status, 200);
    const cookie = result.response.headers.get("set-cookie").split(";")[0],
      session = await s.request("/api/session", {
        headers: { Cookie: cookie },
      });
    return { cookie, csrf: session.data.csrfToken };
  }
  const pending = await issue(),
    first = await issue(),
    firstSession = await redeem(first),
    second = await issue(),
    secondSession = await redeem(second),
    other = await issue("collaborator-b"),
    otherSession = await redeem(other);
  const justOne = await issue();
  assert.equal(
    (
      await s.request(`/api/projects/project-a/keys/${justOne.id}/revoke`, {
        method: "POST",
        session: member,
      })
    ).status,
    200,
  );
  assert.equal(
    (await s.request("/api/session", { session: firstSession })).status,
    200,
  );
  assert.equal(
    (
      await s.request(`/api/projects/project-a/keys/${second.id}/revoke`, {
        method: "POST",
        session: member,
      })
    ).status,
    200,
  );
  for (const session of [firstSession, secondSession])
    assert.equal((await s.request("/api/session", { session })).status, 401);
  assert.equal(
    (
      await s.request("/api/auth/key", {
        method: "POST",
        body: { key: pending.raw },
      })
    ).status,
    401,
  );
  assert.equal(
    (await s.request("/api/session", { session: otherSession })).status,
    200,
  );
  const rows = s.store.db
    .prepare(
      "SELECT revoked FROM collaborator_keys WHERE project='project-a' AND collaborator='collaborator-a'",
    )
    .all();
  assert.ok(rows.every((row) => row.revoked === 1));
});

test("AC-14 active collaborator access remains visible behind newer unused or revoked keys", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  async function issue() {
    const result = await s.request(
      "/api/projects/project-a/collaborators/collaborator-a/keys",
      { method: "POST", session: member },
    );
    assert.equal(result.status, 201);
    return { id: result.data.key.id, raw: s.mail.at(-1).key };
  }
  async function list(session = member) {
    const result = await s.request("/api/projects/project-a/collaborators", {
      session,
    });
    assert.equal(result.status, 200);
    return result.data.collaborators.find((row) => row.id === "collaborator-a");
  }
  const older = await issue(),
    redemption = await s.request("/api/auth/key", {
      method: "POST",
      body: { key: older.raw },
    }),
    cookie = redemption.response.headers.get("set-cookie").split(";")[0],
    current = await s.request("/api/session", { headers: { Cookie: cookie } }),
    tester = { cookie, csrf: current.data.csrfToken };
  const newer = await issue();
  assert.equal((await list()).key.id, newer.id);
  assert.equal((await list()).hasActiveAccess, true);
  await s.request(`/api/projects/project-a/keys/${newer.id}/revoke`, {
    method: "POST",
    session: member,
  });
  assert.equal((await list()).key.status, "revoked");
  assert.equal((await list()).hasActiveAccess, true);
  assert.equal(
    (await s.request("/api/session", { session: tester })).status,
    200,
  );
  const route =
    "/api/projects/project-a/collaborators/collaborator-a/revoke-access";
  assert.equal(
    (await s.request(route, { method: "POST", session: tester })).status,
    403,
  );
  assert.equal(
    (await s.request(route, { method: "POST", session: member })).status,
    200,
  );
  assert.equal((await list()).hasActiveAccess, false);
  assert.equal(
    (await s.request("/api/session", { session: tester })).status,
    401,
  );
  const fresh = await issue();
  await s.request("/api/auth/key", {
    method: "POST",
    body: { key: fresh.raw },
  });
  assert.equal((await list()).hasActiveAccess, true);
  s.advance(30 * DAY);
  const renewedMember = await s.login("member-a");
  assert.equal((await list(renewedMember)).hasActiveAccess, false);
});

test("AC-14 Odin queue status and ambiguous enqueue acknowledgements do not cause duplicate delivery", async (t) => {
  const deliveries = new Map();
  let sends = 0,
    loseAck = true;
  const mailer = {
    async status(message) {
      return deliveries.get(message.keyId) || null;
    },
    async send(message) {
      sends++;
      deliveries.set(message.keyId, {
        status: "queued",
        retryVersion: message.retryVersion,
        error: null,
      });
      if (loseAck) {
        loseAck = false;
        throw new Error("Lost enqueue acknowledgement");
      }
      return deliveries.get(message.keyId);
    },
  };
  const s = await setup(t, { mailer }),
    member = await s.login("member-a");
  const issued = await s.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    { method: "POST", session: member },
  );
  assert.equal(issued.status, 201);
  assert.equal(issued.data.key.status, "queued");
  const id = issued.data.key.id;
  assert.match(issued.data.key.error, /Waiting for Odin/);
  assert.equal(sends, 1);
  assert.ok(
    s.store.db
      .prepare("SELECT payload FROM collaborator_keys WHERE id=?")
      .get(id).payload,
  );
  await s.resumeMail();
  assert.equal(sends, 1);
  deliveries.set(id, {
    status: "failed",
    retryVersion: 0,
    error: "Synthetic Odin provider failed",
  });
  let list = await s.request("/api/projects/project-a/collaborators", {
    session: member,
  });
  assert.equal(list.data.collaborators[0].key.status, "failed");
  assert.equal(sends, 1);
  const retry = await s.request(`/api/projects/project-a/keys/${id}/retry`, {
    method: "POST",
    session: member,
  });
  assert.equal(retry.data.key.status, "queued");
  assert.equal(sends, 2);
  assert.equal(deliveries.get(id).retryVersion, 1);
  await s.resumeMail();
  assert.equal(sends, 2);
  deliveries.set(id, { status: "sent", retryVersion: 1, error: null });
  list = await s.request("/api/projects/project-a/collaborators", {
    session: member,
  });
  assert.equal(list.data.collaborators[0].key.status, "sent");
  assert.equal(
    s.store.db
      .prepare("SELECT payload FROM collaborator_keys WHERE id=?")
      .get(id).payload,
    null,
  );
  assert.equal(sends, 2);
});


test("widget sign-out revokes only its origin-bound token, including during identity outages and after expiry", async t => {
  const s = await setup(t), member = await s.login('member-a');
  const origin = 'http://127.0.0.1:4322';
  async function connect() {
    const body = { projectId:'project-a', siteId:'site-a', origin, nonce:'logout-test' };
    const authorization = await s.request('/api/widget/authorize', { method:'POST', session:member, body });
    const exchange = await s.request('/api/widget/exchange', { method:'POST', body:{...body,code:authorization.data.code}, headers:{Origin:origin} });
    assert.equal(exchange.status,200);
    return {Origin:origin,Authorization:'Bearer '+exchange.data.token};
  }
  const first = await connect(), second = await connect();
  assert.equal((await s.request('/api/widget/logout',{method:'POST',session:member})).status,401);
  assert.equal((await s.request('/api/widget/logout',{method:'POST',headers:{...first,Origin:'http://127.0.0.1:4324'}})).status,403);
  assert.equal((await s.request('/api/widget/session',{headers:first})).status,200);
  const getAccess = s.adapter.getAccess;
  s.adapter.getAccess = async () => { throw new Error('Synthetic Odin outage'); };
  assert.equal((await s.request('/api/widget/logout',{method:'POST',headers:first})).status,200);
  assert.equal((await s.request('/api/widget/logout',{method:'POST',headers:first})).status,200);
  s.adapter.getAccess = getAccess;
  assert.equal((await s.request('/api/widget/session',{headers:first})).status,401);
  assert.equal((await s.request('/api/projects/project-a/reports',{method:'POST',headers:first,body:payload('signed-out')})).status,401);
  assert.equal((await s.request('/api/widget/session',{headers:second})).status,200);
  assert.equal((await s.request('/api/session',{session:member})).status,200);
  s.advance(60*60000);
  assert.equal((await s.request('/api/widget/logout',{method:'POST',headers:second})).status,200);
});

test("a site alias shares the project's session while each widget token stays bound to its own origin", async t => {
  const s = await setup(t), collaborator = await s.login('collaborator-a');
  const alias = 'http://localhost:4322';
  const preflight = await s.request('/api/widget/exchange', { method:'OPTIONS', headers:{ Origin:alias } });
  assert.equal(preflight.response.headers.get('access-control-allow-origin'), alias);
  const body = { projectId:'project-a', siteId:'site-a', origin:alias, nonce:'alias-test' };
  const authorization = await s.request('/api/widget/authorize', { method:'POST', session:collaborator, body });
  assert.equal(authorization.status, 200);
  const exchange = await s.request('/api/widget/exchange', { method:'POST', body:{...body,code:authorization.data.code}, headers:{Origin:alias} });
  assert.equal(exchange.status, 200);
  const headers = { Origin:alias, Authorization:'Bearer '+exchange.data.token };
  assert.equal((await s.request('/api/widget/session', { headers:{...headers,Origin:'http://127.0.0.1:4322'} })).status, 401);
  const canonicalPage = await s.request('/api/projects/project-a/reports', { method:'POST', headers, body:payload('alias-canonical') });
  assert.equal(canonicalPage.status, 400);
  const report = payload('alias');
  report.environment = { ...report.environment, pageUrl: alias + '/cart' };
  const created = await s.request('/api/projects/project-a/reports', { method:'POST', headers, body:report });
  assert.equal(created.status, 201);
  assert.equal((await s.request('/api/projects/project-a/reports/' + created.data.report.id, { session:collaborator })).data.report.pageUrl, alias + '/cart');
  const otherSite = { ...body, siteId:'site-framework' };
  assert.equal((await s.request('/api/widget/authorize', { method:'POST', session:collaborator, body:otherSite })).status, 403);
});

test("rich reports generate durable metadata once, remain editable and searchable, and retry without blocking", async (t) => {
  let fail = true, calls = 0;
  const metadataConfig = {endpoint:"https://example.test/responses",apiKey:"test",model:"gpt-5.6-luna",reasoningEffort:"low"};
  const generated = {title:"Unique generated title",summary:"A save error",category:"bug",tags:["distinct-tag"]};
  const s = await setup(t, {metadataConfig,metadataFetch: async () => {
    calls++;
    if (fail) throw new Error("private provider detail");
    return Response.json({status:"completed",output:[{type:"message",content:[{type:"output_text",text:JSON.stringify(generated)}]}]});
  }});
  const member = await s.login("member-a");
  const body = {...payload("rich"),description:"wrong text",descriptionHtml:"<p><strong>Save</strong> failed</p>"};
  const created = await s.request("/api/projects/project-a/reports",{method:"POST",session:member,body});
  assert.equal(created.status,201);
  assert.equal(created.data.report.description,"Save failed");
  assert.equal(created.data.report.metadataStatus,"pending");
  const id = created.data.report.id;
  await s.resumeMetadata();
  assert.equal(calls,1);
  assert.equal(s.store.db.prepare("SELECT status FROM metadata_jobs WHERE report_id=?").get(id).status,"pending");
  await s.request("/api/projects/project-a/reports",{method:"POST",session:member,body});
  await s.resumeMetadata();
  assert.equal(calls,1);
  const updated = await s.request(`/api/projects/project-a/reports/${id}`,{method:"PATCH",session:member,body:{version:1,status:"Triaged"}});
  assert.equal(updated.status,200);
  fail=false; s.advance(30001);
  await s.resumeMetadata();
  const detail = (await s.request(`/api/projects/project-a/reports/${id}`,{session:member})).data.report;
  assert.equal(detail.status,"Triaged");
  assert.equal(detail.version,2);
  assert.equal(detail.descriptionHtml,body.descriptionHtml);
  assert.deepEqual(detail.metadata,generated);
  assert.equal(detail.metadataStatus,"ready");
  assert.equal((await s.request("/api/projects/project-a/reports?search=distinct-tag",{session:member})).data.total,1);
  await s.resumeMetadata(); assert.equal(calls,2);
  assert.equal((await s.request("/api/projects/project-a/reports",{method:"POST",session:member,body:{...body,clientReportId:"empty-rich",descriptionHtml:"<script>x()</script>"}})).status,400);
});

test("metadata jobs recover after restart, stop retrying after three attempts, and disappear with retention", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a");
  const report = (await s.request("/api/projects/project-a/reports",{method:"POST",session:member,body:payload("recover-meta")})).data.report;
  const {createMetadataQueue} = await import("../src/metadata.js");
  const config = {endpoint:"https://example.test/responses",apiKey:"test"};
  const queue = createMetadataQueue({store:s.store,config,clock:s.now,fetchImpl:async()=>{throw new Error("private");}});
  await queue.run(); // Seeds an existing report.
  s.store.db.prepare("UPDATE metadata_jobs SET status='processing' WHERE report_id=?").run(report.id);
  await queue.stop();
  await s.close();
  const {openStore} = await import("../src/store.js");
  const restartedStore = openStore(s.directory);
  const recovered = createMetadataQueue({store:restartedStore,config,clock:s.now,fetchImpl:async()=>{throw new Error("private");}});
  assert.equal(recovered.read(report.id).metadataStatus,"pending");
  s.advance(30001); await recovered.run();
  s.advance(60001); await recovered.run();
  assert.equal(recovered.read(report.id).metadataStatus,"failed");
  assert.equal(restartedStore.db.prepare("SELECT attempts FROM metadata_jobs WHERE report_id=?").get(report.id).attempts,3);
  restartedStore.db.prepare("DELETE FROM reports WHERE id=?").run(report.id);
  assert.equal(restartedStore.db.prepare("SELECT count(*) AS n FROM metadata_jobs").get().n,0);
  await queue.stop(); await recovered.stop();
  restartedStore.close();
});

test("metadata shutdown aborts in-flight work and retention cannot resurrect a report", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a");
  const report = (await s.request("/api/projects/project-a/reports",{method:"POST",session:member,body:payload("meta-stop")})).data.report;
  const {createMetadataQueue} = await import("../src/metadata.js");
  let started;
  const began = new Promise(resolve => {started=resolve;});
  const queue = createMetadataQueue({store:s.store,config:{endpoint:"https://example.test/responses",apiKey:"test"},fetchImpl:(_url,init)=>new Promise((_resolve,reject)=>{
    init.signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true}); started();
  })});
  const running = queue.run();
  await began;
  s.store.db.prepare("DELETE FROM reports WHERE id=?").run(report.id);
  await queue.stop(); await running;
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM metadata_jobs").get().n,0);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM reports").get().n,0);
});

test('resolution notifications are atomic, private comments stay private, and delivery is retryable without duplicate updates', async t => {
  const deliveries = new Map(), sent = [];
  let loseReply = false;
  const s = await setup(t, { mailer: {
    async status(value) { return deliveries.get(value.notificationId) || null; },
    async send(value) { sent.push(value); deliveries.set(value.notificationId, { status: 'queued', retryVersion: value.retryVersion }); if (loseReply) { loseReply = false; throw Error('Lost acknowledgement'); } return deliveries.get(value.notificationId); }
  } });
  const member = await s.login('member-a'), tester = await s.login('collaborator-a'), other = await s.login('collaborator-b');
  const created = await s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: payload('notification') });
  const path = '/api/projects/project-a/reports/' + created.data.report.id;
  // Submission queued its receipt; Odin accepts it, then the test follows the resolution email alone.
  await s.resumeMail(); assert.equal(sent.length, 1); assert.equal(sent[0].updateType, 'manual'); assert.equal(sent[0].status, 'New');
  const receipt = sent.pop(); deliveries.set(receipt.notificationId, { status: 'sent', retryVersion: 0 }); loseReply = true;
  const later = report => report.updates.filter(item => item.updateType !== 'submitted');
  await s.request(path + '/comments', { method: 'POST', session: member, body: { body: 'INTERNAL ONLY' } });
  assert.equal((await s.request(path, { method: 'PATCH', session: tester, body: { version: 1, status: 'Closed' } })).status, 403);
  assert.equal((await s.request(path, { method: 'PATCH', session: member, body: { version: 1, status: 'Resolved', customerComment: 7 } })).status, 400);
  const updated = await s.request(path, { method: 'PATCH', session: member, body: { version: 1, status: 'Resolved', customerComment: ' Fixed the import.\nPlease try again. ' } });
  assert.equal(updated.status, 200); assert.equal(later(updated.data.report).length, 1);
  const update = later(updated.data.report)[0]; assert.equal(update.delivery, 'queued');
  assert.equal((await s.request(path, { method: 'PATCH', session: member, body: { version: 1, status: 'Resolved', customerComment: 'duplicate' } })).status, 409);
  await s.resumeMail(); assert.equal(sent.length, 1);
  s.advance(60000); await s.resumeMail(); assert.equal(sent.length, 1);
  assert.equal(sent[0].reporterId, 'collaborator-a'); assert.equal(sent[0].reporterKind, 'collaborator');
  assert.equal(sent[0].comment, 'Fixed the import.\nPlease try again.'); assert.ok(!JSON.stringify(sent).includes('INTERNAL ONLY'));
  deliveries.set(update.id, { status: 'failed', retryVersion: 0 }); s.advance(60000); await s.resumeMail();
  assert.equal(later((await s.request(path, { session: member })).data.report)[0].delivery, 'failed');
  assert.equal((await s.request(path + '/updates/' + update.id + '/retry', { method: 'POST', session: tester, body: {} })).status, 403);
  assert.equal((await s.request(path + '/updates/' + update.id + '/retry', { method: 'POST', session: member, body: {} })).status, 200);
  await s.resumeMail(); assert.equal(sent.length, 2); assert.equal(sent[1].notificationId, update.id); assert.equal(sent[1].retryVersion, 1);
  deliveries.set(update.id, { status: 'sent', retryVersion: 1 }); s.advance(60000); await s.resumeMail(); await s.resumeMail(); assert.equal(sent.length, 2);
  const publicReport = (await s.request(path, { session: tester })).data.report;
  assert.equal(publicReport.updates[0].updateType, 'submitted'); assert.equal(publicReport.updates[0].comment, receipt.comment);
  assert.equal(later(publicReport)[0].comment, sent[0].comment); assert.equal(later(publicReport)[0].delivery, undefined); assert.equal(publicReport.comments, undefined);
  assert.equal((await s.request(path, { session: other })).status, 404);
  await s.request(path, { method: 'PATCH', session: member, body: { version: 2, status: 'Resolved', priority: 'High' } });
  assert.equal(later((await s.request(path, { session: member })).data.report).length, 1);
  await s.request(path, { method: 'PATCH', session: member, body: { version: 3, status: 'Closed' } });
  assert.equal(later((await s.request(path, { session: tester })).data.report).length, 2);
  await s.request(path, { method: 'PATCH', session: member, body: { version: 4, status: 'New' } });
  assert.equal(later((await s.request(path, { session: member })).data.report).length, 2);
  await s.close();
  const resumed = createApp({ directory: s.directory, fixture: true, adapter: s.adapter, clock: () => s.now(), mailer: { async send(value) { sent.push(value); } } });
  try { await resumed.resumeMail(); assert.equal(sent.length, 3); assert.equal(sent[2].status, 'Closed'); assert.equal(sent[2].comment, ''); await resumed.resumeMail(); assert.equal(sent.length, 3); }
  finally { resumed.close(); }
});

test('manual reporter updates snapshot status and priority without mutating the report and deduplicate send requests', async t => {
  const s = await setup(t), member = await s.login('member-a'), tester = await s.login('collaborator-a');
  const created = await s.request('/api/projects/project-a/reports', { method:'POST', session:tester, body:payload('manual-update') });
  const path = '/api/projects/project-a/reports/' + created.data.report.id;
  await s.resumeMail(); assert.equal(s.mail.length,1); s.mail.length = 0;
  const later = report => report.updates.filter(item => item.updateType !== 'submitted');
  const body = { requestId:crypto.randomUUID(), version:1, comment:'We are investigating. Next update tomorrow.', status:'Closed', priority:'Urgent' };
  assert.equal((await s.request(path+'/updates', {method:'POST',session:tester,body})).status,403);
  assert.equal((await s.request(path+'/updates', {method:'POST',session:member,body:{...body,comment:'   '}})).status,400);
  assert.equal((await s.request(path+'/updates', {method:'POST',session:member,body:{...body,version:0}})).data.error.code,'VERSION_CONFLICT');
  const results = await Promise.all([1,2].map(()=>s.request(path+'/updates',{method:'POST',session:member,body})));
  assert.ok(results.every(r=>r.status===200)); assert.equal(later(results[0].data).length,1);
  const unchanged = (await s.request(path,{session:member})).data.report;
  assert.equal(unchanged.version,1);assert.equal(unchanged.status,'New');assert.equal(unchanged.priority,'Normal');
  assert.equal(later(unchanged)[0].updateType,'manual');assert.equal(later(unchanged)[0].priority,'Normal');
  assert.equal((await s.request(path+'/updates',{method:'POST',session:member,body:{...body,comment:'Different'}})).data.error.code,'UPDATE_CONFLICT');
  await s.request(path,{method:'PATCH',session:member,body:{version:1,status:'In progress',priority:'High'}});
  await s.resumeMail(); assert.equal(s.mail.length,1);assert.equal(s.mail[0].status,'New');assert.equal(s.mail[0].priority,'Normal');assert.equal(s.mail[0].updateType,'manual');
  const next={...body,requestId:crypto.randomUUID()};
  assert.equal((await s.request(path+'/updates',{method:'POST',session:member,body:next})).status,409);
  assert.equal((await s.request(path+'/updates',{method:'POST',session:member,body:{...next,version:2}})).status,200);
  await s.resumeMail();assert.equal(s.mail.length,2);assert.equal(s.mail[1].status,'In progress');assert.equal(s.mail[1].priority,'High');
  const publicReport = (await s.request(path,{session:tester})).data.report;
  assert.equal(later(publicReport).length,2);assert.equal(later(publicReport)[1].comment,body.comment);assert.equal(later(publicReport)[1].delivery,undefined);
});

test('update emails on a reopened report say In progress, including one queued before the change', async t => {
  const s = await setup(t), member = await s.login('member-a'), tester = await s.login('collaborator-a');
  const created = await s.request('/api/projects/project-a/reports', { method:'POST', session:tester, body:payload('reopened-update') });
  const path = '/api/projects/project-a/reports/' + created.data.report.id;
  await s.request(path, { method:'PATCH', session:member, body:{ version:1, status:'Closed' } });
  const reopened = await s.request(path + '/reopen', { method:'POST', session:tester, body:{ requestId:crypto.randomUUID(), version:2, reason:'Still broken' } });
  assert.equal(reopened.data.report.status, 'Reopened');
  await s.resumeMail(); s.mail.length = 0;
  const sent = await s.request(path + '/updates', { method:'POST', session:member, body:{ requestId:crypto.randomUUID(), version:reopened.data.report.version, comment:'Looking again.' } });
  assert.equal(sent.status, 200);
  await s.resumeMail();
  assert.equal(s.mail.length, 1); assert.equal(s.mail[0].status, 'In progress');
  // An update queued with the report's own status is mapped as it is sent.
  const row = s.store.db.prepare("SELECT id,payload FROM report_updates WHERE report_id=? ORDER BY created DESC LIMIT 1").get(created.data.report.id);
  s.store.db.prepare("UPDATE report_updates SET payload=?,delivery='queued',next_attempt=0 WHERE id=?").run(s.store.seal({ ...s.store.unseal(row.payload), status:'Reopened' }), row.id);
  s.mail.length = 0;
  await s.resumeMail();
  assert.equal(s.mail.length, 1); assert.equal(s.mail[0].status, 'In progress');
  assert.equal((await s.request(path, { session:member })).data.report.status, 'Reopened', 'the report itself stays Reopened');
});

test('FaultLine merge synchronization closes once with Luna text, current priority, and durable reporter email', async t => {
  let merged = false, wrong = false, wrongIncident = false, lunaFails = false, calls = 0;
  const config = { endpoint: 'https://model.example/responses', apiKey: 'synthetic', model: 'gpt-5.6-luna', reasoningEffort: 'low' };
  const s = await setup(t, {
    metadataConfig: config,
    metadataFetch: async (_url, init) => {
      calls++;
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gpt-5.6-luna'); assert.deepEqual(body.reasoning, { effort: 'low' });
      assert.equal(body.text.format.name, 'bug_fix_message'); assert.equal(body.store, false);
      assert.doesNotMatch(body.input[0].content[0].text, /Private team note|password=useful-debug-value|unexpected-secret-field/);
      if (lunaFails) return new Response('outage', { status: 503 });
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ message: 'The import now preserves the workbook selection when validation fails.' }) }] }] });
    },
    faultlineFetch: async (url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer ' + 'a'.repeat(43));
      if (init.method === 'POST') return Response.json({ incidentId: 'inc_merge' });
      if (String(url).endsWith('/resolution')) return Response.json({ reportId: wrong ? 'wrong-report' : String(url).split('/').at(-2), incidentId: wrongIncident ? 'inc_other' : 'inc_merge', merged, ...(merged ? { mergeId: 'https://github.com/acme/website/pull/7', pullRequest: { url: 'https://github.com/acme/website/pull/7', title: 'Preserve workbook selection', secret: 'unexpected-secret-field' }, extra: 'unexpected-secret-field', fixSummary: 'Retains the uploaded workbook when validation fails.' } : {}) });
      return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/website' });
    },
  });
  const member = await s.login('member-a'), tester = await s.login('collaborator-a'), path = '/api/projects/project-a';
  await s.request(path + '/faultline', { method: 'PUT', session: member, body: { origin: 'https://faultline.example.test', organizationId: 'org_test', sourceId: 'odin_test', token: 'a'.repeat(43) } });
  const created = await s.request(path + '/reports', { method: 'POST', session: tester, body: payload('merge-life') });
  const report = path + '/reports/' + created.data.report.id;
  await s.resumeMail(); assert.equal(s.mail.length, 1); s.mail.length = 0;
  await s.request(report + '/comments', { method: 'POST', session: member, body: { body: 'Private team note' } });
  await s.request(report + '/faultline', { method: 'POST', session: member, body: {} });
  await s.resumeFaultline();
  assert.equal(calls, 0);
  assert.equal((await s.request(report, { session: member })).data.report.status, 'In progress');
  merged = true; wrong = true; s.advance(60000); await s.resumeFaultline();
  assert.equal(calls, 0, 'mismatched receipt never reaches Luna');
  assert.equal((await s.request(report, { session: member })).data.report.faultline.syncStatus, 'retrying');
  wrong = false; wrongIncident = true; s.advance(3600000); await s.resumeFaultline(); assert.equal(calls, 0);
  wrongIncident = false; lunaFails = true; s.advance(3600000); await s.resumeFaultline();
  assert.equal((await s.request(report, { session: member })).data.report.status, 'In progress', 'model failure must not close without a fix message');
  assert.equal(s.mail.length, 0);
  lunaFails = false; s.advance(3600000);
  await s.request(report, { method: 'PATCH', session: member, body: { version: 2, priority: 'High' } });
  await Promise.all([s.resumeFaultline(), s.resumeFaultline()]);
  const closed = (await s.request(report, { session: tester })).data.report;
  assert.equal(closed.status, 'Closed'); assert.equal(closed.priority, 'High'); assert.equal(closed.assigneeId, 'member-a');
  const fix = closed.updates.filter(item => item.updateType !== 'submitted');
  assert.equal(fix.length, 1); assert.equal(fix[0].authorName, 'FaultLine');
  assert.match(fix[0].comment, /preserves the workbook selection/); assert.match(fix[0].comment, /https:\/\/github.com\/acme\/website\/pull\/7/);
  assert.equal(closed.closedAt, new Date(s.now()).toISOString());
  await s.resumeMail(); assert.equal(s.mail.length, 1); assert.equal(s.mail[0].reporterId, 'collaborator-a'); assert.equal(s.mail[0].status, 'Closed'); assert.equal(s.mail[0].priority, 'High');
  await s.resumeFaultline(); await s.resumeMail(); assert.equal(s.mail.length, 1);
  await s.request(report, { method: 'PATCH', session: member, body: { version: closed.version, status: 'New' } });
  s.advance(3600000); await s.resumeFaultline();
  assert.equal((await s.request(report, { session: member })).data.report.status, 'New', 'the same merged PR must not close a manually reopened bug');
});

test("internal project email log preserves encrypted content, isolation, search, pagination, and every column sort", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a"),
    tester = await s.login("collaborator-a"),
    outsider = await s.login("outsider"),
    base = "/api/projects/project-a/emails";

  const firstKey = await s.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    { method: "POST", session: member },
  );
  assert.equal(firstKey.status, 201);
  const rawKey = s.mail.at(-1).key;
  s.advance(1000);
  const secondKey = await s.request(
    "/api/projects/project-a/collaborators/collaborator-b/keys",
    { method: "POST", session: member },
  );
  assert.equal(secondKey.status, 201);
  s.advance(1000);

  const created = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: tester,
    body: payload("email-log"),
  });
  // The sort and filter expectations below cover three known rows. Receipts have their own test.
  s.store.db.prepare("DELETE FROM email_log WHERE report_id=?").run(created.data.report.id);
  s.store.db.prepare("DELETE FROM report_updates WHERE report_id=?").run(created.data.report.id);
  const updateId = crypto.randomUUID();
  const update = await s.request(
    `/api/projects/project-a/reports/${created.data.report.id}/updates`,
    {
      method: "POST",
      session: member,
      body: {
        requestId: updateId,
        version: 1,
        comment: "We are investigating the workbook import.",
      },
    },
  );
  assert.equal(update.status, 200);

  assert.equal((await s.request(base, { session: tester })).status, 403);
  assert.equal((await s.request(base, { session: outsider })).status, 403);
  assert.equal(
    (await s.request("/api/projects/project-b/emails", { session: member }))
      .data.total,
    0,
  );

  const listed = await s.request(
    base + "?sort=createdAt&direction=ascending",
    { session: member },
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.data.total, 3);
  assert.deepEqual(
    listed.data.emails.map((row) => row.id),
    [firstKey.data.key.id, secondKey.data.key.id, updateId],
  );
  assert.ok(listed.data.emails.every((row) => row.body === undefined));
  const firstKeyRow = listed.data.emails[0],
    secondKeyRow = listed.data.emails[1],
    updateRow = listed.data.emails[2];

  const expectedAscending = {
    createdAt: [firstKey.data.key.id, secondKey.data.key.id, updateId],
    sentAt: [firstKey.data.key.id, secondKey.data.key.id, updateId],
    recipient: [updateId, firstKey.data.key.id, secondKey.data.key.id],
    subject: [updateId, secondKey.data.key.id, firstKey.data.key.id],
    type: [secondKey.data.key.id, firstKey.data.key.id, updateId],
    delivery: [updateId, secondKey.data.key.id, firstKey.data.key.id],
  };
  for (const [sort, ids] of Object.entries(expectedAscending)) {
    const result = await s.request(
      base + `?sort=${sort}&direction=ascending`,
      { session: member },
    );
    assert.equal(result.status, 200, sort);
    assert.deepEqual(result.data.emails.map((row) => row.id), ids, sort);
  }

  const searchedRecipient = await s.request(base + "?search=jordan", {
    session: member,
  });
  assert.deepEqual(searchedRecipient.data.emails.map((row) => row.id), [
    secondKey.data.key.id,
  ]);
  const searchedBody = await s.request(base + "?search=workbook%20import", {
    session: member,
  });
  assert.deepEqual(searchedBody.data.emails.map((row) => row.id), [updateId]);
  const categoryUnion = await s.request(
    base +
      "?type=collaborator-key&type=report-update&delivery=sent&delivery=unknown",
    { session: member },
  );
  assert.deepEqual(
    new Set(categoryUnion.data.emails.map((row) => row.id)),
    new Set([firstKey.data.key.id, secondKey.data.key.id]),
  );
  const combined = await s.request(
    base +
      `?type=collaborator-key&delivery=sent&search=jordan&from=${encodeURIComponent(secondKeyRow.createdAt)}&to=${encodeURIComponent(updateRow.createdAt)}`,
    { session: member },
  );
  assert.deepEqual(combined.data.emails.map((row) => row.id), [
    secondKey.data.key.id,
  ]);
  const inclusiveDate = await s.request(
    base +
      `?type=report-update&delivery=queued&search=workbook&from=${encodeURIComponent(updateRow.createdAt)}&to=${encodeURIComponent(updateRow.createdAt)}`,
    { session: member },
  );
  assert.deepEqual(inclusiveDate.data.emails.map((row) => row.id), [updateId]);
  assert.ok(Date.parse(firstKeyRow.createdAt) < Date.parse(secondKeyRow.createdAt));
  const page = await s.request(
    base + "?sort=createdAt&direction=ascending&limit=1&offset=1",
    { session: member },
  );
  assert.equal(page.data.total, 3);
  assert.deepEqual(page.data.emails.map((row) => row.id), [
    secondKey.data.key.id,
  ]);

  for (const query of [
    "?sort=body",
    "?direction=sideways",
    "?limit=-1",
    "?limit=0",
    "?offset=one",
    "?type=access-key",
    "?delivery=redeemed",
    "?from=2026-09-17",
    "?from=2026-02-31T12%3A00%3A00Z",
    "?to=2026-09-17T12%3A00%3A00%2B14%3A30",
    "?to=not-a-date",
    `?from=${encodeURIComponent(updateRow.createdAt)}&to=${encodeURIComponent(firstKeyRow.createdAt)}`,
  ])
    assert.equal((await s.request(base + query, { session: member })).status, 400);

  assert.equal(
    s.store.db
      .prepare("SELECT payload FROM collaborator_keys WHERE id=?")
      .get(firstKey.data.key.id).payload,
    null,
  );
  const keyDetail = await s.request(
    `${base}/${encodeURIComponent(firstKey.data.key.id)}`,
    { session: member },
  );
  assert.equal(keyDetail.status, 200);
  assert.equal(keyDetail.data.email.subject, "Your bug reporting key");
  assert.match(keyDetail.data.email.body, /^Hello Casey Lee/);
  assert.match(
    keyDetail.data.email.body,
    /invited to report website issues through Bug Reporter/,
  );
  assert.match(keyDetail.data.email.body, /Your one-time reporting key is:/);
  assert.doesNotMatch(keyDetail.data.email.body, new RegExp(rawKey));
  assert.match(keyDetail.data.email.body, /\[one-time key hidden\]/);
  assert.match(keyDetail.data.email.body, /Start on the website you are testing:/);
  assert.match(keyDetail.data.email.body, /http:\/\/127\.0\.0\.1:4322/);
  assert.match(keyDetail.data.email.body, /http:\/\/localhost:4323/);
  assert.match(keyDetail.data.email.body, /choose Connect and enable/);
  assert.match(keyDetail.data.email.body, /choose Report a bug/);
  assert.match(
    keyDetail.data.email.body,
    /Review your submitted reports at Bug Reporter:\nhttp:\/\/127\.0\.0\.1:4320/,
  );
  assert.match(
    keyDetail.data.email.body,
    new RegExp(`This unused key expires ${firstKey.data.key.expiresAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  assert.match(keyDetail.data.email.body, /30 days of inactivity/);
  assert.equal(keyDetail.data.email.recipient.email, "casey@example.test");
  const sealedAudit = s.store.db
    .prepare("SELECT content FROM email_log WHERE id=?")
    .get(firstKey.data.key.id).content;
  const auditContent = s.store.unseal(sealedAudit);
  assert.equal(JSON.stringify(auditContent).includes(rawKey), false);
  assert.match(auditContent.body, /\[one-time key hidden\]/);
  assert.equal(
    readFileSync(join(s.directory, "reporter.sqlite")).includes(
      Buffer.from(rawKey),
    ),
    false,
  );
  assert.equal(
    (
      await s.request(`${base}/${encodeURIComponent(firstKey.data.key.id)}`, {
        session: tester,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await s.request(
        `/api/projects/project-b/emails/${encodeURIComponent(firstKey.data.key.id)}`,
        { session: member },
      )
    ).status,
    404,
  );

  const updateDetail = await s.request(`${base}/${updateId}`, {
    session: member,
  });
  assert.equal(updateDetail.data.email.delivery, "queued");
  assert.match(updateDetail.data.email.subject, /^Update on your bug report:/);
  assert.match(updateDetail.data.email.body, /Status: New/);
  assert.match(updateDetail.data.email.body, /Priority: Normal/);
  assert.match(updateDetail.data.email.body, /investigating the workbook import/);
  await s.resumeMail();
  const sentUpdate = await s.request(`${base}/${updateId}`, { session: member });
  assert.equal(sentUpdate.data.email.delivery, "sent");
  assert.ok(sentUpdate.data.email.sentAt);
});

test("email log backfill labels unavailable historical content without inventing it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-email-backfill-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = await setup(t, { directory }),
    member = await first.login("member-a"),
    tester = await first.login("collaborator-a");
  const key = await first.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    { method: "POST", session: member },
  );
  const report = await first.request("/api/projects/project-a/reports", {
    method: "POST",
    session: tester,
    body: payload("email-backfill"),
  });
  const updateId = crypto.randomUUID();
  await first.request(
    `/api/projects/project-a/reports/${report.data.report.id}/updates`,
    {
      method: "POST",
      session: member,
      body: {
        requestId: updateId,
        version: 1,
        comment: "Historical message",
      },
    },
  );
  first.store.db.exec("DELETE FROM email_log");
  await first.close();

  const restarted = await setup(t, { directory }),
    restartedMember = await restarted.login("member-a"),
    base = "/api/projects/project-a/emails";
  try {
    const result = await restarted.request(base, { session: restartedMember });
    // The key, the submission receipt, and the manual update.
    assert.equal(result.data.total, 3);

    const keyDetail = (
      await restarted.request(`${base}/${key.data.key.id}`, {
        session: restartedMember,
      })
    ).data.email;
    assert.equal(keyDetail.contentAvailable, false);
    assert.equal(keyDetail.contentSource, "unavailable");
    assert.equal(keyDetail.subject, null);
    assert.equal(keyDetail.body, null);

    const updateDetail = (
      await restarted.request(`${base}/${updateId}`, {
        session: restartedMember,
      })
    ).data.email;
    assert.equal(updateDetail.contentAvailable, false);
    assert.equal(updateDetail.contentSource, "derived");
    assert.match(updateDetail.subject, /^Update on your bug report:/);
    assert.equal(updateDetail.body, null);

    // A rebuilt receipt keeps the subject Odin sent, not the inbox's `submitted` label.
    const receiptId = restarted.store.db
      .prepare("SELECT id FROM report_updates WHERE json_extract(data,'$.updateType')='submitted'")
      .get().id;
    const receiptDetail = (
      await restarted.request(`${base}/${receiptId}`, { session: restartedMember })
    ).data.email;
    assert.equal(receiptDetail.contentSource, "derived");
    assert.match(receiptDetail.subject, /^Update on your bug report:/);
  } finally {
    await restarted.close();
  }
});

test("AC-13 report retention cascades report email history but keeps collaborator-key email history", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a");
  const key = await s.request(
    "/api/projects/project-a/collaborators/collaborator-a/keys",
    { method: "POST", session: member },
  );
  const created = await s.request("/api/projects/project-a/reports", {
    method: "POST",
    session: member,
    body: payload("email-retention"),
  });
  const reportId = created.data.report.id;
  const closed = await s.request(
    `/api/projects/project-a/reports/${reportId}`,
    {
      method: "PATCH",
      session: member,
      body: {
        version: 1,
        status: "Closed",
        customerComment: "The retained customer message must follow the report cleanup policy.",
      },
    },
  );
  assert.equal(closed.status, 200);
  const updateId = closed.data.report.updates.find((item) => item.updateType === "status").id;

  const foreignKey = s.store.db
    .prepare("PRAGMA foreign_key_list(email_log)")
    .all()
    .find((row) => row.from === "report_id");
  assert.equal(foreignKey.table, "reports");
  assert.equal(foreignKey.to, "id");
  assert.equal(foreignKey.on_delete, "CASCADE");
  assert.equal(
    s.store.db.prepare("SELECT count(*) AS n FROM email_log WHERE report_id=?").get(reportId).n,
    2,
  );
  assert.equal(
    s.store.db.prepare("SELECT count(*) AS n FROM email_log WHERE id=? AND report_id IS NULL").get(key.data.key.id).n,
    1,
  );

  s.advance(90 * DAY);
  assert.deepEqual(s.runRetention(), [{ id: reportId, deleted: true }]);
  assert.equal(
    s.store.db.prepare("SELECT count(*) AS n FROM reports WHERE id=?").get(reportId).n,
    0,
  );
  assert.equal(
    s.store.db.prepare("SELECT count(*) AS n FROM report_updates WHERE id=?").get(updateId).n,
    0,
  );
  assert.equal(
    s.store.db.prepare("SELECT count(*) AS n FROM email_log WHERE report_id=?").get(reportId).n,
    0,
  );
  assert.equal(
    s.store.db.prepare("SELECT count(*) AS n FROM email_log WHERE id=?").get(key.data.key.id).n,
    1,
  );
});

test('FaultLine handoff rejects an in-flight source change and bounded response violations', async t => {
  let release, entered, oversized = false;
  const pending = new Promise(resolve => { entered = resolve; });
  const s = await setup(t, { faultlineFetch: async (_url, init) => {
    if (init.method === 'POST') { entered(); return new Promise(resolve => { release = () => resolve(Response.json({ incidentId: 'inc_oldsource' })); }); }
    if (oversized) return new Response('x'.repeat(131073));
    return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/website' });
  } });
  const member = await s.login('member-a'), project = '/api/projects/project-a';
  const config = { origin: 'https://faultline.example.test', organizationId: 'org_test', sourceId: 'odin_test', token: 'a'.repeat(43) };
  await s.request(project+'/faultline', { method:'PUT', session:member, body:config });
  const created = await s.request(project+'/reports', { method:'POST', session:member, body:payload('source-race') });
  const path = project+'/reports/'+created.data.report.id;
  const sending = s.request(path+'/faultline', { method:'POST',session:member,body:{} }); await pending;
  await s.request(project+'/faultline', { method:'PUT', session:member, body:{...config,sourceId:'odin_replacement'} });
  release(); assert.equal((await sending).status,409);
  const report = (await s.request(path,{session:member})).data.report;
  assert.equal(report.status,'New'); assert.equal(report.assigneeId,null); assert.equal(report.faultline,null);
  oversized = true;
  assert.equal((await s.request(project+'/faultline', {method:'PUT',session:member,body:config})).status,502);
});

const pngBytes = Buffer.from(png.slice(22), "base64");
const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const file = (name, bytes) => ({ name, data: bytes.toString("base64") });

test("attachments are validated by signature, stored privately, readable only with report access, and removed by retention", async (t) => {
  const s = await setup(t), member = await s.login("member-a"), tester = await s.login("collaborator-a"), other = await s.login("collaborator-b");
  const project = "/api/projects/project-a";
  const submit = (id, attachments, session = tester) => s.request(project + "/reports", { method: "POST", session, body: { ...payload(id), attachments } });
  for (const [name, bytes] of [["page.svg", Buffer.from("<svg/>")], ["disguised.pdf", pngBytes], ["image.png", pdfBytes], [String.raw`C:\fakepath\..`, pdfBytes]])
    assert.equal((await submit("bad-" + name, [file(name, bytes)])).status, 400, name);
  // Two halves of 25 MiB reach the limit, which the total must stay under.
  const big = Buffer.alloc(12.5 * 1024 * 1024, 1); big.write("%PDF-");
  const tooBig = await submit("too-big", [file("a.pdf", big), file("b.pdf", big)]);
  assert.equal(tooBig.data.error.code, "INVALID_ATTACHMENT");
  assert.equal(tooBig.data.error.message, "Attachments must be smaller than 25 MB combined.");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM reports").get().n, 0);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM attachments").get().n, 0);
  const created = await submit("with-files", [file(String.raw`C:\fakepath\notes.pdf`, pdfBytes), file("screen.png", pngBytes)]);
  assert.equal(created.status, 201);
  assert.equal((await submit("with-files", [file("notes.pdf", pdfBytes)])).data.replayed, true);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM attachments").get().n, 2);
  const path = `${project}/reports/${created.data.report.id}`;
  const detail = (await s.request(path, { session: tester })).data.report;
  assert.deepEqual(detail.attachments.map((a) => [a.name, a.mediaType, a.size, a.preview]), [["notes.pdf", "application/pdf", pdfBytes.length, false], ["screen.png", "image/png", pngBytes.length, true]]);
  const download = await s.request(detail.attachments[0].url, { session: member });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(download.data), pdfBytes);
  assert.match(download.response.headers.get("content-disposition"), /^attachment; filename="notes.pdf"/);
  assert.match(download.response.headers.get("content-security-policy"), /sandbox/);
  assert.match((await s.request(detail.attachments[1].url + "?inline=1", { session: tester })).response.headers.get("content-disposition"), /^inline/);
  assert.equal((await s.request(detail.attachments[0].url, { session: other })).status, 404);
  assert.equal((await s.request(detail.attachments[0].url.replace("project-a", "project-b"), { session: member })).status, 404);
  const stored = join(s.directory, "attachments", detail.attachments[0].id);
  assert.equal(existsSync(stored), true);
  await s.request(path, { method: "PATCH", session: member, body: { version: 1, status: "Closed" } });
  s.advance(90 * DAY);
  assert.deepEqual(s.runRetention(), [{ id: detail.id, deleted: true }]);
  assert.equal(existsSync(stored), false);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM attachments").get().n, 0);
});

test("dashboard-created bugs need project reporting access, have no capture, and replay without duplicates", async (t) => {
  const s = await setup(t), member = await s.login("member-a"), tester = await s.login("collaborator-a"), outsider = await s.login("outsider");
  const create = (session, body, project = "project-a") => s.request(`/api/projects/${project}/dashboard-reports`, { method: "POST", session, body });
  const body = { clientReportId: "dash-1", description: "Steps: open billing. Expected totals; saw an error.", attachments: [file("steps.pdf", pdfBytes)] };
  assert.equal((await create(outsider, body)).status, 403);
  assert.equal((await create(tester, body, "project-b")).status, 403);
  assert.equal((await s.request("/api/projects/project-a/dashboard-reports", { method: "POST", headers: { Cookie: tester.cookie }, body })).status, 403);
  assert.equal((await create(tester, { ...body, description: " " })).status, 400);
  const created = await create(tester, body);
  assert.equal(created.status, 201);
  assert.equal(created.data.report.status, "New");
  assert.equal(created.data.report.priority, "Normal");
  assert.equal(created.data.report.pageUrl, null);
  assert.equal((await create(tester, body)).data.replayed, true);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM attachments").get().n, 1);
  const path = `/api/projects/project-a/reports/${created.data.report.id}`;
  const detail = (await s.request(path, { session: tester })).data.report;
  assert.equal(detail.reporter.id, "collaborator-a");
  assert.equal(detail.imageUrl, undefined);
  assert.equal(detail.attachments.length, 1);
  assert.equal((await s.request(path + "/image", { session: member })).status, 404);
  assert.equal((await s.request("/api/projects/project-a/reports?search=billing", { session: tester })).data.total, 1);
  assert.equal((await create(member, { clientReportId: "dash-2", description: "Internal bug" })).status, 201);
  assert.equal((await s.request("/api/projects/project-a/reports", { session: tester })).data.total, 1);
  assert.equal((await s.request("/api/projects/project-a/reports", { session: member })).data.total, 2);
});

test("FaultLine receives every attachment once and no placeholder screenshot for dashboard bugs", async (t) => {
  const sends = [];
  const s = await setup(t, { faultlineFetch: async (url, init) => {
    if (init.method === "GET") return Response.json({ ...s.adapter.projectReference("project-a"), reporterOrigin: "http://127.0.0.1:4320", repositorySlug: "acme/website" });
    sends.push(JSON.parse(init.body));
    return Response.json({ incidentId: "inc_files" });
  } });
  const member = await s.login("member-a"), project = "/api/projects/project-a";
  await s.request(project + "/faultline", { method: "PUT", session: member, body: { origin: "https://faultline.example.test", organizationId: "org_test", sourceId: "odin_test", token: "a".repeat(43) } });
  const dashboard = (await s.request(project + "/dashboard-reports", { method: "POST", session: member, body: { clientReportId: "fl-dash", description: "Export fails", attachments: [file("export.pdf", pdfBytes), file("before.png", pngBytes)] } })).data.report;
  assert.equal((await s.request(`${project}/reports/${dashboard.id}/faultline`, { method: "POST", session: member, body: {} })).status, 200);
  await s.request(`${project}/reports/${dashboard.id}/faultline`, { method: "POST", session: member, body: {} });
  assert.equal(sends.length, 1);
  const evidence = sends[0].evidence;
  assert.equal("screenshot" in evidence || "original" in evidence, false);
  assert.deepEqual(evidence.attachments.map((item) => [item.filename, item.mediaType, item.size]), [["export.pdf", "application/pdf", pdfBytes.length], ["before.png", "image/png", pngBytes.length]]);
  assert.deepEqual(Buffer.from(evidence.attachments[0].data, "base64"), pdfBytes);
  assert.match(evidence.attachments[0].sha256, /^[0-9a-f]{64}$/);
  const captured = (await s.request(project + "/reports", { method: "POST", session: member, body: payload("fl-captured") })).data.report;
  await s.request(`${project}/reports/${captured.id}/faultline`, { method: "POST", session: member, body: {} });
  assert.equal(sends[1].evidence.screenshot, png.slice(22));
  assert.equal("attachments" in sends[1].evidence, false);
});

test("reports and Odin tickets stay in sync: creation, local edits, Odin edits, comments, files and failures", async (t) => {
  const s = await setup(t, { odinTicketSync: true }), member = await s.login("member-a"), tester = await s.login("collaborator-a");
  const project = "/api/projects/project-a", tickets = s.adapter.tickets;
  const report = (await s.request(project + "/reports", { method: "POST", session: tester, body: { ...payload("odin-1"), attachments: [file("steps.pdf", pdfBytes)] } })).data.report;
  const path = `${project}/reports/${report.id}`;
  assert.equal((await s.request(path, { session: member })).data.report.odin.state, "pending");
  await s.resumeOdin();
  const ticket = tickets.state.get(report.id);
  assert.deepEqual([ticket.status, ticket.priority, ticket.assigneeId, ticket.title], ["New", "Normal", null, "Checkout broken; do not redact token=useful-debug-value"]);
  assert.equal(tickets.calls[0][2].reporter.kind, "collaborator");
  assert.match(tickets.calls[0][2].reportUrl, new RegExp(`reportId=${report.id}$`));
  assert.deepEqual(ticket.files.map((item) => item.name), ["bug-reporter-1-steps.pdf"]);
  const detail = (await s.request(path, { session: member })).data.report;
  assert.deepEqual(detail.odin, { state: "synced", error: null, notice: null, url: tickets.url() });
  assert.equal((await s.request(path, { session: tester })).data.report.odin, undefined);

  await s.request(path, { method: "PATCH", session: member, body: { version: 1, status: "Triaged", priority: "High", assigneeId: "member-b" } });
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Seen on staging too." } });
  await s.resumeOdin();
  assert.deepEqual([ticket.status, ticket.priority, ticket.assigneeId], ["Triaged", "High", "member-b"]);
  const put = tickets.calls.filter((call) => call[0] === "put").at(-1)[2];
  assert.equal(put.actorId, "member-a");
  assert.deepEqual(Object.keys(put.fields).sort(), ["assigneeId", "priority", "status"]);
  assert.deepEqual(ticket.comments.map((item) => [item.authorId, item.body]), [["member-a", "Seen on staging too."]]);

  // Odin changes status and adds a comment while Bug Reporter changes priority.
  Object.assign(ticket, { status: "In progress", version: ticket.version + 1 });
  ticket.comments.push({ id: "odin-native", authorId: "member-b", authorName: "Sam Rivera", body: "Fix is in review.", createdAt: "2026-09-17T13:00:00.000Z" });
  await s.request(path, { method: "PATCH", session: member, body: { version: 2, priority: "Urgent" } });
  s.advance(60000);
  await s.resumeOdin();
  const merged = (await s.request(path, { session: member })).data.report;
  assert.deepEqual([merged.status, merged.priority, merged.assigneeId], ["In progress", "Urgent", "member-b"]);
  assert.deepEqual([ticket.status, ticket.priority], ["In progress", "Urgent"]);
  assert.deepEqual(merged.comments.map((item) => item.body), ["Seen on staging too.", "Fix is in review."]);
  const calls = tickets.calls.length;
  s.advance(60000);
  await s.resumeOdin();
  assert.equal(tickets.calls.filter((call, index) => index >= calls && call[0] !== "put").length, 0);
  assert.equal(ticket.comments.length, 2);
  assert.equal((await s.request(path, { session: member })).data.report.comments.length, 2);

  // Odin rejects a change; the report shows why and keeps retrying.
  const original = tickets.put;
  tickets.put = async () => { throw Object.assign(new Error("The assignee is not a member of this Odin project."), { status: 409 }); };
  await s.request(path, { method: "PATCH", session: member, body: { version: merged.version, assigneeId: "member-a" } });
  for (let attempt = 0; attempt < 3; attempt++) { await s.resumeOdin(); s.advance(3600000); }
  assert.deepEqual((await s.request(path, { session: member })).data.report.odin, { state: "failed", error: "The assignee is not a member of this Odin project.", notice: null, url: tickets.url() });
  tickets.put = original;
  await s.resumeOdin();
  assert.equal((await s.request(path, { session: member })).data.report.odin.state, "synced");
  assert.equal(ticket.assigneeId, "member-a");
});

test("dashboard-created bugs sync to Odin and sync stays off unless enabled", async (t) => {
  const off = await setup(t), offMember = await off.login("member-a");
  await off.request("/api/projects/project-a/dashboard-reports", { method: "POST", session: offMember, body: { clientReportId: "off", description: "Not synced" } });
  await off.resumeOdin();
  assert.equal(off.adapter.tickets.state.size, 0);
  const s = await setup(t, { odinTicketSync: true }), member = await s.login("member-a");
  const created = (await s.request("/api/projects/project-a/dashboard-reports", { method: "POST", session: member, body: { clientReportId: "on", description: "Billing export fails\nSteps: open billing" } })).data.report;
  await s.resumeOdin();
  const ticket = s.adapter.tickets.state.get(created.id);
  assert.equal(ticket.title, "Billing export fails");
  assert.equal(s.adapter.tickets.calls[0][2].reporter.id, "member-a");
});

test("Odin sync never backfills older reports, survives lost comment replies and departed authors, and respects Odin's workflow", async (t) => {
  const s = await setup(t, { odinTicketSync: true }), member = await s.login("member-a"), tester = await s.login("collaborator-a");
  const project = "/api/projects/project-a", tickets = s.adapter.tickets;
  // A report from before synchronization has no queue row; edits and comments must not create one.
  const older = (await s.request(project + "/reports", { method: "POST", session: tester, body: payload("older") })).data.report;
  s.store.db.prepare("DELETE FROM odin_tickets WHERE report_id=?").run(older.id);
  await s.request(`${project}/reports/${older.id}`, { method: "PATCH", session: member, body: { version: 1, status: "Triaged" } });
  await s.request(`${project}/reports/${older.id}/comments`, { method: "POST", session: member, body: { body: "Old report note" } });
  await s.resumeOdin();
  assert.equal(tickets.state.has(older.id), false);

  const report = (await s.request(project + "/reports", { method: "POST", session: tester, body: payload("newer") })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.resumeOdin();
  const ticket = tickets.state.get(report.id);

  // Odin stores the comment but the reply is lost; Odin's text flattens line breaks.
  const comment = tickets.comment;
  tickets.comment = async (projectId, id, { authorId, body }) => {
    ticket.comments.push({ id: "lost-reply", authorId, authorName: "Alex Morgan", body: body.replace(/\s+/g, " "), createdAt: "2026-09-17T12:30:00.000Z" });
    throw new Error("Lost reply");
  };
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "First line\nSecond line" } });
  await s.resumeOdin();
  tickets.comment = comment;
  s.advance(3600000);
  await s.resumeOdin();
  assert.equal(ticket.comments.length, 1);
  assert.equal((await s.request(path, { session: member })).data.report.comments.length, 1);

  // An author who left the Odin project cannot post, but Odin's own changes still arrive.
  tickets.comment = async () => { throw Object.assign(new Error("The comment author is not a member of this Odin project."), { status: 409 }); };
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Written after leaving" } });
  Object.assign(ticket, { priority: "High", version: ticket.version + 1 });
  s.advance(60000);
  await s.resumeOdin();
  tickets.comment = comment;
  let detail = (await s.request(path, { session: member })).data.report;
  assert.equal(detail.priority, "High");
  assert.equal(detail.odin.state, "synced");
  assert.equal(ticket.comments.length, 1);

  // Odin's workflow cannot return this ticket to New; neither side is forced and nothing loops.
  Object.assign(ticket, { status: "In progress", version: ticket.version + 1 });
  s.advance(60000);
  await s.resumeOdin();
  detail = (await s.request(path, { session: member })).data.report;
  assert.equal(detail.status, "In progress");
  tickets.unreachable = ["New"];
  await s.request(path, { method: "PATCH", session: member, body: { version: detail.version, status: "New" } });
  await s.resumeOdin();
  detail = (await s.request(path, { session: member })).data.report;
  assert.equal(detail.status, "New");
  assert.equal(ticket.status, "In progress");
  assert.match(detail.odin.notice, /cannot move this ticket to New/);
  const puts = tickets.calls.filter((call) => call[0] === "put").length;
  s.advance(60000);
  await s.resumeOdin();
  assert.equal(tickets.calls.filter((call) => call[0] === "put").length, puts);
  assert.equal((await s.request(path, { session: member })).data.report.status, "New");
  // A later Odin status change is adopted and clears the notice.
  Object.assign(ticket, { status: "Resolved", version: ticket.version + 1 });
  s.advance(60000);
  await s.resumeOdin();
  detail = (await s.request(path, { session: member })).data.report;
  assert.equal(detail.status, "Resolved");
  assert.equal(detail.odin.notice, null);
});

test('reopening keeps refined steps and files with the report and adds them to the linked FaultLine incident', async t => {
  const sends = [], reopenings = [];
  let resolutions = 0, reopenFails = true;
  const s = await setup(t, { faultlineFetch: async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/resolution')) { resolutions++; return Response.json({ reportId: path.split('/').at(-2), incidentId: 'inc_reopen', merged: false }); }
    if (init.method === 'GET') return Response.json({ ...s.adapter.projectReference('project-a'), reporterOrigin: 'http://127.0.0.1:4320', repositorySlug: 'acme/website' });
    if (path.endsWith('/reopenings')) {
      reopenings.push({ path, body: JSON.parse(init.body) });
      return reopenFails ? new Response('', { status: 503 }) : Response.json({ incidentId: 'inc_reopen', replayed: false }, { status: 201 });
    }
    sends.push(JSON.parse(init.body));
    return Response.json({ incidentId: 'inc_reopen' });
  } });
  const member = await s.login('member-a'), tester = await s.login('collaborator-a'), other = await s.login('collaborator-b');
  const project = '/api/projects/project-a';
  await s.request(project + '/faultline', { method: 'PUT', session: member, body: faultlineConfig });
  const pdf = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');
  const create = async id => (await s.request(project + '/dashboard-reports', { method: 'POST', session: tester, body: { clientReportId: id, description: 'Checkout fails', attachments: [{ name: 'original.pdf', data: pdf }] } })).data.report;
  const report = await create('reopen-linked'), path = project + '/reports/' + report.id;
  await s.request(path + '/faultline', { method: 'POST', session: member, body: {} });
  const read = async (session = member) => (await s.request(path, { session })).data.report;
  const reopen = (body, session = tester, target = path) => s.request(target + '/reopen', { method: 'POST', session, body });
  const request = { requestId: '7d1b5f0e-2c4a-4d3b-9f1e-5a6b7c8d9e0f', reason: '  Still fails after the fix.\n1. Add two items\n2. Click checkout twice  ',
    attachments: [{ name: 'after-fix.png', data: png.slice(22) }, { name: 'steps.pdf', data: pdf }] };

  let current = await read();
  assert.equal((await reopen({ ...request, version: current.version })).data.error.code, 'NOT_REOPENABLE');
  await s.request(path, { method: 'PATCH', session: member, body: { version: current.version, status: 'Closed' } });
  current = await read();
  assert.equal((await reopen({ ...request, version: current.version }, other)).status, 404);
  assert.equal((await reopen({ ...request, version: current.version, reason: ' ' })).status, 400);
  assert.equal((await reopen({ ...request, version: current.version, requestId: 'not-a-uuid' })).status, 400);
  assert.equal((await reopen({ ...request, version: current.version - 1 })).data.error.code, 'VERSION_CONFLICT');
  assert.equal((await reopen({ ...request, version: current.version, attachments: [{ name: 'script.exe', data: pdf }] })).status, 400);

  const reopened = await reopen({ ...request, version: current.version });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.data.report.status, 'Reopened');
  const listed = (await s.request(project + '/reports?sort=newest', { session: member })).data.reports;
  assert.equal(listed[0].id, report.id, 'reopened reports lead the newest-first list');
  assert.equal((await s.request(project + '/reports?sort=oldest', { session: member })).data.reports[0].id, report.id, 'and the oldest-first list');
  assert.equal((await s.request(project + '/reports?status=Reopened', { session: member })).data.total, 1);
  assert.equal(reopened.data.report.closedAt, null);
  assert.deepEqual(reopened.data.report.attachments.map(file => file.name), ['original.pdf']);
  const [entry] = reopened.data.report.reopenings;
  assert.equal(entry.reason, 'Still fails after the fix.\n1. Add two items\n2. Click checkout twice');
  assert.equal(entry.reopenedBy.name, 'Casey Lee');
  assert.equal(entry.previousStatus, 'Closed');
  assert.deepEqual(entry.attachments.map(file => file.name), ['after-fix.png', 'steps.pdf']);
  assert.equal(entry.faultline, undefined, 'testers do not see FaultLine delivery');
  assert.equal((await s.request(entry.attachments[1].url, { session: tester })).status, 200);
  const replay = await reopen({ ...request, version: current.version });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.report.reopenings.length, 1);
  assert.equal(s.store.db.prepare('SELECT count(*) AS n FROM attachments WHERE report_id=?').get(report.id).n, 3);
  assert.equal((await reopen({ ...request, version: replay.data.report.version }, member, project + '/reports/' + (await create('other-report')).id)).data.error.code, 'REOPEN_CONFLICT');

  // Reopening sends nothing to FaultLine until an internal member chooses to reopen the incident.
  await s.resumeFaultline();
  assert.equal(reopenings.length, 0);
  assert.equal((await read()).reopenings[0].faultline, null);
  assert.equal((await s.request(path + '/faultline/reopenings', { method: 'POST', session: tester, body: {} })).status, 403);
  const chosen = await s.request(path + '/faultline/reopenings', { method: 'POST', session: member, body: {} });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.data.report.status, 'In progress');
  assert.equal(chosen.data.report.assigneeId, 'member-a');
  assert.equal((await s.request(path + '/faultline/reopenings', { method: 'POST', session: member, body: {} })).status, 409, 'the choice is made once');
  assert.equal((await s.request(path + '/faultline/incidents', { method: 'POST', session: member, body: {} })).status, 409, 'and excludes a new incident');

  // Merge tracking waits until FaultLine holds the reopening, so an earlier merge cannot close it again.
  await s.resumeFaultline();
  assert.equal(reopenings.length, 1);
  assert.equal((await read()).reopenings[0].faultline.status, 'retrying');
  const before = resolutions;
  s.advance(3 * 3600000); await s.resumeFaultline();
  assert.equal(resolutions, before);
  reopenFails = false;
  s.advance(3 * 3600000); await s.resumeFaultline();
  assert.equal(resolutions, before + 1);
  const delivered = reopenings.at(-1);
  assert.equal(delivered.path, `/api/ingestion/odin/org_test/odin_test/reports/${report.id}/reopenings`);
  assert.equal(delivered.body.reopeningId, request.requestId);
  assert.equal(delivered.body.reason, entry.reason);
  assert.equal(delivered.body.reopenedBy, 'Casey Lee');
  assert.deepEqual(delivered.body.evidence.attachments.map(file => [file.filename, file.mediaType]), [['after-fix.png', 'image/png'], ['steps.pdf', 'application/pdf']]);
  assert.equal((await read()).reopenings[0].faultline.status, 'added');
  assert.deepEqual(sends[0].evidence.attachments.map(file => file.filename), ['original.pdf']);

  // A report reopened before it reached FaultLine sends its reopening after the incident exists.
  const later = await create('reopen-unlinked'), laterPath = project + '/reports/' + later.id;
  await s.request(laterPath, { method: 'PATCH', session: member, body: { version: later.version, status: 'Resolved' } });
  const unlinked = await reopen({ requestId: '8e2c6a1f-3d5b-4e4c-8a2f-6b7c8d9e0f1a', reason: 'Happens on mobile too.', version: later.version + 1 }, member, laterPath);
  assert.equal(unlinked.data.report.reopenings[0].faultline, null);
  await s.request(laterPath + '/faultline', { method: 'POST', session: member, body: {} });
  await s.resumeFaultline();
  assert.deepEqual(sends.at(-1).evidence.attachments.map(file => file.filename), ['original.pdf']);
  assert.equal(reopenings.at(-1).body.reason, 'Happens on mobile too.');
  assert.equal(reopenings.at(-1).body.reopenedBy, 'Alex Morgan');
});

test("a reopened report is New in Odin and stays Reopened until Odin moves the ticket on", async (t) => {
  const s = await setup(t, { odinTicketSync: true }), member = await s.login("member-a"), tester = await s.login("collaborator-a");
  const project = "/api/projects/project-a", tickets = s.adapter.tickets;
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: tester, body: { clientReportId: "odin-reopen", description: "Export fails" } })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.resumeOdin();
  await s.request(path, { method: "PATCH", session: member, body: { version: 1, status: "Closed" } });
  await s.resumeOdin();
  const ticket = tickets.state.get(report.id);
  assert.equal(ticket.status, "Closed");
  const version = (await s.request(path, { session: tester })).data.report.version;
  await s.request(path + "/reopen", { method: "POST", session: tester, body: { requestId: "9f3d7b2a-4e6c-4f5d-9b3a-7c8d9e0f1a2b", version, reason: "Still fails." } });
  await s.resumeOdin();
  assert.equal(ticket.status, "New");
  const puts = tickets.calls.filter((call) => call[0] === "put").length;
  for (let pass = 0; pass < 3; pass++) { s.advance(60000); await s.resumeOdin(); }
  assert.equal(tickets.calls.filter((call) => call[0] === "put").length, puts, "an agreed Reopened report is not resent");
  assert.equal((await s.request(path, { session: member })).data.report.status, "Reopened");
  Object.assign(ticket, { status: "In progress", version: ticket.version + 1 });
  s.advance(60000); await s.resumeOdin(); await s.resumeOdin();
  assert.equal((await s.request(path, { session: member })).data.report.status, "In progress");
});

test("internal members set up an allowlisted Odin project and manage its websites without a restart", async (t) => {
  const s = await setup(t), member = await s.login("member-a"), other = await s.login("member-b"), collaborator = await s.login("collaborator-a");
  const session = (await s.request("/api/session", { session: member })).data;
  assert.deepEqual(session.availableProjects.map((p) => p.name), ["Harbor"]);
  assert.deepEqual((await s.request("/api/session", { session: other })).data.availableProjects, []);
  const odinProjectId = session.availableProjects[0].odinProjectId;
  assert.equal((await s.request("/api/projects", { method: "POST", session: other, body: { odinProjectId } })).status, 403);
  assert.equal((await s.request("/api/projects", { method: "POST", session: collaborator, body: { odinProjectId } })).status, 403);
  assert.equal((await s.request("/api/projects", { method: "POST", headers: { Cookie: member.cookie }, body: { odinProjectId } })).status, 403);
  const created = await s.request("/api/projects", { method: "POST", session: member, body: { odinProjectId } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data.project, { id: "harbor", name: "Harbor", sites: [], role: "internal" });
  assert.equal((await s.request("/api/projects", { method: "POST", session: member, body: { odinProjectId } })).status, 403);
  const after = (await s.request("/api/session", { session: member })).data;
  assert.deepEqual(after.availableProjects, []);
  assert.ok(after.projects.some((p) => p.id === "harbor"));
  assert.deepEqual((await s.request("/api/projects/harbor/faultline", { session: member })).data.odinProjectId, odinProjectId);

  const origin = "http://127.0.0.1:4325", path = "/api/projects/harbor/sites/production";
  assert.equal((await s.request("/api/widget/exchange", { method: "OPTIONS", headers: { Origin: origin } })).status, 403);
  assert.equal((await s.request(path, { method: "PUT", session: other, body: { origin } })).status, 403);
  assert.equal((await s.request(path, { method: "PUT", session: member, body: { origin: "http://127.0.0.1:4322" } })).status, 409);
  assert.equal((await s.request(path, { method: "PUT", session: member, body: { origin: "https://example.com/app" } })).status, 400);
  const saved = await s.request(path, { method: "PUT", session: member, body: { origin, aliases: ["http://localhost:4325", ""] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.project.sites, [{ id: "production", origin, aliases: ["http://localhost:4325"], reportingEnabled: true, contentEditing: false }]);
  assert.equal((await s.request("/api/widget/exchange", { method: "OPTIONS", headers: { Origin: origin } })).response.headers.get("access-control-allow-origin"), origin);

  const body = { projectId: "harbor", siteId: "production", origin, nonce: "harbor" };
  const code = (await s.request("/api/widget/authorize", { method: "POST", session: member, body })).data.code;
  const token = (await s.request("/api/widget/exchange", { method: "POST", body: { ...body, code }, headers: { Origin: origin } })).data.token;
  const widget = { Origin: origin, Authorization: "Bearer " + token };
  assert.equal((await s.request("/api/widget/session", { headers: widget })).status, 200);
  assert.equal((await s.request("/api/projects/harbor/sites/missing", { method: "DELETE", session: member })).status, 404);
  const removed = await s.request(path, { method: "DELETE", session: member });
  assert.deepEqual(removed.data.project.sites, []);
  assert.equal((await s.request("/api/widget/session", { headers: widget })).status, 403);
  assert.equal((await s.request("/api/widget/exchange", { method: "OPTIONS", headers: { Origin: origin } })).status, 403);
});

test("widget access is remembered across idle hours, renews with use, and ends after 30 idle days", async (t) => {
  const s = await setup(t),
    session = await s.login("member-a"),
    hour = 3600000,
    day = 24 * hour;
  const binding = { projectId: "project-a", siteId: "site-a", origin: "http://127.0.0.1:4322", nonce: "remembered-access" };
  const code = await s.request("/api/widget/authorize", { method: "POST", session, body: binding });
  const exchange = await s.request("/api/widget/exchange", { method: "POST", body: { ...binding, code: code.data.code }, headers: { Origin: binding.origin } });
  const headers = { Origin: binding.origin, Authorization: "Bearer " + exchange.data.token };
  // A tester returning after lunch reuses the same token without signing in.
  s.advance(3 * hour);
  assert.equal((await s.request("/api/widget/session", { headers })).status, 200);
  // Reporting activity renews the window; background checks do not.
  s.advance(20 * day);
  const renewed = await s.request("/api/widget/activity", { method: "POST", headers, body: { activity: "enable" } });
  assert.equal(renewed.status, 200);
  s.advance(29 * day);
  assert.equal((await s.request("/api/widget/session", { headers })).status, 200);
  s.advance(1 * day + 1);
  assert.equal((await s.request("/api/widget/session", { headers })).status, 401);
});

test("widget reports keep the tab's page trail, normalized and bounded", async (t) => {
  const s = await setup(t),
    member = await s.login("member-a"),
    project = "/api/projects/project-a";
  const trail = [
    { at: "2026-10-04T12:00:00Z", type: "start", url: "http://127.0.0.1:4322/", title: "Home" },
    { at: "2026-10-04T12:00:05Z", type: "push", url: "http://127.0.0.1:4322/cart?coupon=SAVE10", title: "Cart", extra: "dropped" },
    { at: "2026-10-04T12:00:09Z", type: "load", url: "http://127.0.0.1:4322/checkout", referrer: "https://www.example.test/promo" },
  ];
  const created = await s.request(project + "/reports", { method: "POST", session: member, body: { ...payload("trail-ok"), trail, completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 2, droppedPages: 3, injected: true } } });
  assert.equal(created.status, 201);
  const detail = (await s.request(`${project}/reports/${created.data.report.id}`, { session: member })).data.report;
  assert.deepEqual(detail.trail.map((entry) => [entry.type, entry.url]), trail.map((entry) => [entry.type, entry.url]));
  assert.equal(detail.trail[1].extra, undefined);
  assert.equal(detail.trail[2].referrer, "https://www.example.test/promo");
  assert.equal(detail.completeness.droppedPages, 3);
  assert.equal(detail.completeness.injected, undefined);
  // Reports from widgets that predate the trail still work and read back an empty trail.
  const legacy = await s.request(project + "/reports", { method: "POST", session: member, body: payload("trail-legacy") });
  assert.equal(legacy.status, 201);
  assert.deepEqual((await s.request(`${project}/reports/${legacy.data.report.id}`, { session: member })).data.report.trail, []);
  for (const [label, bad] of [
    ["unknown type", [{ ...trail[0], type: "teleport" }]],
    ["missing url", [{ at: trail[0].at, type: "load" }]],
    ["bad time", [{ ...trail[0], at: "yesterday" }]],
    ["too many", Array.from({ length: 201 }, () => trail[0])],
    ["not a list", { entries: trail }],
    ["script address", [{ ...trail[0], url: "javascript:alert(1)" }]],
    ["data address", [{ ...trail[0], url: "data:text/html,hi" }]],
    ["script referrer", [{ ...trail[0], referrer: "javascript:alert(1)" }]],
    ["another origin", [{ ...trail[0], url: "https://elsewhere.example/" }]],
  ]) {
    const response = await s.request(project + "/reports", { method: "POST", session: member, body: { ...payload("trail-" + label), trail: bad } });
    assert.equal(response.status, 400, label);
  }
  const negative = await s.request(project + "/reports", { method: "POST", session: member, body: { ...payload("trail-negative"), completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 2, droppedPages: -1 } } });
  assert.equal(negative.status, 400);
});

test('a new report queues one receipt with a tracking link that only its reporter can open', async t => {
  const s = await setup(t), member = await s.login('member-a'), tester = await s.login('collaborator-a'), other = await s.login('collaborator-b');
  const created = await s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: { ...payload('receipt'), description: 'Checkout total is wrong\nSecond line' } });
  assert.equal(created.status, 201);
  // Delivery starts with the submission rather than waiting for the 30-second timer.
  for (let i = 0; i < 100 && !s.mail.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(s.mail.length, 1);
  const [receipt] = s.mail, id = created.data.report.id;
  assert.deepEqual({ kind: receipt.kind, reporterId: receipt.reporterId, reporterKind: receipt.reporterKind, reportId: receipt.reportId, status: receipt.status, priority: receipt.priority, updateType: receipt.updateType, title: receipt.title },
    { kind: 'report-update', reporterId: 'collaborator-a', reporterKind: 'collaborator', reportId: id, status: 'New', priority: 'Normal', updateType: 'manual', title: 'Checkout total is wrong' });
  assert.match(receipt.comment, /We received your bug report/);
  // Odin looks the address up from the reporter. The request carries none, and the link carries no credential.
  assert.ok(!JSON.stringify(receipt).includes('@'));
  const link = new URL(receipt.reportUrl);
  assert.equal(link.origin, 'http://127.0.0.1:4320'); assert.deepEqual([...link.searchParams.keys()], ['projectId', 'reportId']);
  const api = `/api/projects/${link.searchParams.get('projectId')}/reports/${link.searchParams.get('reportId')}`;
  assert.equal((await s.request(api, { session: tester })).status, 200);
  assert.equal((await s.request(api, { session: other })).status, 404);
  assert.equal((await s.request(api)).status, 401);
  const own = (await s.request(api, { session: tester })).data.report;
  assert.equal(own.updates.length, 1); assert.equal(own.updates[0].updateType, 'submitted'); assert.equal(own.updates[0].delivery, undefined);
  const logged = (await s.request('/api/projects/project-a/emails?type=report-update', { session: member })).data.emails;
  assert.equal(logged.length, 1); assert.equal(logged[0].reportId, id); assert.equal(logged[0].delivery, 'sent');
  const detail = (await s.request(`/api/projects/project-a/emails/${logged[0].id}`, { session: member })).data.email;
  assert.match(detail.body, /We received your bug report/); assert.ok(detail.body.includes(`View report: ${receipt.reportUrl}`));

  // A lost acknowledgement retried with the same identifier, or sent twice at once, stays one report and one receipt.
  assert.equal((await s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: payload('receipt') })).data.replayed, true);
  const racing = await Promise.all([1, 2].map(() => s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: payload('receipt-race') })));
  assert.deepEqual(racing.map(r => r.data.replayed).sort(), [false, true]);
  await s.resumeMail(); s.advance(60000); await s.resumeMail();
  assert.equal(s.mail.length, 2);
  assert.equal(s.store.db.prepare("SELECT count(*) n FROM report_updates WHERE json_extract(data,'$.updateType')='submitted'").get().n, 2);

  // Bugs created from the inbox get a receipt too, addressed to whoever created them.
  const dashboard = await s.request('/api/projects/project-a/dashboard-reports', { method: 'POST', session: member, body: { clientReportId: 'receipt-dashboard', description: 'Export fails' } });
  assert.equal(dashboard.status, 201);
  await s.resumeMail();
  assert.equal(s.mail.length, 3); assert.equal(s.mail[2].reporterId, 'member-a'); assert.equal(s.mail[2].reporterKind, 'internal'); assert.equal(s.mail[2].reportId, dashboard.data.report.id);
});

test('a receipt that Odin rejects or its provider fails never blocks the report and recovers by retry', async t => {
  const deliveries = new Map(), sent = [];
  let mode = 'invalid-email';
  const mailer = {
    async status(value) { return deliveries.get(value.notificationId) || null; },
    async send(value) {
      sent.push(value);
      // Odin answers 409 when the reporter's address in Odin is missing or invalid.
      if (mode === 'invalid-email') throw Object.assign(new Error('Correct the reporter email in Odin before retrying.'), { status: 409 });
      if (mode === 'down') throw new Error('Odin unavailable');
      deliveries.set(value.notificationId, { status: 'queued', retryVersion: value.retryVersion });
      return deliveries.get(value.notificationId);
    },
  };
  const s = await setup(t, { mailer }), member = await s.login('member-a'), tester = await s.login('collaborator-a');
  const created = await s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: payload('receipt-failure') });
  assert.equal(created.status, 201);
  const path = '/api/projects/project-a/reports/' + created.data.report.id, receiptOf = async () => (await s.request(path, { session: member })).data.report.updates[0];
  await s.resumeMail();
  assert.equal((await receiptOf()).delivery, 'queued');
  // Attempts back off and stop after eight. Nothing goes to anyone else meanwhile.
  for (let i = 0; i < 10; i++) { s.advance(3600000); await s.resumeMail(); }
  assert.equal(sent.length, 8); assert.ok(sent.every(value => value.reporterId === 'collaborator-a'));
  const failed = await receiptOf();
  assert.equal(failed.delivery, 'failed');
  assert.equal((await s.request(`/api/projects/project-a/emails/${failed.id}`, { session: member })).data.email.delivery, 'failed');
  assert.equal((await s.request(path, { session: tester })).status, 200, 'the reporter can still open the report');
  // After the address is corrected in Odin, a team member retries the receipt from the report.
  assert.equal((await s.request(`${path}/updates/${failed.id}/retry`, { method: 'POST', session: tester, body: {} })).status, 403);
  mode = 'down';
  assert.equal((await s.request(`${path}/updates/${failed.id}/retry`, { method: 'POST', session: member, body: {} })).status, 200);
  await s.resumeMail(); assert.equal((await receiptOf()).delivery, 'queued');
  mode = 'ok'; s.advance(3600000); await s.resumeMail();
  assert.equal(sent.at(-1).notificationId, failed.id); assert.equal((await receiptOf()).delivery, 'queued');
  // The provider later fails the queued message. A retry asks Odin to requeue the same notification.
  deliveries.set(failed.id, { status: 'failed', retryVersion: 0 }); s.advance(60000); await s.resumeMail();
  assert.equal((await receiptOf()).delivery, 'failed');
  const count = sent.length;
  await s.request(`${path}/updates/${failed.id}/retry`, { method: 'POST', session: member, body: {} });
  await s.resumeMail();
  assert.equal(sent.length, count + 1); assert.equal(sent.at(-1).notificationId, failed.id); assert.equal(sent.at(-1).retryVersion, 1);
  deliveries.set(failed.id, { status: 'sent', retryVersion: 1 }); s.advance(60000); await s.resumeMail(); await s.resumeMail();
  assert.equal((await receiptOf()).delivery, 'sent'); assert.equal(sent.length, count + 1);
});

test('mail requested during a delivery pass is sent in the same run', async t => {
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; }), sent = [];
  const s = await setup(t, { mailer: { async send(value) { if (!calls++) await gate; sent.push(value.reportId); } } });
  const tester = await s.login('collaborator-a');
  const first = await s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: payload('pass-a') });
  const second = await s.request('/api/projects/project-a/reports', { method: 'POST', session: tester, body: payload('pass-b') });
  const done = s.resumeMail();
  release(); await done;
  assert.deepEqual(sent.sort(), [first.data.report.id, second.data.report.id].sort());
});
