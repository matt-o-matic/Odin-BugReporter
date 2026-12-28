import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./support.js";

const project = "/api/projects/project-a";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Casey (collaborator-a) reports a bug. Jordan (collaborator-b) is another collaborator on the project.
async function start(t, options) {
  const s = await setup(t, options);
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a"), other = await s.login("collaborator-b");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "base", description: "Synthetic export failure" } })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Internal only" } });
  await s.resumeMail();
  s.mail.length = 0;
  const current = async (session = member) => (await s.request(path, { session })).data.report;
  const scope = (reportScope, session = member) => s.request(`${project}/collaborators/collaborator-b/report-access`, { method: "PUT", session, body: { reportScope } });
  const subscribe = (collaboratorId, session = member) => s.request(path + "/subscribers", { method: "POST", session, body: { collaboratorId } });
  const listed = async (session) => (await s.request(project + "/reports", { session })).data.reports.map((item) => item.id);
  return { s, member, reporter, other, report, path, current, scope, subscribe, listed };
}

test("a collaborator sees only their own reports until a member lets them see all, and then only the public side", async (t) => {
  const { s, member, other, report, path, current, scope, listed } = await start(t);
  assert.equal((await s.request(path, { session: other })).status, 404);
  assert.deepEqual(await listed(other), []);
  assert.equal((await s.request("/api/session", { session: other })).data.projects[0].reportScope, "own");
  const people = (await s.request(project + "/collaborators", { session: member })).data.collaborators;
  assert.deepEqual(people.map((person) => person.reportScope), ["own", "own"]);

  for (const value of ["everything", undefined]) assert.equal((await scope(value)).status, 400);
  assert.equal((await scope("all", other)).status, 403, "collaborators cannot change their own access");
  assert.equal((await s.request(`${project}/collaborators/nobody/report-access`, { method: "PUT", session: member, body: { reportScope: "all" } })).status, 404);
  assert.deepEqual((await scope("all")).data, { reportScope: "all" });

  assert.equal((await s.request("/api/session", { session: other })).data.projects[0].reportScope, "all");
  assert.deepEqual(await listed(other), [report.id]);
  const seen = await current(other);
  assert.equal(seen.comments, undefined, "internal comments stay private");
  assert.equal(seen.participant, false);
  assert.equal(seen.addInformation, undefined);
  assert.equal(seen.updates.length, 1, "the public conversation is shown");

  // Seeing a report is not taking part in it.
  const added = await s.request(path + "/additions", { method: "POST", session: other, body: { requestId: uuid(1), text: "Me too" } });
  assert.equal(added.status, 403);
  await s.request(path, { method: "PATCH", session: member, body: { version: (await current()).version, status: "Resolved" } });
  const reopened = await s.request(path + "/reopen", { method: "POST", session: other, body: { requestId: uuid(2), version: (await current()).version, reason: "Not mine" } });
  assert.equal(reopened.status, 403);
  assert.equal(reopened.data.error.code, "NOT_PARTICIPANT");
  await s.resumeMail();
  assert.ok(s.mail.every((message) => message.reporterId !== "collaborator-b"), "seeing a report sends no email");

  assert.equal((await scope("own")).status, 200);
  assert.equal((await s.request(path, { session: other })).status, 404, "the change applies at once");
});

