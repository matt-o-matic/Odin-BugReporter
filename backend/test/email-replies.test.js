import test from "node:test";
import assert from "node:assert/strict";
import { setup, pdf, png } from "./support.js";

const project = "/api/projects/project-a";
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const image = png.slice(22);
const NOTE = "Only PDF, Word, Excel (.xlsx), PowerPoint (.pptx), and image files under 10 MB in total are accepted.";

async function start(t, options = {}) {
  const s = await setup(t, { emailReplies: true, ...options });
  const member = await s.login("member-a"), reporter = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "base", description: "Synthetic export failure" } })).data.report;
  const path = `${project}/reports/${report.id}`;
  // A reply as Odin hands it over after checking the sender.
  const reply = (n, overrides = {}) => ({
    id: uuid(n), reportId: report.id, reporterKind: "collaborator", reporterId: "collaborator-a",
    receivedAt: new Date(s.now()).toISOString(), text: "Reply " + n, attachments: [], ...overrides,
  });
  const receive = (value) => s.adapter.replies.receive("project-a", value);
  const detail = async (session = reporter) => (await s.request(path, { session })).data.report;
  return { s, member, reporter, report, path, reply, receive, detail };
}

test("an email reply becomes the reporter's addition, marked as sent by email", async (t) => {
  const { s, member, reporter, path, reply, receive, detail } = await start(t);
  const sent = reply(1, { text: "  It also fails on the second page.\n\nCasey  ", attachments: [{ name: "steps.pdf", data: pdf }, { name: "after.png", data: image }] });
  receive(sent);
  s.advance(5 * 60000);
  await s.resumeReplies();
  const [addition] = (await detail()).additions;
  assert.equal(addition.text, "It also fails on the second page.\n\nCasey");
  assert.equal(addition.source, "email");
  assert.deepEqual(addition.addedBy, { name: "Casey Lee" });
  assert.equal(addition.createdAt, sent.receivedAt, "dated when the reporter replied, not when it was collected");
  assert.deepEqual(addition.attachments.map((file) => file.name), ["steps.pdf", "after.png"]);
  assert.deepEqual(s.adapter.replies.outcomes.get(sent.id), { outcome: "added" });
  assert.equal((await detail(member)).additions[0].source, "email", "the team sees where it came from");
  assert.equal((await s.request(addition.attachments[0].url, { session: member })).status, 200);

  // A settled reply leaves Odin's list, so another pass adds nothing.
  await s.resumeReplies();
  assert.equal((await detail()).additions.length, 1);
  const inbox = await s.request(path + "/additions", { method: "POST", session: reporter, body: { requestId: uuid(99), text: "From the inbox" } });
  assert.equal(inbox.data.report.additions[1].source, "inbox");
});

test("a lost acknowledgement repeats the recorded outcome without adding again", async (t) => {
  const { s, report, reply, receive, detail } = await start(t);
  const settle = s.adapter.replies.settle;
  let failures = 0;
  s.adapter.replies.settle = async (...args) => {
    if (failures > 0) { failures--; throw Object.assign(new Error("Odin is unavailable."), { status: 503 }); }
    return settle(...args);
  };

  // The process stopped after adding the reply but before recording the outcome.
  failures = 1;
  receive(reply(1));
  await s.resumeReplies();
  assert.equal((await detail()).additions.length, 1, "added even though Odin did not hear back");
  assert.equal(s.adapter.replies.outcomes.has(uuid(1)), false);
  s.store.db.prepare("DELETE FROM email_replies").run();
  await s.resumeReplies();
  assert.equal((await detail()).additions.length, 1, "deciding again finds the stored addition");
  assert.deepEqual(s.adapter.replies.outcomes.get(uuid(1)), { outcome: "added" });

  // Deletion starts before Odin hears back. Odin still learns the replies were added: one from
  // the recorded outcome, one decided again from the stored addition.
  failures = 2;
  receive(reply(2));
  receive(reply(3));
  await s.resumeReplies();
  assert.equal((await detail()).additions.length, 3);
  s.store.db.prepare("UPDATE reports SET cleanup_status='deleting' WHERE id=?").run(report.id);
  s.store.db.prepare("DELETE FROM email_replies WHERE id=?").run(uuid(3));
  await s.resumeReplies();
  assert.deepEqual(s.adapter.replies.outcomes.get(uuid(2)), { outcome: "added" });
  assert.deepEqual(s.adapter.replies.outcomes.get(uuid(3)), { outcome: "added" });
  receive(reply(4));
  await s.resumeReplies();
  assert.deepEqual(s.adapter.replies.outcomes.get(uuid(4)), { outcome: "rejected", reason: "report_deleted" }, "a new reply is refused");
});

