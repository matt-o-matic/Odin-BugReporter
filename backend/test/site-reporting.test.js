import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createProjectRegistry } from "../src/projects.js";
import { setup, payload } from "./support.js";

const project = "/api/projects/project-a", toggle = project + "/sites/site-a/reporting";
const status = (s, origin = "http://127.0.0.1:4322", siteId = "site-a") =>
  s.request("/api/widget/status?" + new URLSearchParams({ projectId: "project-a", siteId }), { headers: { Origin: origin } });

test("only internal project members turn website reporting on or off, with a strict body", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), collaborator = await s.login("collaborator-a"), outsider = await s.login("outsider");
  for (const session of [collaborator, outsider])
    assert.equal((await s.request(toggle, { method: "PUT", session, body: { enabled: false } })).status, 403);
  assert.equal((await s.request("/api/projects/project-b/sites/site-b/reporting", { method: "PUT", session: await s.login("member-b"), body: { enabled: false } })).status, 403);
  assert.equal((await s.request(toggle, { method: "PUT", body: { enabled: false } })).status, 401);
  assert.equal((await s.request(toggle, { method: "PUT", session: { ...member, csrf: "wrong" }, body: { enabled: false } })).status, 403, "CSRF still applies");
  for (const body of [{ enabled: "false" }, {}, { enabled: false, origin: "https://x.example" }])
    assert.equal((await s.request(toggle, { method: "PUT", session: member, body })).status, 400);
  assert.equal((await s.request(project + "/sites/missing/reporting", { method: "PUT", session: member, body: { enabled: false } })).status, 404);
  const off = await s.request(toggle, { method: "PUT", session: member, body: { enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(off.data.project.sites.find((site) => site.id === "site-a").reportingEnabled, false);
  assert.equal(off.data.project.sites.find((site) => site.id === "site-framework").reportingEnabled, true, "other websites are unaffected");
  const session = await s.request("/api/session", { session: member });
  assert.equal(session.data.projects.find((p) => p.id === "project-a").sites.find((site) => site.id === "site-a").reportingEnabled, false);
  // Editing the website's addresses keeps reporting off.
  await s.request(project + "/sites/site-a", { method: "PUT", session: member, body: { origin: "http://127.0.0.1:4322", aliases: ["http://localhost:4322"] } });
  assert.equal((await status(s)).data.reportingEnabled, false);
});

test("only internal project members rename a project, and everyone sees the new name", async (t) => {
  const s = await setup(t), rename = project + "/name";
  const member = await s.login("member-a"), collaborator = await s.login("collaborator-a"), outsider = await s.login("outsider");
  for (const session of [collaborator, outsider])
    assert.equal((await s.request(rename, { method: "PUT", session, body: { name: "Taken over" } })).status, 403);
  assert.equal((await s.request(rename, { method: "PUT", body: { name: "No session" } })).status, 401);
  assert.equal((await s.request(rename, { method: "PUT", session: { ...member, csrf: "wrong" }, body: { name: "No CSRF" } })).status, 403);
  for (const body of [{}, { name: 5 }, { name: "  " }, { name: "x".repeat(201) }, { name: "Valid", id: "other" }])
    assert.equal((await s.request(rename, { method: "PUT", session: member, body })).status, 400);
  const renamed = await s.request(rename, { method: "PUT", session: member, body: { name: " Reporter Portal " } });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.data.project.id, "project-a");
  assert.equal(renamed.data.project.name, "Reporter Portal");
  for (const session of [member, collaborator])
    assert.equal((await s.request("/api/session", { session })).data.projects.find((p) => p.id === "project-a").name, "Reporter Portal");
  assert.deepEqual((await status(s)).data, { reportingEnabled: true, contentEditing: false }, "the installed snippet keeps working");
});

test("the installed script's status check follows the setting and reveals nothing for other origins", async (t) => {
  const s = await setup(t), member = await s.login("member-a");
  assert.deepEqual((await status(s)).data, { reportingEnabled: true, contentEditing: false });
  assert.equal((await status(s)).response.headers.get("access-control-allow-origin"), "http://127.0.0.1:4322");
  assert.equal((await status(s)).response.headers.get("cache-control"), "no-store", "pages never see a cached answer");
  assert.deepEqual((await status(s, "http://localhost:4322")).data, { reportingEnabled: true, contentEditing: false }, "additional addresses share the setting");
  assert.deepEqual((await status(s, "http://localhost:4323")).data, { reportingEnabled: false, contentEditing: false }, "another configured website's origin is not this site");
  assert.equal((await status(s, "https://unknown.example")).status, 403, "unconfigured origins are refused");
  assert.deepEqual((await status(s, "http://127.0.0.1:4322", "missing")).data, { reportingEnabled: false, contentEditing: false });
  assert.deepEqual((await s.request("/api/widget/status?projectId=project-a&siteId=site-a")).data, { reportingEnabled: false, contentEditing: false }, "no origin, no icon");
  await s.request(toggle, { method: "PUT", session: member, body: { enabled: false } });
  assert.deepEqual((await status(s)).data, { reportingEnabled: false, contentEditing: false });
  assert.deepEqual((await status(s, "http://localhost:4322")).data, { reportingEnabled: false, contentEditing: false });
  await s.request(toggle, { method: "PUT", session: member, body: { enabled: true } });
  assert.deepEqual((await status(s)).data, { reportingEnabled: true, contentEditing: false }, "turning it back on needs no change to the website");
});

