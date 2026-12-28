import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DAY } from "../src/app.js";
import { setup, receiver, payload, pdf, png } from "./support.js";

const project = "/api/projects/project-a";
const faultlineConfig = { origin: "https://faultline.example.test", organizationId: "org_test", sourceId: "odin_test", token: "a".repeat(43) };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const file = (name, data) => ({ name, data });

async function start(t, options) {
  const s = await setup(t, options);
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "base", description: "Synthetic export failure", attachments: [file("original.pdf", pdf)] } })).data.report;
  const path = `${project}/reports/${report.id}`;
  const add = (body, session = reporter, target = path) => s.request(target + "/additions", { method: "POST", session, body });
  return { s, member, reporter, report, path, add };
}

test("the reporter adds text and files to their open report, and the team sees them with it", async (t) => {
  const { s, member, reporter, path, add } = await start(t);
  const before = (await s.request(path, { session: reporter })).data.report;
  assert.deepEqual(before.addInformation, { allowed: true });
  assert.deepEqual(before.additions, []);
  const added = await add({ requestId: uuid(1), text: "  It also fails on the second page.  ", attachments: [file("steps.pdf", pdf), file("after.png", png.slice(22))] });
  assert.equal(added.status, 200);
  const [addition] = added.data.report.additions;
  assert.equal(addition.text, "It also fails on the second page.");
  assert.deepEqual(addition.addedBy, { name: "Casey Lee" });
  assert.deepEqual(addition.attachments.map((item) => item.name), ["steps.pdf", "after.png"]);
  assert.deepEqual(added.data.report.attachments.map((item) => item.name), ["original.pdf"], "the original files are listed apart");
  assert.equal(added.data.report.version, before.version, "adding information is not a status edit");
  assert.equal((await add({ requestId: uuid(2), attachments: [file("only-file.pdf", pdf)] })).status, 200, "files alone are enough");
  assert.equal((await add({ requestId: uuid(3), text: "Text alone is enough too." })).status, 200);

  const seen = (await s.request(path, { session: member })).data.report;
  assert.equal(seen.additions.length, 3);
  assert.equal(seen.addInformation, undefined, "only the reporter is told whether they can add");
  const fileUrl = seen.additions[0].attachments[0].url;
  for (const session of [member, reporter]) assert.equal((await s.request(fileUrl, { session })).status, 200, "both can open the added files");
  assert.equal((await s.request(fileUrl, { session: await s.login("collaborator-b") })).status, 404);
});

test("an addition takes a file larger than the earlier 10 MB limit, up to 25 MB in all", async (t) => {
  const { s, member, path, add } = await start(t);
  // About the size of a year's exported 1095-C forms that did not fit before.
  const large = Buffer.alloc(13_609 * 1024, 1); large.write("%PDF-1.7");
  const added = await add({ requestId: uuid(1), text: "The 2025 forms.", attachments: [file("2025-1095c.pdf", large.toString("base64"))] });
  assert.equal(added.status, 200);
  const [stored] = added.data.report.additions[0].attachments;
  assert.equal(stored.size, large.length);
  const download = await s.request(stored.url, { session: member });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.response.arrayBuffer()), large);
  const half = Buffer.alloc(12.5 * 1024 * 1024, 1); half.write("%PDF-1.7");
  const over = await add({ requestId: uuid(2), attachments: [file("a.pdf", half.toString("base64")), file("b.pdf", half.toString("base64"))] });
  assert.equal(over.status, 400);
  assert.equal(over.data.error.message, "Attachments must be smaller than 25 MB combined.");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_additions").get().n, 1);
});

