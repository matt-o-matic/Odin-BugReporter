import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callbackProblem, decodeSecret, publicAddress, sign } from "../src/mcp/callback.js";
import { setup, receiver, payload } from "./support.js";

const project = "/api/projects/project-a";
const subscribe = (s, token, name, args, url, secret, extra = {}) =>
  s.rpc(token, "events/subscribe", { name, arguments: args, delivery: { mode: "webhook", url, secret }, cursor: null, ...extra });

test("signatures match a fixed Standard Webhooks example and secrets are strictly decoded", () => {
  const key = decodeSecret("whsec_" + Buffer.alloc(32, 0x42).toString("base64"));
  assert.equal(sign(key, "msg_test", 1614265330, '{"test": 2432232314}'), "v1,fQKFSj4GQhST2okL8GpQytLKg9n1LryQgFoffjovMNE=");
  for (const value of ["MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "whsec_" + Buffer.alloc(16).toString("base64"), "whsec_" + Buffer.alloc(65).toString("base64"), "whsec_not base64!", null])
    assert.equal(decodeSecret(value), null, String(value));
  assert.equal(decodeSecret("whsec_" + Buffer.alloc(32, 1).toString("base64").replace(/=+$/, "")).length, 32);
});

test("callback URLs must be HTTPS on an approved host and never private", () => {
  const hosts = ["hooks.assistant.example", "*.events.example"];
  assert.equal(callbackProblem("https://hooks.assistant.example/cb", { hosts }), null);
  assert.equal(callbackProblem("https://a.events.example/cb", { hosts }), null);
  for (const url of ["http://hooks.assistant.example/cb", "https://events.example/cb", "https://evil.example/cb", "https://user:pw@hooks.assistant.example/cb",
    "https://hooks.assistant.example/cb#x", "https://10.0.0.5/cb", "https://[::1]/cb", "https://169.254.169.254/latest", "http://127.0.0.1:8080/cb", "not a url"])
    assert.notEqual(callbackProblem(url, { hosts: [...hosts, "10.0.0.5"] }), null, url);
  assert.equal(callbackProblem("http://127.0.0.1:8080/cb", { allowLoopback: true }), null, "local validation only");
  // With no host list, any public HTTPS callback is accepted; the subscriber supplies it.
  assert.equal(callbackProblem("https://hooks.anything.example/mcp-events/cb_1"), null);
  for (const url of ["http://hooks.anything.example/cb", "https://10.0.0.5/cb", "https://[fd00::1]/cb", "https://a.example/x y", "https://a.example/" + "x".repeat(2050)])
    assert.notEqual(callbackProblem(url), null, url.slice(0, 40));
  for (const address of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "100.64.0.1", "127.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0"])
    assert.equal(publicAddress(address), false, address);
  for (const address of ["2001:db8::1", "2002::1", "2001::1", "3fff::1", "::ffff:a00:1", "fe80::1%eth0"]) assert.equal(publicAddress(address), false, address);
  for (const address of ["93.184.216.34", "2606:4700::1111", "::ffff:93.184.216.34"]) assert.equal(publicAddress(address), true, address);
});

test("events/list, verification, idempotent subscription, TTL limits, invalid requests, and unsubscribe", async (t) => {
  const s = await setup(t), token = (await s.link("member-a")).access_token;
  const listed = (await s.rpc(token, "events/list")).result.events;
  assert.deepEqual(listed.map((event) => event.name), ["report.created", "report.status_changed", "report.contributor_replied"]);
  for (const event of listed) {
    assert.deepEqual(event.delivery, ["webhook"]);
    assert.equal(event.inputSchema.additionalProperties, false);
    assert.equal(event.payloadSchema.additionalProperties, false);
    for (const forbidden of ["description", "reporter", "email", "logs", "title"]) assert.ok(!(forbidden in event.payloadSchema.properties), forbidden);
  }
  const hook = await receiver(t), secret = hook.secret();
  const first = await subscribe(s, token, "report.created", { projectId: "project-a" }, hook.url, secret);
  assert.match(first.result.id, /^sub_[0-9a-f]{40}$/);
  assert.equal(first.result.cursor, null);
  assert.equal(first.result.truncated, false);
  assert.equal(Date.parse(first.result.refreshBefore), s.now() + 86400000, "default lifetime is one day");
  assert.equal(hook.received.length, 1);
  const verification = hook.received[0];
  assert.equal(verification.body.type, "verification");
  assert.ok(verification.valid, "verification is signed");
  assert.equal(verification.headers["x-mcp-subscription-id"], first.result.id);
  assert.match(verification.headers["webhook-id"], /^msg_/);

  const again = await subscribe(s, token, "report.created", { projectId: "project-a" }, hook.url, secret, { ttlMs: 1000 });
  assert.equal(again.result.id, first.result.id, "the same principal, callback, event, and arguments give the same subscription");
  assert.equal(Date.parse(again.result.refreshBefore), s.now() + 300000, "a minimum lifetime prevents refresh storms");
  assert.equal(hook.received.length, 1, "refreshing with the same secret skips verification");
  assert.equal(Date.parse((await subscribe(s, token, "report.created", { projectId: "project-a" }, hook.url, secret, { ttlMs: 30 * 86400000 })).result.refreshBefore), s.now() + 7 * 86400000);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions").get().n, 1);
  assert.equal((await subscribe(s, token, "report.created", { projectId: "project-a" }, hook.url, secret, { cursor: "old" })).result.truncated, true, "no replay");
  assert.notEqual((await subscribe(s, token, "report.created", { projectId: "project-a", siteId: "site-a" }, hook.url, secret)).result.id, first.result.id);

  for (const [params, code] of [
    [{ name: "report.deleted", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: hook.url, secret } }, -32602],
    [{ name: "report.created", arguments: {}, delivery: { mode: "webhook", url: hook.url, secret } }, -32602],
    [{ name: "report.created", arguments: { projectId: "project-a", extra: 1 }, delivery: { mode: "webhook", url: hook.url, secret } }, -32602],
    [{ name: "report.status_changed", arguments: { projectId: "project-a", statuses: ["Done"] }, delivery: { mode: "webhook", url: hook.url, secret } }, -32602],
    [{ name: "report.created", arguments: { projectId: "project-a" }, delivery: { mode: "sse" } }, -32602],
    [{ name: "report.created", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: "https://evil.example/cb", secret } }, -32002],
    [{ name: "report.created", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: hook.url, secret: "short" } }, -32602],
    [{ name: "report.created", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: hook.url, secret }, ttlMs: -5 }, -32602],
    [{ name: "report.created", arguments: { projectId: "project-b" }, delivery: { mode: "webhook", url: hook.url, secret } }, null],
    [{ name: "report.created", arguments: { projectId: "project-a", siteId: "missing" }, delivery: { mode: "webhook", url: hook.url, secret } }, -32001],
  ]) {
    const response = await s.rpc(token, "events/subscribe", params);
    if (code === null) assert.ok(response.result, "member-a is internal on project-b");
    else assert.equal(response.error?.code, code, JSON.stringify(params));
  }
  const memberB = (await s.link("member-b")).access_token;
  assert.equal((await subscribe(s, memberB, "report.created", { projectId: "project-b" }, hook.url, secret)).error.code, -32001, "no subscription without project access");

  const silent = await receiver(t, (entry) => (entry.body.type === "verification" ? { status: 200, echo: false } : 200));
  assert.equal((await subscribe(s, token, "report.created", { projectId: "project-a" }, silent.url, silent.secret())).error.code, -32002);
  const failing = await receiver(t, () => 500);
  assert.equal((await subscribe(s, token, "report.created", { projectId: "project-a" }, failing.url, failing.secret())).error.code, -32002);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions WHERE url IN (?,?)").get(silent.url, failing.url).n, 0, "unverified callbacks are not stored");

  assert.deepEqual((await s.rpc(token, "events/unsubscribe", { name: "report.created", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: hook.url } })).result, {});
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions WHERE id=?").get(first.result.id).n, 0);
  assert.deepEqual((await s.rpc(token, "events/unsubscribe", { name: "report.created", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: hook.url } })).result, {}, "unsubscribing twice is harmless");
  assert.deepEqual((await s.rpc(memberB, "events/unsubscribe", { name: "report.created", arguments: { projectId: "project-a", siteId: "site-a" }, delivery: { mode: "webhook", url: hook.url } })).result, {});
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions WHERE site='site-a'").get().n, 1, "another person cannot remove someone else's subscription");
});

