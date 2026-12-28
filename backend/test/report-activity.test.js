import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setup } from "./support.js";
import { plainExcerpt } from "../src/report-activity.js";

const project = "/api/projects/project-a";
const list = async (s, session, query = "") => (await s.request(project + "/reports?" + query, { session })).data;
const byId = (data) => Object.fromEntries(data.reports.map((report) => [report.id, report]));

test("the inbox flags new reporter activity per person until they open the report", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), other = await s.login("member-b"), reporter = await s.login("collaborator-a");
  const create = async (id) => (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: id, description: "Synthetic " + id } })).data.report;
  const first = await create("first");
  s.advance(1000);
  const second = await create("second");
  s.advance(1000);

  let data = await list(s, member);
  assert.equal(data.attentionTotal, 2);
  assert.deepEqual([byId(data)[first.id].attention, byId(data)[second.id].attention], ["report", "report"]);
  assert.equal(byId(data)[first.id].messageCount, 0, "the receipt is not a message");
  assert.equal(byId(data)[first.id].latestMessage, null);

  await s.request(project + "/reports/" + first.id, { session: member });
  data = await list(s, member);
  assert.equal(byId(data)[first.id].attention, null, "opening the report clears it");
  assert.equal(data.attentionTotal, 1);
  assert.equal((await list(s, other)).attentionTotal, 2, "each person has their own flags");

  await s.request(project + "/reports/" + second.id, { session: member });
  s.advance(1000);
  const added = await s.request(project + "/reports/" + first.id + "/additions", { method: "POST", session: reporter, body: { requestId: randomUUID(), text: "It also fails on **mobile**. See [the log](https://example.test)." } });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  data = await list(s, member);
  const flagged = byId(data)[first.id];
  assert.equal(flagged.attention, "addition");
  assert.equal(flagged.messageCount, 1);
  assert.deepEqual(flagged.latestMessage, { kind: "addition", authorName: "Casey Lee", excerpt: "It also fails on mobile. See the log.", createdAt: new Date(s.now()).toISOString() });
  assert.equal(flagged.lastActivityAt, new Date(s.now()).toISOString());
  assert.equal(data.reports[0].id, first.id, "new activity leads the default list");

  // Team activity never marks a report new.
  await s.request(project + "/reports/" + first.id, { session: member });
  s.advance(1000);
  await s.request(project + "/reports/" + first.id + "/comments", { method: "POST", session: other, body: { body: "Internal synthetic note" } });
  s.advance(1000);
  let version = (await s.request(project + "/reports/" + first.id, { session: other })).data.report.version;
  await s.request(project + "/reports/" + first.id + "/updates", { method: "POST", session: other, body: { requestId: randomUUID(), version, comment: "We are looking into it." } });
  data = await list(s, member);
  assert.equal(byId(data)[first.id].attention, null);
  assert.equal(byId(data)[first.id].messageCount, 3);
  assert.equal(byId(data)[first.id].latestMessage.excerpt, "We are looking into it.");
  assert.equal(byId(data)[first.id].lastActivityAt, new Date(s.now()).toISOString());

  // Reporters never see internal comments in counts or previews.
  const own = byId(await list(s, reporter))[first.id];
  assert.equal(own.messageCount, 2);
  assert.equal(own.attention, null);
  assert.equal((await list(s, reporter)).attentionTotal, 0);
  s.advance(1000);
  await s.request(project + "/reports/" + first.id + "/comments", { method: "POST", session: other, body: { body: "Second internal note" } });
  assert.equal(byId(await list(s, reporter))[first.id].latestMessage.excerpt, "We are looking into it.");
  assert.equal(byId(await list(s, member))[first.id].latestMessage.excerpt, "Second internal note");

  // A reopening by the reporter is new; one by the viewer is not.
  version = (await s.request(project + "/reports/" + first.id, { session: member })).data.report.version;
  await s.request(project + "/reports/" + first.id, { method: "PATCH", session: member, body: { version, status: "Resolved" } });
  s.advance(1000);
  const reopened = await s.request(project + "/reports/" + first.id + "/reopen", { method: "POST", session: reporter, body: { requestId: randomUUID(), version: version + 1, reason: "Still broken" } });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.data));
  data = await list(s, member);
  assert.deepEqual([byId(data)[first.id].attention, byId(data)[first.id].reopenCount], ["reopening", 1]);
  await s.request(project + "/reports/" + first.id, { session: member });
  version = (await s.request(project + "/reports/" + first.id, { session: member })).data.report.version;
  await s.request(project + "/reports/" + first.id, { method: "PATCH", session: member, body: { version, status: "Closed" } });
  s.advance(1000);
  await s.request(project + "/reports/" + first.id + "/reopen", { method: "POST", session: member, body: { requestId: randomUUID(), version: version + 1, reason: "Reopened by the team" } });
  data = await list(s, member);
  assert.deepEqual([byId(data)[first.id].attention, byId(data)[first.id].reopenCount], [null, 2]);
  assert.equal(byId(await list(s, other))[first.id].attention, "reopening");

  // Filters apply to the count of new activity.
  assert.equal((await list(s, other, "status=New")).attentionTotal, 1);
});

