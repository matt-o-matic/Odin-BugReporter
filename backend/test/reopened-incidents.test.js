import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe as describeIncident } from "../src/reopened-incident.js";
import { setup, payload, png } from "./support.js";

const project = "/api/projects/project-a";
const faultlineConfig = { origin: "https://faultline.example.test", organizationId: "org_test", sourceId: "odin_test", token: "a".repeat(43) };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const docx = readFileSync(new URL("./fixtures/documents/report.docx", import.meta.url)).toString("base64");
// Distinct small PDFs, so no two files share contents unless a test wants them to.
const pdf = (name, size = 0) => ({ name, data: Buffer.concat([Buffer.from(`%PDF-1.4\n% ${name}\n`), Buffer.alloc(size), Buffer.from("%%EOF\n")]).toString("base64") });

// A synthetic FaultLine. Each FaultLine report ID gets its own incident, and a repeated ID gets the same one back.
function faultline(s) {
  const state = { reports: [], reopenings: [], resolutions: [], reopeningsFail: false, loseReply: null };
  state.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/resolution")) {
      const reportId = path.split("/").at(-2);
      state.resolutions.push(reportId);
      return Response.json({ reportId, incidentId: "inc_" + reportId, merged: false });
    }
    if (init.method === "GET") return Response.json({ ...s().adapter.projectReference("project-a"), reporterOrigin: "http://127.0.0.1:4320", repositorySlug: "acme/website" });
    if (path.endsWith("/reopenings")) {
      if (state.reopeningsFail) return new Response("", { status: 503 });
      state.reopenings.push({ path, body: JSON.parse(init.body) });
      return Response.json({ incidentId: "inc_x", replayed: false }, { status: 201 });
    }
    const body = JSON.parse(init.body), replayed = state.reports.some((item) => item.reportId === body.reportId);
    state.reports.push(body);
    if (state.loseReply === body.reportId) { state.loseReply = null; throw new Error("Reply lost after FaultLine stored the report"); }
    return Response.json({ incidentId: "inc_" + body.reportId, replayed }, { status: replayed ? 200 : 201 });
  };
  return state;
}

async function start(t) {
  let s;
  const synthetic = faultline(() => s);
  s = await setup(t, { faultlineFetch: synthetic.fetch });
  const member = await s.login("member-a"), tester = await s.login("collaborator-a");
  await s.request(project + "/faultline", { method: "PUT", session: member, body: faultlineConfig });
  const read = async (path) => (await s.request(path, { session: member })).data.report;
  const status = async (path, value, extra = {}) => s.request(path, { method: "PATCH", session: member, body: { version: (await read(path)).version, status: value, ...extra } });
  const reopen = async (path, n, reason, attachments = []) =>
    s.request(path + "/reopen", { method: "POST", session: tester, body: { requestId: uuid(n), version: (await read(path)).version, reason, attachments } });
  const resend = (path, session = member) => s.request(path + "/faultline/incidents", { method: "POST", session, body: {} });
  return { s, synthetic, member, tester, read, status, reopen, resend };
}