test("in production settings, local and plain-HTTP callbacks are refused before any request is made", async (t) => {
  const s = await setup(t, { mcp: { clientRedirectOrigins: [], eventCallbackHosts: [] } });
  const token = (await s.link()).access_token, hook = await receiver(t);
  for (const url of [hook.url, hook.url.replace("http:", "https:"), "https://10.0.0.5/cb", "https://[::1]/cb", "https://169.254.169.254/latest"])
    assert.equal((await subscribe(s, token, "report.created", { projectId: "project-a" }, url, hook.secret())).error.code, -32602, url);
  assert.equal(hook.received.length, 0);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions").get().n, 0);
});

test("real report activity produces minimal, signed, filtered, deduplicated events", async (t) => {
  const s = await setup(t), token = (await s.link("member-a")).access_token;
  const member = await s.login("member-a"), collaborator = await s.login("collaborator-a"), widget = await s.widget(collaborator);
  const all = await receiver(t), site = await receiver(t), status = await receiver(t), replies = await receiver(t), other = await receiver(t);
  assert.ok((await subscribe(s, token, "report.created", { projectId: "project-a" }, all.url, all.secret())).result);
  assert.ok((await subscribe(s, token, "report.created", { projectId: "project-a", siteId: "site-framework" }, site.url, site.secret())).result);
  assert.ok((await subscribe(s, token, "report.status_changed", { projectId: "project-a", statuses: ["Resolved", "Closed"] }, status.url, status.secret())).result);
  assert.ok((await subscribe(s, token, "report.contributor_replied", { projectId: "project-a" }, replies.url, replies.secret())).result);
  assert.ok((await subscribe(s, token, "report.created", { projectId: "project-b" }, other.url, other.secret())).result);
  const reports = () => s.store.db.prepare("SELECT id,status,version,data FROM reports ORDER BY id").all();
  const mailBefore = s.mail.length, updatesBefore = s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n;

  const captured = (await s.request(project + "/reports", { method: "POST", headers: widget, body: payload("event-1", { description: "SECRET-DESCRIPTION" }) })).data.report;
  await s.request(project + "/reports", { method: "POST", headers: widget, body: payload("event-1") });
  const inbox = (await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "event-2", description: "Inbox" } })).data.report;
  const snapshot = reports(), mailAfterCreate = s.mail.length;
  await s.resumeEvents();
  await s.resumeEvents();
  assert.deepEqual(reports(), snapshot, "delivering events changes no report");
  assert.equal(s.mail.length, mailAfterCreate, "delivering events sends no mail");

  const created = all.events();
  assert.equal(created.length, 2, "a replayed submission is one event");
  assert.ok(created.every((entry) => entry.valid), "every delivery is signed with the subscription secret");
  const first = created.find((entry) => entry.body.data.reportId === captured.id);
  assert.deepEqual(Object.keys(first.body).sort(), ["cursor", "data", "eventId", "name", "timestamp"]);
  assert.equal(first.body.name, "report.created");
  assert.equal(first.body.cursor, null);
  assert.equal(first.headers["webhook-id"], first.body.eventId);
  assert.equal(first.headers["content-type"], "application/json");
  assert.match(first.headers["x-mcp-subscription-id"], /^sub_/);
  assert.equal(first.body.timestamp, "2026-09-17T12:00:00.000Z");
  assert.deepEqual(first.body.data, { projectId: "project-a", siteId: "site-a", reportId: captured.id, reportUrl: `http://127.0.0.1:4320/?projectId=project-a&reportId=${captured.id}`, source: "website", status: "New", priority: "Normal" });
  const text = JSON.stringify(created);
  for (const secret of ["SECRET-DESCRIPTION", "Casey", "casey@example.test", "synthetic log", "token"]) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(created.find((entry) => entry.body.data.reportId === inbox.id).body.data.source, "inbox");
  assert.equal(created.find((entry) => entry.body.data.reportId === inbox.id).body.data.siteId, null);
  assert.equal(site.events().length, 0, "a site filter excludes other websites and inbox reports");
  assert.equal(other.events().length, 0, "other projects are not delivered");
  assert.equal(s.mail.length - mailBefore, 2, "only the two existing submission receipts were sent");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n - updatesBefore, 2);

  // Status changes: by a person, by this connection, and by FaultLine-like code paths.
  await s.request(project + "/reports/" + captured.id, { method: "PATCH", session: member, body: { version: 1, status: "Triaged" } });
  await s.request(project + "/reports/" + captured.id, { method: "PATCH", session: member, body: { version: 2, status: "Resolved" } });
  await s.tool(token, "close_report", { projectId: "project-a", reportId: inbox.id, version: 1 });
  await s.request(project + "/reports/" + captured.id, { method: "PATCH", session: member, body: { version: 3, priority: "High" } });
  await s.resumeEvents();
  const changes = status.events().map((entry) => entry.body.data);
  assert.deepEqual(changes.map((data) => [data.reportId, data.previousStatus, data.status, data.changedByThisConnection]), [
    [captured.id, "Triaged", "Resolved", false],
    [inbox.id, "New", "Closed", true],
  ], "the statuses filter drops Triaged; priority changes are not status changes");
  assert.equal(changes[0].reportVersion, 3);

  // A collaborator reopening their own report is a contributor reply; an internal reopen is not.
  const reopen = (session, id, version, requestId) => s.request(project + "/reports/" + id + "/reopen", { method: "POST", session, body: { version, reason: "PRIVATE-REASON", requestId } });
  assert.equal((await reopen(collaborator, captured.id, 4, "11111111-1111-4111-8111-111111111111")).status, 200);
  assert.equal((await reopen(member, inbox.id, 2, "22222222-2222-4222-8222-222222222222")).status, 200);
  await s.resumeEvents();
  const replied = replies.events();
  assert.equal(replied.length, 1);
  assert.deepEqual(Object.keys(replied[0].body.data).sort(), ["projectId", "replyId", "replyType", "reportId", "reportUrl", "siteId"]);
  assert.equal(replied[0].body.data.replyId, "11111111-1111-4111-8111-111111111111");
  assert.ok(!JSON.stringify(replied).includes("PRIVATE-REASON"));
  assert.equal(status.events().length, 2, "Reopened is filtered out of this subscription");
  // Recorded events are unique per change.
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_events WHERE name='report.contributor_replied'").get().n, 1);
});