test("turning reporting off refuses new connections and reports, keeps existing reports, and resumes without reconnecting", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), collaborator = await s.login("collaborator-a");
  const connected = await s.widget(collaborator);
  const stored = await s.request(project + "/reports", { method: "POST", headers: connected, body: payload("before-off") });
  assert.equal(stored.status, 201);
  const inbox = await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "inbox", description: "Inbox report" } });
  assert.equal(inbox.status, 201);
  const mailBefore = s.mail.length;
  await s.request(toggle, { method: "PUT", session: member, body: { enabled: false } });

  const binding = { projectId: "project-a", siteId: "site-a", origin: "http://127.0.0.1:4322", nonce: "off" };
  const authorize = await s.request("/api/widget/authorize", { method: "POST", session: collaborator, body: binding });
  assert.equal(authorize.status, 409);
  assert.equal(authorize.data.error.code, "REPORTING_DISABLED");
  const activity = await s.request("/api/widget/activity", { method: "POST", headers: connected, body: { activity: "enable" } });
  assert.equal(activity.data.error.code, "REPORTING_DISABLED");
  assert.equal(activity.status, 409, "not 401/403, so the page keeps its connection for later");
  const refused = await s.request(project + "/reports", { method: "POST", headers: connected, body: payload("while-off") });
  assert.equal(refused.data.error.code, "REPORTING_DISABLED");
  assert.equal((await s.request(project + "/reports", { method: "POST", session: member, body: payload("session-while-off") })).data.error.code, "REPORTING_DISABLED", "sessions cannot bypass the setting");
  const replay = await s.request(project + "/reports", { method: "POST", headers: connected, body: payload("before-off") });
  assert.equal(replay.status, 200, "a stored report still acknowledges its retry");
  assert.equal(replay.data.replayed, true);
  assert.equal((await s.request("/api/widget/session", { headers: connected })).status, 200, "the connection is kept");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM reports").get().n, 2);
  assert.equal(s.mail.length, mailBefore, "the setting sends no email");

  // Existing reports remain available to members and to their reporter, and stay editable.
  const detail = await s.request(project + "/reports/" + stored.data.report.id, { session: member });
  assert.equal(detail.status, 200);
  assert.equal((await s.request(project + "/reports/" + stored.data.report.id, { session: collaborator })).status, 200);
  assert.equal((await s.request(project + "/reports/" + stored.data.report.id + "/image", { session: collaborator })).status, 200);
  assert.equal((await s.request(project + "/reports?status=New", { session: member })).data.total, 2);
  assert.equal((await s.request(project + "/reports/" + stored.data.report.id, { method: "PATCH", session: member, body: { version: 1, priority: "High" } })).status, 200);
  assert.equal((await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "inbox-2", description: "Inbox reports have no website" } })).status, 201);

  await s.request(toggle, { method: "PUT", session: member, body: { enabled: true } });
  assert.equal((await s.request("/api/widget/activity", { method: "POST", headers: connected, body: { activity: "enable" } })).status, 200);
  assert.equal((await s.request(project + "/reports", { method: "POST", headers: connected, body: payload("after-on") })).status, 201, "the same connection reports again");
  assert.equal((await s.request("/api/widget/authorize", { method: "POST", session: collaborator, body: binding })).status, 200);
});

test("the reporting setting is stored with the website, survives reopening, and older databases default to on", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-site-")), file = join(directory, "reporter.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A database from before this setting existed.
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, odin_tenant_id TEXT NOT NULL, odin_project_id TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(odin_tenant_id,odin_project_id));
    CREATE TABLE sites (project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, id TEXT NOT NULL, origin TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL, PRIMARY KEY(project,id));
    INSERT INTO projects VALUES('p','P','t','o',0); INSERT INTO sites VALUES('p','prod','https://a.example','[]',0),('p','stage','https://b.example','[]',1);`);
  old.close();
  const db = new DatabaseSync(file), registry = createProjectRegistry({ db });
  assert.deepEqual(registry.get("p").sites.map((site) => site.reportingEnabled), [true, true]);
  assert.equal(registry.setSiteReporting("p", "missing", false), null);
  registry.setSiteReporting("p", "prod", false);
  db.close();
  const again = new DatabaseSync(file), reopened = createProjectRegistry({ db: again });
  assert.deepEqual(reopened.get("p").sites.map((site) => [site.id, site.reportingEnabled]), [["prod", false], ["stage", true]]);
  again.close();
});