test("a subscriber receives the team's updates and can respond like the reporter", async (t) => {
  const { s, member, reporter, other, report, path, current, subscribe, listed } = await start(t, { emailReplies: true });
  for (const session of [reporter, other]) assert.equal((await subscribe("collaborator-b", session)).status, 403, "only members manage subscribers");
  assert.equal((await subscribe("collaborator-a")).data.error.code, "ALREADY_REPORTER");
  assert.equal((await subscribe("nobody")).data.error.code, "INVALID_SUBSCRIBER");
  const added = await subscribe("collaborator-b");
  assert.equal(added.status, 200);
  assert.deepEqual(added.data.subscribers, [{ kind: "collaborator", id: "collaborator-b", name: "Jordan Park" }]);
  assert.deepEqual((await subscribe("collaborator-b")).data.subscribers.length, 1, "subscribing twice changes nothing");
  await s.resumeMail();
  assert.equal(s.mail.length, 0, "subscribing sends nothing by itself");

  // The subscriber can open and list the report, and sees who else follows it by name only.
  assert.deepEqual(await listed(other), [report.id]);
  const theirs = await current(other);
  assert.equal(theirs.participant, true);
  assert.deepEqual(theirs.addInformation, { allowed: true });
  assert.deepEqual(theirs.subscribers, [{ name: "Jordan Park" }]);
  assert.equal(theirs.comments, undefined);
  assert.deepEqual((await current(reporter)).subscribers, [{ name: "Jordan Park" }]);

  // A team update goes to both, once in the conversation.
  const sent = await s.request(path + "/updates", { method: "POST", session: member, body: { requestId: uuid(1), version: (await current()).version, comment: "Fix is in review." } });
  assert.equal(sent.status, 200);
  await s.resumeMail();
  assert.deepEqual(s.mail.map((message) => [message.reporterKind, message.reporterId, message.updateType, message.comment]), [
    ["collaborator", "collaborator-a", "manual", "Fix is in review."],
    ["collaborator", "collaborator-b", "manual", "Fix is in review."],
  ]);
  assert.notEqual(s.mail[0].notificationId, s.mail[1].notificationId);
  const team = (await current()).updates.filter((update) => update.updateType === "manual");
  assert.equal(team.length, 1);
  assert.deepEqual(team[0].copies.map((copy) => [copy.recipient.name, copy.delivery]), [["Jordan Park", "sent"]]);
  assert.equal((await current(reporter)).updates.find((update) => update.id === uuid(1)).copies, undefined, "only members see the copies");
  const row = (await s.request(project + "/reports", { session: reporter })).data.reports[0];
  assert.equal(row.messageCount, 1, "the copy is not another message");
  const log = (await s.request(project + "/emails", { session: member })).data.emails;
  assert.ok(log.some((email) => email.recipient.id === "collaborator-b" && email.recipient.name === "Jordan Park"));

  // So does a status email.
  s.mail.length = 0;
  await s.request(path, { method: "PATCH", session: member, body: { version: (await current()).version, status: "Resolved", customerComment: "Deployed." } });
  await s.resumeMail();
  assert.deepEqual(s.mail.map((message) => [message.reporterId, message.updateType, message.status]), [["collaborator-a", "status", "Resolved"], ["collaborator-b", "status", "Resolved"]]);

  // The subscriber adds information and reopens under their own name.
  const addition = await s.request(path + "/additions", { method: "POST", session: other, body: { requestId: uuid(2), text: "Still seeing it on the summary page." } });
  assert.equal(addition.status, 200);
  assert.deepEqual(addition.data.report.additions.at(-1).addedBy, { name: "Jordan Park" });
  const reopened = await s.request(path + "/reopen", { method: "POST", session: other, body: { requestId: uuid(3), version: (await current()).version, reason: "Back again." } });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.data.report.reopenings.at(-1).reopenedBy.name, "Jordan Park");

  // An email reply from the subscriber is added as theirs.
  const reply = (n, from) => ({ id: uuid(100 + n), reportId: report.id, reporterKind: "collaborator", reporterId: from, receivedAt: new Date(s.now()).toISOString(), text: "Reply " + n, attachments: [] });
  s.adapter.replies.receive("project-a", reply(1, "collaborator-b"));
  await s.resumeReplies();
  assert.deepEqual(s.adapter.replies.outcomes.get(uuid(101)), { outcome: "added" });
  assert.deepEqual((await current()).additions.at(-1).addedBy, { name: "Jordan Park" });

  // Removed, they lose the report and their replies are refused.
  const removed = await s.request(`${path}/subscribers/collaborator-b`, { method: "DELETE", session: member });
  assert.deepEqual(removed.data.subscribers, []);
  assert.equal((await s.request(path, { session: other })).status, 404);
  assert.deepEqual(await listed(other), []);
  s.adapter.replies.receive("project-a", reply(2, "collaborator-b"));
  await s.resumeReplies();
  assert.deepEqual(s.adapter.replies.outcomes.get(uuid(102)), { outcome: "rejected", reason: "reporter_mismatch" });
  s.mail.length = 0;
  await s.request(path + "/updates", { method: "POST", session: member, body: { requestId: uuid(4), version: (await current()).version, comment: "Looking again." } });
  await s.resumeMail();
  assert.deepEqual(s.mail.map((message) => message.reporterId), ["collaborator-a"]);
});

test("assistants set report access and manage subscribers", async (t) => {
  const { s, other, report, path } = await start(t);
  const { access_token: token } = await s.link("member-a");
  const scoped = await s.tool(token, "set_contributor_report_access", { projectId: "project-a", contributorId: "collaborator-b", reportScope: "all" });
  assert.deepEqual(scoped.structuredContent, { reportScope: "all" });
  assert.equal((await s.request(path, { session: other })).status, 200);
  const listed = await s.tool(token, "list_contributors", { projectId: "project-a" });
  assert.equal(listed.structuredContent.contributors.find((person) => person.id === "collaborator-b").reportScope, "all");

  const added = await s.tool(token, "add_report_subscriber", { projectId: "project-a", reportId: report.id, contributorId: "collaborator-b" });
  assert.deepEqual(added.structuredContent.subscribers.map((person) => person.id), ["collaborator-b"]);
  const read = await s.tool(token, "get_report", { projectId: "project-a", reportId: report.id });
  assert.deepEqual(read.structuredContent.report.subscribers.map((person) => person.name), ["Jordan Park"]);
  const removed = await s.tool(token, "remove_report_subscriber", { projectId: "project-a", reportId: report.id, contributorId: "collaborator-b" });
  assert.deepEqual(removed.structuredContent.subscribers, []);
});