test("deliveries retry with the same event ID and fresh signatures, stop on 410 and 413, and survive restarts", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-events-"));
  let answer = 500;
  const hook = await receiver(t, (entry) => (entry.body.type === "verification" ? 200 : answer)), secret = hook.secret();
  let s = await setup(t, { directory });
  const token = (await s.link("member-a")).access_token, collaborator = await s.login("collaborator-a");
  const sub = (await subscribe(s, token, "report.created", { projectId: "project-a" }, hook.url, secret)).result;
  await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "retry", description: "Retry" } });
  await s.resumeEvents();
  assert.equal(hook.events().length, 1);
  await s.resumeEvents();
  assert.equal(hook.events().length, 1, "backoff waits before retrying");
  s.advance(31000);
  await s.resumeEvents();
  const [a, b] = hook.events();
  assert.equal(b.headers["webhook-id"], a.headers["webhook-id"], "the event ID is kept across retries");
  assert.notEqual(b.headers["webhook-timestamp"], a.headers["webhook-timestamp"]);
  assert.notEqual(b.headers["webhook-signature"], a.headers["webhook-signature"]);
  assert.ok(a.valid && b.valid);

  // The subscription and its pending delivery survive a restart.
  const now = s.now();
  await s.close();
  s = await setup(t, { directory, now: now + 61000 });
  // Registered after both services so it runs once their databases are closed.
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  answer = 200;
  await s.resumeEvents();
  assert.equal(hook.events().length, 3);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_deliveries").get().n, 0);
  await s.resumeEvents();
  assert.equal(hook.events().length, 3, "a delivered event is not sent again");

  answer = 413;
  await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "too-big", description: "413" } });
  await s.resumeEvents();
  s.advance(3600000);
  await s.resumeEvents();
  assert.equal(hook.events().length, 4, "413 is not retried");

  // Other 4xx responses and redirects drop the event; 429 retries.
  for (const [code, sent] of [[404, 1], [302, 1], [429, 2]]) {
    answer = code;
    const before = hook.events().length;
    await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "status-" + code, description: String(code) } });
    await s.resumeEvents();
    answer = 200;
    s.advance(3600000);
    await s.resumeEvents();
    assert.equal(hook.events().length - before, sent, `${code} ${sent === 1 ? "is not" : "is"} retried`);
  }
  const afterPolicy = hook.events().length;

  answer = 410;
  await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "gone", description: "410" } });
  await s.resumeEvents();
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions WHERE id=?").get(sub.id).n, 0, "410 ends the subscription");
  answer = 200;
  await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "after-gone", description: "After" } });
  await s.resumeEvents();
  assert.equal(hook.events().length, afterPolicy + 1, "the 410 delivery arrived; nothing after it");
});