test("a reopened report goes to FaultLine as a new incident with everything it holds, or reopens its incident, never both", async (t) => {
  const { s, synthetic, member, tester, read, status, reopen, resend } = await start(t);
  const report = (await s.request(project + "/reports", { method: "POST", session: tester, body: payload("reopened", { attachments: [{ name: "report.docx", data: docx }] }) })).data.report;
  const path = `${project}/reports/${report.id}`;
  const reopenIncident = (session = member) => s.request(path + "/faultline/reopenings", { method: "POST", session, body: {} });

  assert.equal((await resend(path)).status, 409, "an unlinked report has no FaultLine choice");
  await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  assert.equal((await resend(path)).status, 409, "nor does a report that was not reopened");
  await s.resumeDocuments();

  // The team's notes, its update, and the reporter's additions all join the history.
  await s.request(path + "/comments", { method: "POST", session: member, body: { body: "Internal: the **cart total** cache looks stale." } });
  s.advance(60000);
  await status(path, "Resolved", { customerComment: "Fixed in the cart service." });
  s.advance(60000);
  await s.request(path + "/additions", { method: "POST", session: tester, body: { requestId: uuid(20), text: "Still double charged on mobile.", attachments: [{ name: "after.png", data: png.slice(22) }] } });
  s.advance(60000);
  assert.equal((await reopen(path, 30, "Two charges again after the fix.", [pdf("steps.pdf")])).data.report.status, "Reopened");
  await s.resumeFaultline();
  assert.equal(synthetic.reopenings.length, 0, "reopening sends nothing until a member chooses");
  assert.equal((await read(path)).reopenings[0].faultline, null);
  assert.equal((await resend(path, tester)).status, 403, "reporters cannot choose");

  const sent = await resend(path);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const body = synthetic.reports.at(-1);
  assert.equal(body.reportId, `${report.id}-2`);
  assert.equal(body.reportUrl, synthetic.reports[0].reportUrl);
  assert.equal(body.capturedAt, synthetic.reports[0].capturedAt);
  assert.ok(body.description.length <= 20000);
  assert.match(body.description, new RegExp(`^This bug was reopened in Bug Reporter after FaultLine resolved incident inc_${report.id},`));
  const order = ["Two charges again after the fix.", "Still double charged on mobile.", "Fixed in the cart service.", "the **cart total** cache"].map((text) => body.description.indexOf(text));
  assert.ok(order.every((index, i) => index > 0 && (i === 0 || index > order[i - 1])), "newest first: " + order);
  assert.ok(body.description.endsWith("Original report:\nSynthetic checkout failure"));
  const { evidence } = body;
  assert.deepEqual(evidence.reopenedFrom, { incidentId: `inc_${report.id}`, url: `https://faultline.example.test/incidents/inc_${report.id}` });
  assert.deepEqual(evidence.history.map((entry) => entry.kind), ["internal-comment", "team-update", "reporter-addition", "reopening"]);
  assert.deepEqual(evidence.history.at(-1).files, ["steps.pdf"]);
  assert.equal(evidence.history[0].text, "Internal: the **cart total** cache looks stale.");
  assert.equal(evidence.description, "Synthetic checkout failure", "the evidence keeps the original description in full");
  assert.equal(evidence.logs.length, 5);
  assert.ok(evidence.screenshot && evidence.original);
  assert.deepEqual(evidence.attachments.map((file) => file.filename), ["steps.pdf", "after.png", "report.docx"], "new files first, then the original");
  assert.deepEqual(evidence.files.map((file) => [file.filename, file.from, file.sent]), [["report.docx", "original report", true], ["after.png", "reporter addition 1", true], ["steps.pdf", "reopening 1", true]]);
  assert.equal(evidence.documents.find((item) => item.filename === "report.docx").markdown.includes("# report.docx"), true);

  const updated = await read(path);
  assert.equal(updated.status, "In progress");
  assert.equal(updated.assigneeId, "member-a");
  assert.equal(updated.faultline.incidentId, `inc_${report.id}-2`);
  assert.deepEqual(updated.faultline.earlierIncidents.map((item) => item.incidentId), [`inc_${report.id}`]);
  assert.deepEqual(updated.reopenings[0].faultline, { status: "new-incident" });
  assert.equal((await resend(path)).status, 409, "it goes once per reopening");
  assert.equal((await reopenIncident()).status, 409, "and the earlier incident is not reopened as well");
  synthetic.resolutions.length = 0;
  await s.resumeFaultline();
  assert.equal(synthetic.reopenings.length, 0, "the reopening never reaches the earlier incident");
  assert.deepEqual(synthetic.resolutions, [`${report.id}-2`], "merge tracking follows the new incident");

  // A later choice to reopen goes to the new incident.
  await status(path, "Resolved");
  synthetic.reopeningsFail = true;
  await reopen(path, 31, "Broken a third time.");
  assert.equal((await reopenIncident()).data.report.status, "In progress");
  await s.resumeFaultline();
  assert.equal((await read(path)).reopenings[1].faultline.status, "retrying");

  // A reopening still on its way to the incident holds back a new incident for a later reopening.
  await status(path, "Resolved");
  await reopen(path, 32, "And a fourth.");
  const waiting = await resend(path);
  assert.equal(waiting.status, 409);
  assert.match(waiting.data.error.message, /still being added to FaultLine/);
  synthetic.reopeningsFail = false;
  s.advance(3 * 3600000);
  await s.resumeFaultline();
  assert.deepEqual(synthetic.reopenings.map((item) => item.path), [`/api/ingestion/odin/org_test/odin_test/reports/${report.id}-2/reopenings`]);

  // A reply lost after FaultLine stored the report is recovered by sending again.
  synthetic.loseReply = `${report.id}-3`;
  assert.equal((await resend(path)).status, 502);
  assert.equal((await read(path)).faultline.incidentId, `inc_${report.id}-2`);
  assert.equal((await resend(path)).status, 200);
  assert.equal(synthetic.reports.filter((item) => item.reportId === `${report.id}-3`).length, 2);
  const third = await read(path);
  assert.equal(third.faultline.incidentId, `inc_${report.id}-3`);
  assert.deepEqual(third.faultline.earlierIncidents.map((item) => item.incidentId), [`inc_${report.id}`, `inc_${report.id}-2`]);
  assert.deepEqual(third.reopenings.map((item) => item.faultline.status), ["new-incident", "added", "new-incident"]);
  assert.equal((await s.request(path, { session: tester })).data.report.faultline, undefined, "reporters do not see FaultLine details");
});