test("replies that cannot be added are rejected with a reason, and nothing is stored", async (t) => {
  const { s, reporter, reply, receive, detail } = await start(t);
  const full = (await s.request(project + "/dashboard-reports", { method: "POST", session: reporter, body: { clientReportId: "full", description: "Full report" } })).data.report;
  const seed = s.store.db.prepare("INSERT INTO report_additions(id,report_id,created,data) VALUES(?,?,0,?)");
  for (let n = 0; n < 50; n++) seed.run("seeded-" + n, full.id, JSON.stringify({ text: "x", author: { name: "Casey Lee" } }));
  const cases = [
    [reply(1, { reportId: uuid(4000) }), "report_deleted"],
    [reply(2, { reporterId: "collaborator-b" }), "reporter_mismatch"],
    [reply(3, { reporterKind: "internal" }), "reporter_mismatch"],
    [reply(4, { reportId: full.id }), "addition_limit"],
    [reply(5, { text: "   " }), "invalid"],
    [reply(6, { reporterKind: "robot" }), "invalid"],
    [reply(7, { text: 42 }), "invalid"],
  ];
  for (const [value] of cases) receive(value);
  // Without a usable ID the reply cannot be answered; it is left for Odin to expire.
  receive({ ...reply(8), id: "not-a-uuid" });
  await s.resumeReplies();
  for (const [value, reason] of cases) assert.deepEqual(s.adapter.replies.outcomes.get(value.id), { outcome: "rejected", reason }, value.id);
  assert.equal(s.adapter.replies.outcomes.has("not-a-uuid"), false);
  assert.equal((await detail()).additions.length, 0);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_additions WHERE report_id=?").get(full.id).n, 50);
});

test("files Bug Reporter does not accept are left out, with a note for the team", async (t) => {
  const { s, reply, receive, detail } = await start(t);
  receive(reply(1, { text: "See attached", attachments: [{ name: "steps.pdf", data: pdf }, { name: "run.exe", data: pdf }, { name: "renamed.png", data: pdf }] }));
  receive(reply(2, { text: "", attachments: Array.from({ length: 22 }, (_, n) => ({ name: `page-${n + 1}.pdf`, data: pdf })) }));
  receive(reply(3, { text: "x".repeat(12000), attachments: [{ name: "run.exe", data: pdf }] }));
  receive(reply(4, { text: "", attachments: [{ name: "run.exe", data: pdf }] }));
  await s.resumeReplies();
  const [first, second, third, fourth] = (await detail()).additions;
  assert.deepEqual(first.attachments.map((file) => file.name), ["steps.pdf"]);
  assert.equal(first.text, `See attached\n\n(2 attached files were not added. ${NOTE})`);
  assert.equal(second.attachments.length, 20, "the first 20 files are kept");
  assert.equal(second.text, `(2 attached files were not added. ${NOTE})`);
  assert.equal(third.text.length, 10000, "long text is cut to make room for the note");
  assert.ok(third.text.endsWith(`(1 attached file was not added. ${NOTE})`));
  assert.equal(fourth.text, `(1 attached file was not added. ${NOTE})`, "the team learns the reporter tried to send something");
  assert.equal(fourth.attachments.length, 0);
});

test("a backlog is collected page by page in one pass", async (t) => {
  const { s, reply, receive, detail } = await start(t);
  for (let n = 1; n <= 25; n++) receive(reply(n));
  await s.resumeReplies();
  assert.equal(s.adapter.replies.outcomes.size, 25);
  assert.equal((await detail()).additions.length, 25);
  assert.equal(s.adapter.replies.calls.filter(([kind, id]) => kind === "list" && id === "project-a").length, 3);
});

test("collection is off unless enabled, and waits while Odin does not offer replies", async (t) => {
  const off = await setup(t);
  await off.resumeReplies();
  assert.deepEqual(off.adapter.replies.calls, [], "nothing is requested when the setting is off");

  const { s } = await start(t);
  let asked = 0, status = 503;
  s.adapter.replies.list = async () => { asked++; throw Object.assign(new Error("Odin is unavailable."), { status }); };
  await s.resumeReplies();
  await s.resumeReplies();
  assert.equal(asked, 4, "an outage is retried on every pass, for both projects");
  status = 404;
  await s.resumeReplies();
  assert.equal(asked, 6);
  await s.resumeReplies();
  assert.equal(asked, 6, "Odin without replies is not asked again right away");
  s.advance(16 * 60000);
  await s.resumeReplies();
  assert.equal(asked, 8);
});