test("delivery rechecks access, expiry, and connection revocation, and an outage postpones instead of dropping", async (t) => {
  const s = await setup(t);
  const memberB = (await s.link("member-b")).access_token, memberA = await s.link("member-a");
  const collaborator = await s.login("collaborator-a"), member = await s.login("member-a");
  const forB = await receiver(t), forA = await receiver(t), expiring = await receiver(t);
  await subscribe(s, memberB, "report.created", { projectId: "project-a" }, forB.url, forB.secret());
  await subscribe(s, memberA.access_token, "report.created", { projectId: "project-a" }, forA.url, forA.secret());
  await subscribe(s, memberA.access_token, "report.status_changed", { projectId: "project-a" }, expiring.url, expiring.secret(), { ttlMs: 300000 });
  const create = (id) => s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: id, description: id } });

  await create("during-outage");
  const getAccess = s.adapter.getAccess;
  s.adapter.getAccess = async () => { throw new Error("Synthetic Odin outage"); };
  await s.resumeEvents();
  assert.equal(forA.events().length, 0, "nothing is delivered while access cannot be checked");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_deliveries").get().n, 2, "deliveries wait");
  s.adapter.getAccess = getAccess;
  s.advance(61000);
  await s.resumeEvents();
  assert.equal(forA.events().length, 1);
  assert.equal(forB.events().length, 1);

  s.adapter.memberships.set("member-b", []);
  await create("after-removal");
  await s.resumeEvents();
  assert.equal(forB.events().length, 1, "access removed in Odin stops delivery");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions WHERE url=?").get(forB.url).n, 0);
  assert.equal(forA.events().length, 2);

  s.advance(300001);
  const report = (await create("expired")).data.report;
  await s.request(project + "/reports/" + report.id, { method: "PATCH", session: member, body: { version: 1, status: "Triaged" } });
  await s.resumeEvents();
  assert.equal(expiring.events().length, 0, "expired subscriptions are not delivered");

  const connection = (await s.request("/api/assistant-connections", { session: member })).data.connections[0];
  await s.request("/api/assistant-connections/" + connection.id, { method: "DELETE", session: member });
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM mcp_subscriptions").get().n, 0, "disconnecting removes its subscriptions");
  await create("after-disconnect");
  await s.resumeEvents();
  assert.equal(forA.events().length, 3, "only the event before disconnecting arrived");
});