test("an open report whose reopening an earlier release sent to its incident can still go to a new incident", async (t) => {
  const { s, synthetic, member, tester, read, status, reopen, resend } = await start(t);
  const report = (await s.request(project + "/reports", { method: "POST", session: tester, body: payload("sent-before") })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  await status(path, "Resolved");
  const reopening = (await reopen(path, 40, "Still broken.")).data.report.reopenings[0];
  // Earlier releases sent the reopening to the incident straight away, with no member's choice.
  s.store.db.prepare("INSERT INTO faultline_reopenings(reopening_id,report_id,delivered) VALUES(?,?,?)").run(reopening.id, report.id, Date.now());
  assert.deepEqual((await read(path)).faultline.choices, { reopenIncident: false, newIncident: true });
  assert.equal((await s.request(path + "/faultline/reopenings", { method: "POST", session: member, body: {} })).status, 409, "the incident already holds the reopening");
  await status(path, "Resolved");
  assert.equal((await resend(path)).status, 409, "a resolved report is not sent");
  await status(path, "In progress");
  assert.deepEqual((await read(path)).faultline.choices, { reopenIncident: false, newIncident: true }, "any open report is");

  assert.equal((await resend(path)).status, 200);
  assert.deepEqual(synthetic.reports.map((item) => item.reportId), [report.id, `${report.id}-2`]);
  const updated = await read(path);
  assert.equal(updated.faultline.incidentId, `inc_${report.id}-2`);
  assert.deepEqual(updated.faultline.choices, { reopenIncident: false, newIncident: false });
  assert.equal(updated.reopenings[0].faultline.status, "added", "it still shows the reopening went to the earlier incident");
  assert.equal((await resend(path)).status, 409, "it goes once");
  await s.resumeFaultline();
  assert.equal(synthetic.reopenings.length, 0);
});

test("a member's choice to reopen the incident rules out a new incident for that reopening", async (t) => {
  const { s, member, tester, read, status, reopen, resend } = await start(t);
  const report = (await s.request(project + "/reports", { method: "POST", session: tester, body: payload("chosen") })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  await status(path, "Resolved");
  await reopen(path, 50, "Still broken.");
  assert.deepEqual((await read(path)).faultline.choices, { reopenIncident: true, newIncident: true });
  assert.equal((await s.request(path + "/faultline/reopenings", { method: "POST", session: member, body: {} })).status, 200);
  assert.deepEqual((await read(path)).faultline.choices, { reopenIncident: false, newIncident: false });
  assert.equal((await resend(path)).status, 409);
});

test("files added since the bug was last resolved go first, then the original files, then the rest", async (t) => {
  const { s, synthetic, member, tester, read, status, reopen, resend } = await start(t);
  const originals = ["o1.pdf", "o2.pdf", "o3.pdf"].map((name) => pdf(name));
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: tester, body: { clientReportId: "budget", description: "Export fails", attachments: originals } })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  s.advance(60000);
  await status(path, "Resolved");
  s.advance(60000);
  await reopen(path, 1, "Still fails.", Array.from({ length: 10 }, (_, i) => pdf(`a${i + 1}.pdf`)));
  s.advance(60000);
  await status(path, "Closed");
  s.advance(60000);
  // The reporter re-attaches an original file; it goes once.
  await s.request(path + "/additions", { method: "POST", session: tester, body: { requestId: uuid(9), text: "More files.", attachments: [...Array.from({ length: 4 }, (_, i) => pdf(`b${i + 1}.pdf`)), originals[0]] } });
  s.advance(60000);
  await reopen(path, 2, "Fails again.", Array.from({ length: 8 }, (_, i) => pdf(`c${i + 1}.pdf`)));
  await s.resumeFaultline();
  assert.equal((await resend(path)).status, 200);
  const { evidence } = synthetic.reports.at(-1);
  const names = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i + 1}.pdf`);
  assert.deepEqual(evidence.attachments.map((file) => file.filename), [
    ...names("c", 8), ...names("b", 4), "o1.pdf", // since the bug was last closed, newest first; o1.pdf is the reporter's copy
    "o2.pdf", "o3.pdf", // the original files, the first already sent as its copy
    ...names("a", 5), // the first reopening's files, until 20 files
  ]);
  assert.deepEqual(evidence.files.filter((file) => !file.sent).map((file) => file.filename), names("a", 10).slice(5));
  assert.equal(evidence.files.filter((file) => file.filename === "o1.pdf").every((file) => file.sent), true);
  const recorded = s.store.db.prepare("SELECT data FROM faultline_incidents WHERE report_id=?").get(report.id);
  assert.deepEqual(JSON.parse(recorded.data).files, { sent: 21, omitted: 5 });
  assert.equal((await read(path)).status, "In progress");
});

test("a file that would take the total to 25 MB is left out, and smaller ones still fit", async (t) => {
  const { s, synthetic, member, tester, status, reopen, resend } = await start(t);
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: tester, body: { clientReportId: "size", description: "Upload fails", attachments: [pdf("large-original.pdf", 14_000_000), pdf("small-original.pdf")] } })).data.report;
  const path = `${project}/reports/${report.id}`;
  await s.request(path + "/faultline", { method: "POST", session: member, body: {} });
  s.advance(60000);
  await status(path, "Resolved");
  s.advance(60000);
  await reopen(path, 1, "Still fails with a bigger file.", [pdf("large-new.pdf", 13_000_000)]);
  await s.resumeFaultline();
  assert.equal((await resend(path)).status, 200);
  const { evidence } = synthetic.reports.at(-1);
  assert.deepEqual(evidence.attachments.map((file) => file.filename), ["large-new.pdf", "small-original.pdf"]);
  assert.ok(evidence.attachments.reduce((total, file) => total + file.size, 0) < 25 * 1024 * 1024);
  assert.deepEqual(evidence.files.filter((file) => !file.sent).map((file) => file.filename), ["large-original.pdf"]);
});

test("the description keeps the newest history and the original within 20,000 characters", () => {
  const entries = Array.from({ length: 40 }, (_, i) => ({ kind: "reporter-addition", number: i + 1, at: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(), author: "Casey Lee", text: `Entry ${i + 1} ` + "x".repeat(900), files: [] }));
  const text = describeIncident("Intro.", entries, "o".repeat(19000));
  assert.ok(text.length <= 20000, String(text.length));
  assert.ok(text.indexOf("Entry 40 ") < text.indexOf("Entry 39 "), "newest first");
  assert.ok(!text.includes("Entry 1 "));
  assert.match(text, /\[\d+ earlier entries are in the evidence's history\.\]/);
  assert.ok(text.includes("Original report:\n" + "o".repeat(7000)), "the original keeps its share");
  assert.match(describeIncident("Intro.", [], "Short."), /^Intro\.\n\nNothing was added after the original report\.\n\nOriginal report:\nShort\.$/);
});