test("additions are validated, idempotent, and limited to the reporter", async (t) => {
  const { s, member, path, add, reporter, report } = await start(t);
  for (const body of [
    { requestId: "not-a-uuid", text: "x" },
    { requestId: uuid(1) },
    { requestId: uuid(1), text: "   " },
    { requestId: uuid(1), text: 5 },
    { requestId: uuid(1), text: "x".repeat(10001) },
    { requestId: uuid(1), text: "x", attachments: [file("run.exe", pdf)] },
    { requestId: uuid(1), text: "x", attachments: "nope" },
  ]) assert.equal((await add(body)).status, 400, JSON.stringify(body).slice(0, 60));
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_additions").get().n, 0, "nothing is stored for a rejected request");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM attachments").get().n, 1);

  const body = { requestId: uuid(9), text: "Retried", attachments: [file("retry.pdf", pdf)] };
  assert.equal((await add(body)).status, 200);
  assert.equal((await add(body)).data.report.additions.length, 1, "a retried request adds once");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM attachments").get().n, 2);
  const other = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "other", description: "Other" } })).data.report;
  assert.equal((await add(body, reporter, `${project}/reports/${other.id}`)).data.error.code, "ADDITION_CONFLICT");

  const denied = await add({ requestId: uuid(10), text: "Member" }, member);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, "NOT_REPORTER");
  assert.equal((await add({ requestId: uuid(11), text: "Other collaborator" }, await s.login("collaborator-b"))).status, 404);
  assert.equal((await add({ requestId: uuid(12), text: "Outsider" }, await s.login("outsider"))).status, 403);
  assert.equal((await add({ requestId: uuid(13), text: "No CSRF" }, { ...reporter, csrf: "wrong" })).status, 403);
  const widget = await s.widget(reporter);
  const fromWidget = await s.request(path + "/additions", { method: "POST", headers: widget, body: { requestId: uuid(14), text: "Widget" } });
  assert.equal(fromWidget.status, 403, "the website's reporter token cannot add information");
  assert.ok(["ORIGIN_DENIED", "TOKEN_SCOPE"].includes(fromWidget.data.error.code));
  // An internal member who reported a bug can add to it too.
  const own = (await s.request(project + "/dashboard-reports", { method: "POST", session: member, body: { clientReportId: "member-own", description: "Member's own" } })).data.report;
  assert.equal((await add({ requestId: uuid(15), text: "Member reporter" }, member, `${project}/reports/${own.id}`)).status, 200);

  const seed = s.store.db.prepare("INSERT INTO report_additions(id,report_id,created,data) VALUES(?,?,0,?)");
  for (let n = 0; n < 49; n++) seed.run("seeded-" + n, report.id, JSON.stringify({ text: "x", author: { name: "Casey Lee" } }));
  assert.deepEqual((await s.request(path, { session: reporter })).data.report.addInformation, { allowed: false, reason: "limit" });
  assert.equal((await add({ requestId: uuid(16), text: "Fifty-first" })).data.error.code, "ADDITION_LIMIT");
});

test("the reporter can add while and after the report is sent to FaultLine, and after it is resolved", async (t) => {
  let hold, sends = [];
  const { s, member, reporter, report, path, add } = await start(t, {
    faultlineFetch: async (url, init) => {
      if (init.method === "GET") {
        if (url.pathname.endsWith("/resolution")) return Response.json({ reportId: url.pathname.split("/").at(-2), incidentId: "inc_x", merged: false });
        return Response.json({ ...s.adapter.projectReference("project-a"), reporterOrigin: "http://127.0.0.1:4320", repositorySlug: "acme/site" });
      }
      const sent = JSON.parse(init.body);
      sends.push(sent);
      if (hold) await hold;
      return Response.json({ incidentId: "inc_" + sent.reportId });
    },
  });
  await s.request(project + "/faultline", { method: "PUT", session: member, body: faultlineConfig });
  assert.equal((await add({ requestId: uuid(1), text: "Before sending", attachments: [file("added.pdf", pdf)] })).status, 200);

  // While FaultLine is receiving the report, the reporter can still add.
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  const sending = s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  while (!sends.length) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await add({ requestId: uuid(2), text: "During sending" })).status, 200);
  release();
  assert.equal((await sending).status, 200);
  assert.deepEqual(sends[0].evidence.attachments.map((item) => item.filename), ["original.pdf"], "additions stay in Bug Reporter for now");
  assert.ok(!JSON.stringify(sends[0]).includes("Before sending"));

  const detail = (await s.request(path, { session: reporter })).data.report;
  assert.deepEqual(detail.addInformation, { allowed: true });
  assert.equal(detail.faultline, undefined, "the reporter is not shown FaultLine details");
  assert.equal((await add({ requestId: uuid(3), text: "After sending" })).status, 200);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_additions").get().n, 3);
  assert.equal(sends.length, 1, "an addition does not send anything more to FaultLine");

  // A resolved report takes additions without reopening, and can still be reopened.
  const current = (await s.request(path, { session: member })).data.report;
  await s.request(path, { method: "PATCH", session: member, body: { version: current.version, status: "Resolved" } });
  const resolved = (await s.request(path, { session: reporter })).data.report;
  assert.deepEqual(resolved.addInformation, { allowed: true });
  const afterResolved = await add({ requestId: uuid(4), text: "Confirmed fixed", attachments: [file("fixed.pdf", pdf)] });
  assert.equal(afterResolved.status, 200);
  assert.equal(afterResolved.data.report.status, "Resolved");
  assert.equal(afterResolved.data.report.version, resolved.version, "adding information does not reopen the report");
  const reopened = await s.request(path + "/reopen", { method: "POST", session: reporter, body: { requestId: uuid(5), version: resolved.version, reason: "Broken again" } });
  assert.equal(reopened.status, 200);
  assert.equal((await s.request(path + "/faultline/reopenings", { method: "POST", session: member, body: {} })).status, 200);
  await s.resumeFaultline();
  assert.ok(JSON.stringify(sends).includes("Broken again"), "the reopening reached FaultLine once a member chose to reopen the incident");
  assert.ok(!JSON.stringify(sends).includes("Confirmed fixed") && !JSON.stringify(sends).includes("fixed.pdf"), "a reopening sends only its own reason and files");
});