test("assistant reads never mark activity seen; an explicit acknowledgement marks exactly what was shown", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), other = await s.login("member-b"), reporter = await s.login("collaborator-a");
  const create = async (id) => (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: id, description: "Synthetic " + id } })).data.report;
  const report = await create("mcp");
  s.advance(500);
  const quiet = await create("quiet");
  s.advance(1000);
  await s.request(project + "/reports/" + quiet.id, { session: member });
  const token = (await s.link("member-a")).access_token, args = { projectId: "project-a", reportId: report.id };

  // Targeted reads and sweeps report new activity without changing it or the documented order.
  const read = (await s.tool(token, "get_report", args)).structuredContent.report.newActivity;
  assert.deepEqual(read, { kind: "report", through: report.createdAt });
  const swept = (await s.tool(token, "list_reports", { projectId: "project-a" })).structuredContent;
  assert.deepEqual(swept.reports.map((item) => item.id), [quiet.id, report.id], "newest first, without new activity pinned");
  assert.deepEqual(swept.reports.map((item) => item.newActivity?.kind ?? null), [null, "report"]);
  const onlyNew = (await s.tool(token, "list_reports", { projectId: "project-a", newActivity: true })).structuredContent;
  assert.deepEqual([onlyNew.reports.map((item) => item.id), onlyNew.total], [[report.id], 1]);
  assert.equal(byId(await list(s, member))[report.id].attention, "report", "retrieval alone marks nothing seen");

  // Activity stored after the read stays new when the earlier read is acknowledged.
  s.advance(1000);
  await s.request(project + "/reports/" + report.id + "/additions", { method: "POST", session: reporter, body: { requestId: randomUUID(), text: "Arrived while the assistant was answering" } });
  const before = { mail: s.mail.length, updates: s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n, version: (await s.request(project + "/reports/" + report.id, { session: reporter })).data.report.version };
  const acknowledged = (await s.tool(token, "acknowledge_report_activity", { ...args, through: read.through })).structuredContent;
  assert.deepEqual(acknowledged.newActivity, { kind: "addition", through: new Date(s.now()).toISOString() });
  assert.equal(byId(await list(s, member))[report.id].attention, "addition");
  assert.equal(byId(await list(s, other))[report.id].attention, "addition", "only the linked person's activity is acknowledged");
  await s.tool(token, "acknowledge_report_activity", { ...args, through: acknowledged.newActivity.through });
  assert.equal(byId(await list(s, member))[report.id].attention, null);
  assert.equal(byId(await list(s, other))[report.id].attention, "addition");
  assert.equal(s.mail.length, before.mail, "acknowledging sends no email");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n, before.updates);
  assert.equal((await s.request(project + "/reports/" + report.id, { session: reporter })).data.report.version, before.version, "the report itself is unchanged");

  // Only the time of real new-activity candidates on that report is accepted, and never moves backwards.
  s.advance(1000);
  await s.request(project + "/reports/" + report.id + "/additions", { method: "POST", session: reporter, body: { requestId: randomUUID(), text: "Later" } });
  const later = new Date(s.now()).toISOString();
  for (const through of [new Date(s.now() + 60000).toISOString(), new Date(s.now() - 1).toISOString(), quiet.createdAt])
    assert.equal((await s.tool(token, "acknowledge_report_activity", { ...args, through })).structuredContent.error.code, "ACTIVITY_NOT_FOUND", through);
  assert.equal((await s.tool(token, "acknowledge_report_activity", { ...args, through: "2026-09-17" })).structuredContent.error.code, "INVALID_ACKNOWLEDGEMENT");
  assert.equal((await s.tool(token, "acknowledge_report_activity", { ...args, through: read.through })).structuredContent.newActivity.through, later, "an old acknowledgement clears nothing new");
  assert.equal(byId(await list(s, member))[report.id].attention, "addition");
  const denied = await s.request(project + "/reports/" + report.id + "/seen", { method: "POST", session: reporter, body: { through: later } });
  assert.equal(denied.status, 403, "reporters have no new-activity state to acknowledge");
  assert.equal((await s.request(project + "/reports?attention=new", { session: reporter })).status, 400);
});

