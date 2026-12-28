import test from "node:test";
import assert from "node:assert/strict";
import { setup, pdf } from "./support.js";

const project = "/api/projects/project-a";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function start(t, assigneeEmails = true) {
  const s = await setup(t, { assigneeEmails });
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "assigned", description: "Synthetic export failure" } })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.resumeMail();
  s.mail.length = 0;
  const current = async () => (await s.request(path, { session: member })).data.report;
  const edit = async (body) => s.request(path, { method: "PATCH", session: member, body: { version: (await current()).version, ...body } });
  return { s, member, reporter, path, current, edit };
}

test("the assignee is emailed when the reporter adds information or reopens the bug", async (t) => {
  const { s, member, reporter, path, current, edit } = await start(t);
  assert.equal((await edit({ assigneeId: "member-a" })).status, 200);
  const added = await s.request(path + "/additions", { method: "POST", session: reporter, body: { requestId: uuid(1), text: "It also fails on page two.", attachments: [{ name: "steps.pdf", data: pdf }] } });
  assert.equal(added.status, 200);
  await s.resumeMail();
  assert.equal(s.mail.length, 1);
  const [notice] = s.mail;
  assert.deepEqual([notice.reporterKind, notice.reporterId, notice.updateType], ["internal", "member-a", "addition"]);
  assert.deepEqual([notice.comment, notice.authorName, notice.fileCount], ["It also fails on page two.", "Casey Lee", 1]);

  // The notice is not a team update in the conversation; the email log shows it.
  assert.ok((await current()).updates.every((update) => !["addition", "reopening"].includes(update.updateType)));
  const logged = (await s.request(project + "/emails", { session: member })).data.emails.find((email) => email.id === notice.notificationId);
  assert.match(logged.subject, /^New information on a bug assigned to you: /);
  assert.deepEqual([logged.recipient.kind, logged.recipient.id], ["internal", "member-a"]);

  await edit({ status: "Closed" });
  await s.resumeMail();
  s.mail.length = 0;
  const reopened = await s.request(path + "/reopen", { method: "POST", session: reporter, body: { requestId: uuid(2), version: (await current()).version, reason: "Still broken in Edge." } });
  assert.equal(reopened.status, 200);
  await s.resumeMail();
  assert.equal(s.mail.length, 1);
  assert.deepEqual([s.mail[0].updateType, s.mail[0].reporterId, s.mail[0].comment], ["reopening", "member-a", "Still broken in Edge."]);
});

test("nothing goes to an assignee when the bug is unassigned, when the team reopens it, or when the setting is off", async (t) => {
  const { s, member, reporter, path, current, edit } = await start(t);
  assert.equal((await s.request(path + "/additions", { method: "POST", session: reporter, body: { requestId: uuid(3), text: "Unassigned so far." } })).status, 200);
  await s.resumeMail();
  assert.equal(s.mail.length, 0, "an unassigned bug has no one to tell");
  assert.equal((await edit({ assigneeId: "member-a", status: "Closed" })).status, 200);
  await s.resumeMail();
  s.mail.length = 0;
  assert.equal((await s.request(path + "/reopen", { method: "POST", session: member, body: { requestId: uuid(4), version: (await current()).version, reason: "Reopened by the team." } })).status, 200);
  await s.resumeMail();
  assert.equal(s.mail.length, 0, "a reopening by the team is not new information from the reporter");

  const off = await start(t, false);
  assert.equal((await off.edit({ assigneeId: "member-a" })).status, 200);
  assert.equal((await off.s.request(off.path + "/additions", { method: "POST", session: off.reporter, body: { requestId: uuid(5), text: "Setting is off." } })).status, 200);
  await off.s.resumeMail();
  assert.equal(off.s.mail.length, 0);
});