test("added files are not uploaded to the Odin ticket and are deleted with the report", async (t) => {
  const { s, member, path, add, report } = await start(t, { odinTicketSync: true });
  await add({ requestId: uuid(1), text: "Synced?", attachments: [file("added.pdf", pdf)] });
  await s.resumeOdin();
  const uploaded = s.adapter.tickets.calls.filter(([kind]) => kind === "file").map(([, , name]) => name);
  assert.deepEqual(uploaded, ["bug-reporter-1-original.pdf"]);
  assert.ok(!s.adapter.tickets.calls.some(([kind, , body]) => kind === "comment" && String(body).includes("Synced?")));

  const ids = s.store.db.prepare("SELECT id FROM attachments WHERE report_id=?").all(report.id).map((row) => row.id);
  const current = (await s.request(path, { session: member })).data.report;
  await s.request(path, { method: "PATCH", session: member, body: { version: current.version, status: "Closed" } });
  s.advance(91 * DAY);
  s.runRetention();
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_additions").get().n, 0);
  for (const id of ids) assert.equal(existsSync(join(s.directory, "attachments", id)), false);
});

test("a collaborator's addition is a contributor reply event with no content, and assistants can read it", async (t) => {
  const { s, reporter, member, report, add } = await start(t);
  const token = (await s.link("member-a")).access_token, hook = await receiver(t);
  assert.ok((await s.rpc(token, "events/subscribe", { name: "report.contributor_replied", arguments: { projectId: "project-a" }, delivery: { mode: "webhook", url: hook.url, secret: hook.secret() } })).result);
  await add({ requestId: uuid(1), text: "PRIVATE-ADDITION", attachments: [file("added.pdf", pdf)] });
  const own = (await s.request(project + "/dashboard-reports", { method: "POST", session: member, body: { clientReportId: "own", description: "Member's" } })).data.report;
  await add({ requestId: uuid(2), text: "Internal reporter" }, member, `${project}/reports/${own.id}`);
  await s.resumeEvents();
  const events = hook.events();
  assert.equal(events.length, 1, "internal members' additions are not contributor replies");
  assert.ok(events[0].valid);
  assert.deepEqual(events[0].body.data, { projectId: "project-a", siteId: null, reportId: report.id, reportUrl: `http://127.0.0.1:4320/?projectId=project-a&reportId=${report.id}`, replyId: uuid(1), replyType: "information_added" });
  const detail = (await s.tool(token, "get_report", { projectId: "project-a", reportId: report.id })).structuredContent.report;
  assert.equal(detail.additions[0].text, "PRIVATE-ADDITION");
  const fileId = detail.additions[0].attachments[0].id;
  assert.deepEqual(Object.keys(detail.additions[0].attachments[0]).sort(), ["document", "id", "mediaType", "name", "size"]);
  assert.deepEqual(detail.additions[0].attachments[0].document, { status: "pending", format: "pdf" });
  const fetched = await s.tool(token, "get_report_attachment", { projectId: "project-a", reportId: report.id, attachmentId: fileId });
  assert.equal(fetched.content[1].resource.blob, pdf);
  assert.equal((await s.request(`${project}/reports/${report.id}`, { session: reporter })).data.report.additions.length, 1);
});

test("website reports accept additions the same way", async (t) => {
  const { s, reporter } = await start(t);
  const widget = await s.widget(reporter);
  const captured = (await s.request(project + "/reports", { method: "POST", headers: widget, body: payload("captured") })).data.report;
  const result = await s.request(`${project}/reports/${captured.id}/additions`, { method: "POST", session: reporter, body: { requestId: uuid(1), text: "Seen again on checkout" } });
  assert.equal(result.status, 200);
  assert.equal(result.data.report.additions.length, 1);
  assert.equal(result.data.report.imageUrl !== undefined, true);
});