test("activity written in the same millisecond as a read is never swallowed by acknowledging or opening that read", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), other = await s.login("member-b"), reporter = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "race", description: "Synthetic race" } })).data.report;
  const path = project + "/reports/" + report.id, args = { projectId: "project-a", reportId: report.id };
  const add = async (text) => assert.equal((await s.request(path + "/additions", { method: "POST", session: reporter, body: { requestId: randomUUID(), text } })).status, 200);
  const token = (await s.link("member-a")).access_token;
  const ack = async (through, session = null) => session
    ? s.request(path + "/seen", { method: "POST", session, body: { through } })
    : (await s.tool(token, "acknowledge_report_activity", { ...args, through })).structuredContent;
  s.advance(1000);
  const t1 = s.now();
  await add("First");
  const read = (await s.tool(token, "get_report", args)).structuredContent.report.newActivity;
  assert.deepEqual(read, { kind: "addition", through: new Date(t1).toISOString() });

  // The clock has not moved: the next reply is stored just after what the read saw.
  await add("Second, same millisecond");
  const acknowledged = await ack(read.through);
  assert.deepEqual(acknowledged.newActivity, { kind: "addition", through: new Date(t1 + 1).toISOString() });
  assert.equal(byId(await list(s, member))[report.id].attention, "addition");

  // Opening in the inbox has the same boundary.
  await s.request(path, { session: other });
  assert.equal(byId(await list(s, other))[report.id].attention, null);
  await add("Third, still the same millisecond");
  assert.deepEqual([byId(await list(s, other))[report.id].attention, byId(await list(s, other))[report.id].attentionThrough], ["addition", new Date(t1 + 2).toISOString()]);

  // Repeated and out-of-date acknowledgements change nothing and never move the marker back.
  const latestThrough = new Date(t1 + 2).toISOString();
  assert.equal((await ack(latestThrough)).newActivity, null);
  assert.equal((await ack(latestThrough)).newActivity, null, "acknowledging twice is harmless");
  assert.equal((await ack(read.through)).newActivity, null, "an older acknowledgement does not reopen anything");
  await add("Fourth");
  assert.equal((await ack(read.through)).newActivity.through, new Date(t1 + 3).toISOString(), "nor does it clear anything newer");

  // A clock that steps back still stores later activity after earlier activity.
  s.advance(-60000);
  await add("Fifth, after the clock stepped back");
  assert.equal(byId(await list(s, member))[report.id].attentionThrough, new Date(t1 + 4).toISOString());

  // Each person's state is their own, and their own activity is never theirs to acknowledge.
  s.advance(120000);
  await ack(new Date(t1 + 4).toISOString());
  let version = (await s.request(path, { session: reporter })).data.report.version;
  await s.request(path, { method: "PATCH", session: member, body: { version, status: "Resolved" } });
  await s.request(path + "/reopen", { method: "POST", session: member, body: { requestId: randomUUID(), version: version + 1, reason: "Reopened by Alex" } });
  const reopenedAt = byId(await list(s, other))[report.id].attentionThrough;
  assert.equal(byId(await list(s, other))[report.id].attention, "reopening");
  assert.equal(byId(await list(s, member))[report.id].attention, null, "your own reopening is not new to you");
  assert.equal((await ack(reopenedAt)).error.code, "ACTIVITY_NOT_FOUND", "nor can you acknowledge it");
  assert.equal(byId(await list(s, other))[report.id].attention, "reopening", "and someone else's acknowledgement leaves it new for them");
  const theirs = await ack(reopenedAt, other);
  assert.equal(theirs.status, 200);
  assert.equal(theirs.data.newActivity, null);
  assert.equal(byId(await list(s, member))[report.id].attention, null);
});

test("review follow-ups: HEAD marks nothing seen, equal-time previews pick the latest, writes do not claim new activity", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "follow-up", description: "Synthetic follow-up" } })).data.report;
  const path = project + "/reports/" + report.id;
  assert.equal((await fetch(s.base + path, { method: "HEAD", headers: { Cookie: member.cookie } })).status, 200);
  assert.equal(byId(await list(s, member))[report.id].attention, "report", "HEAD shows nothing, so it marks nothing seen");

  // Same clock, so both comments share a time.
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Earlier note" } });
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Later note" } });
  assert.equal(byId(await list(s, member))[report.id].latestMessage.excerpt, "Later note");

  const token = (await s.link("member-a")).access_token;
  const updated = (await s.tool(token, "update_report", { projectId: "project-a", reportId: report.id, version: report.version, priority: "High" })).structuredContent.report;
  assert.equal("newActivity" in updated, false, "a write result does not say whether anything is new");
  assert.equal((await s.tool(token, "get_report", { projectId: "project-a", reportId: report.id })).structuredContent.report.newActivity.kind, "report");
});

test("an emailed reply counts as new from when it was stored, not when it was sent", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "mail", description: "Synthetic emailed reply" } })).data.report;
  s.advance(60000);
  await s.request(project + "/reports/" + report.id, { session: member });
  s.advance(60000);
  const author = { id: "collaborator-a", kind: "collaborator", name: "Casey Lee" };
  // Sent before the member looked, imported after: the email poller's created and recorded times.
  s.store.db.prepare("INSERT INTO report_additions(id,report_id,created,data) VALUES(?,?,?,?)")
    .run(randomUUID(), report.id, s.now() - 90000, JSON.stringify({ text: "Sent earlier by email", author, source: "email", recorded: s.now() }));
  const row = byId(await list(s, member))[report.id];
  assert.equal(row.attention, "addition");
  assert.equal(row.latestMessage.createdAt, new Date(s.now() - 90000).toISOString(), "the preview keeps the sent time");
});

test("listing sorts by activity, messages, reopens, status, and priority across pages", async (t) => {
  const s = await setup(t);
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a");
  const ids = [];
  for (const [index, messages] of [2, 0, 1].entries()) {
    const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "sort-" + index, description: "Synthetic sort " + index } })).data.report;
    ids.push(report.id);
    s.advance(1000);
    for (let n = 0; n < messages; n++) {
      await s.request(project + "/reports/" + report.id + "/comments", { method: "POST", session: member, body: { body: "Note " + n } });
      s.advance(1000);
    }
  }
  const pages = async (query) => {
    const order = [];
    for (let offset = 0; offset < 3; offset++) order.push((await list(s, member, `${query}&limit=1&offset=${offset}`)).reports[0].id);
    return order;
  };
  assert.deepEqual(await pages("sort=messages&direction=descending"), [ids[0], ids[2], ids[1]]);
  assert.deepEqual(await pages("sort=messages&direction=ascending"), [ids[1], ids[2], ids[0]]);
  // Report 0's last note came before report 1 was created; report 2's note is the latest.
  assert.deepEqual(await pages("sort=activity&direction=descending"), [ids[2], ids[1], ids[0]]);
  assert.deepEqual(await pages("sort=created&direction=ascending"), [ids[0], ids[1], ids[2]]);

  const version = (await s.request(project + "/reports/" + ids[1], { session: member })).data.report.version;
  await s.request(project + "/reports/" + ids[1], { method: "PATCH", session: member, body: { version, status: "Resolved", priority: "Urgent" } });
  await s.request(project + "/reports/" + ids[1] + "/reopen", { method: "POST", session: member, body: { requestId: randomUUID(), version: version + 1, reason: "Back" } });
  assert.deepEqual((await pages("sort=reopens&direction=descending")).slice(0, 1), [ids[1]]);
  assert.deepEqual((await pages("sort=priority&direction=descending")).slice(0, 1), [ids[1]]);
  assert.deepEqual((await pages("sort=status&direction=descending")).slice(0, 1), [ids[1]], "Reopened sorts after New");
  assert.equal((await list(s, member, "sort=unknown")).reports.length, 3, "an unknown sort falls back to date");
});

test("previews are plain text", () => {
  assert.equal(plainExcerpt("# Title\n\n![shot](x.png) Use `npm ci` and <b>retry</b>"), "Title Use npm ci and retry");
  assert.equal(plainExcerpt("x".repeat(400)).length, 160);
});
