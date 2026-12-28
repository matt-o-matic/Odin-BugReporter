import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { setup, payload } from "./support.js";
import { fixtureAdapter } from "../src/fixtures.js";
import { CONTENT_RECEIPT, describeChanges } from "../src/content-reports.js";

// Content reports (kind: "content") from the widget's edit mode. All data is synthetic.
const project = "/api/projects/project-a", reports = project + "/reports";
const faultlineConfig = { origin: "https://faultline.example.test", organizationId: "org_test", sourceId: "odin_test", token: "a".repeat(43) };
const MiB = 1024 * 1024;
// Page text editing is off by default. These tests use site-a and site-b with it on.
function setupEditing(t, options = {}) {
  const adapter = fixtureAdapter();
  adapter.projects.setSiteEditing("project-a", "site-a", true);
  adapter.projects.setSiteEditing("project-b", "site-b", true);
  return setup(t, { adapter, ...options });
}

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]), length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
function pngBytes(width, height, idat) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}
// A grayscale PNG in one shade, so each test image is distinct.
const pngOf = (width, height, shade) => {
  const row = Buffer.alloc(width + 1, shade);
  row[0] = 0;
  return "data:image/png;base64," + pngBytes(width, height, deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))).toString("base64");
};
const base64 = (dataUrl) => dataUrl.slice(22);

const after1 = pngOf(800, 2000, 10), before1 = pngOf(800, 2000, 20);
const element = {
  selector: "main > section:nth-of-type(2) h2", tag: "h2", landmark: "main", heading: "Plans",
  source: { "data-astro-source-file": "src/pages/pricing.astro", "data-astro-source-loc": "41:7" },
};
const box = { capture: "c1", after: { x: 120, y: 1840, w: 610, h: 52 }, before: { x: 120, y: 1840, w: 540, h: 52 } };
const content = (id, overrides = {}) => ({
  kind: "content",
  clientReportId: id,
  changeSetId: "set-1",
  siteId: "site-a",
  capturedAt: "2026-10-25T14:02:00Z",
  description: "Please update before launch.",
  pageTitle: "Pricing",
  alsoShows: [],
  environment: { pageUrl: "http://127.0.0.1:4322/pricing?utm_source=x", appVersion: "", viewport: { width: 1280, height: 800 }, userAgent: "Fixture Chrome", capture: "page", device: {} },
  captures: [{ id: "c1", capturedAt: "2026-10-25T14:02:00Z", after: after1, before: before1 }],
  edits: [
    { id: "e1", number: 1, target: "title", before: "Pricing", after: "Plans and pricing", status: "applied", editedAt: "2026-10-25T14:01:00Z" },
    {
      id: "e2", number: 2, target: "text", before: "Simple pricing for every team", after: "Pricing that grows with your team",
      beforeHtml: "Simple pricing for <strong>every</strong> team", afterHtml: "Pricing that grows with <strong>your</strong> team",
      element, box, status: "applied", supersedes: { reportId: "earlier-report", editId: "e0" }, editedAt: "2026-10-25T14:02:00Z",
    },
  ],
  attachments: [],
  ...overrides,
});
const textEdit = (index, overrides = {}) => ({
  id: "t" + index, number: index, target: "text", before: "Original " + index, after: "Changed " + index,
  element: { selector: `p:nth-of-type(${index})`, tag: "p" }, status: "applied", ...overrides,
});
const stored = (s, id) => JSON.parse(s.store.db.prepare("SELECT data FROM reports WHERE id=?").get(id).data);
const imageFile = (s, id) => JSON.parse(readFileSync(join(s.directory, "images", id + ".json"), "utf8"));
const bytes = async (s, path, session) => {
  const response = await fetch(s.base + path, { headers: { Cookie: session.cookie } });
  return { status: response.status, data: response.ok ? Buffer.from(await response.arrayBuffer()).toString("base64") : null };
};

test("a content report is rebuilt from known fields, stores its captures, and replays by clientReportId", async (t) => {
  const s = await setupEditing(t);
  const collaborator = await s.login("collaborator-a"), member = await s.login("member-a"), widget = await s.widget(collaborator);
  const body = content("page-1");
  Object.assign(body, {
    logs: [{ level: "error", args: ["ignored"] }], annotations: [{ type: "text" }], trail: [{ type: "load", url: "http://127.0.0.1:4322/", at: "2026-10-25T14:00:00Z" }],
    screenshot: after1, descriptionHtml: "<p>ignored</p>", completeness: { droppedEntries: 9, shortenedValues: 9, bytes: 9 }, extra: "dropped",
  });
  body.captures[0].extra = "dropped";
  Object.assign(body.edits[1], { extra: "dropped", element: { ...element, extra: "dropped" }, box: { ...box, extra: "dropped", after: { ...box.after, z: 1 } } });
  const created = await s.request(reports, { method: "POST", headers: widget, body });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.report.id;
  assert.equal(created.data.report.kind, "content");

  const data = stored(s, id);
  assert.deepEqual(Object.keys(data).sort(), ["alsoShows", "annotations", "capturedAt", "captures", "changeSetId", "completeness", "description", "edits", "environment", "kind", "logs", "note", "original", "pageTitle", "reporter", "siteId", "trail"]);
  assert.deepEqual([data.logs, data.annotations, data.trail], [[], [], []]);
  assert.deepEqual(data.completeness, { droppedEntries: 0, shortenedValues: 0, bytes: 0 });
  const edits = [
    { id: "e1", number: 1, target: "title", before: "Pricing", after: "Plans and pricing", status: "applied", editedAt: "2026-10-25T14:01:00Z" },
    {
      id: "e2", number: 2, target: "text", before: "Simple pricing for every team", after: "Pricing that grows with your team",
      beforeHtml: "Simple pricing for <strong>every</strong> team", afterHtml: "Pricing that grows with <strong>your</strong> team",
      element, box, status: "applied", supersedes: { reportId: "earlier-report", editId: "e0" }, editedAt: "2026-10-25T14:02:00Z",
    },
  ];
  assert.deepEqual(data.edits, edits);
  assert.deepEqual(data.captures, [{ id: "c1", capturedAt: "2026-10-25T14:02:00Z", after: { width: 800, height: 2000 }, before: { width: 800, height: 2000 } }]);
  assert.equal(data.description, [
    "Please update before launch.",
    "Requested changes:",
    "1. Page title\nOriginal: Pricing\nNew: Plans and pricing",
    "2. h2 in main, under \"Plans\"\nOriginal: Simple pricing for every team\nNew: Pricing that grows with your team",
  ].join("\n\n"));
  assert.deepEqual(imageFile(s, id), { screenshot: base64(after1), original: base64(before1), captures: { c1: { after: base64(after1), before: base64(before1) } } });

  const detail = (await s.request(reports + "/" + id, { session: member })).data.report;
  assert.equal(detail.kind, "content");
  assert.equal(detail.note, "Please update before launch.");
  assert.equal(detail.changeSetId, "set-1");
  assert.equal(detail.pageTitle, "Pricing");
  assert.deepEqual(detail.alsoShows, []);
  assert.deepEqual(detail.edits, edits);
  assert.deepEqual(detail.changeSet, []);
  assert.equal(detail.captures[0].after.url, `${reports}/${id}/content-images/c1/after`);
  assert.equal(detail.captures[0].before.url, `${reports}/${id}/content-images/c1/before`);
  assert.equal(detail.imageUrl, `${reports}/${id}/image`);
  assert.equal(detail.originalImageUrl, `${reports}/${id}/original-image`);
  assert.deepEqual([detail.logs, detail.annotations, detail.trail], [[], [], []]);
  assert.equal((await bytes(s, `${reports}/${id}/image`, member)).data, base64(after1), "the existing image routes show the latest capture");
  assert.equal((await bytes(s, `${reports}/${id}/original-image`, member)).data, base64(before1));

  const replay = await s.request(reports, { method: "POST", headers: widget, body: content("page-1") });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.report.id, id);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM reports").get().n, 1);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_updates WHERE report_id=?").get(id).n, 1, "a replay queues no second receipt");
});

test("content reports are rejected for every invalid case, and bug reports are unaffected", async (t) => {
  const s = await setupEditing(t), collaborator = await s.login("collaborator-a");
  const long = (length) => "x".repeat(length);
  const withEdit = (index, change) => (body) => { change(body.edits[index]); };
  const cases = {
    "a kind other than content": (body) => { body.kind = "bug"; },
    "an unknown kind": (body) => { body.kind = "feature"; },
    "a missing changeSetId": (body) => { delete body.changeSetId; },
    "a changeSetId over 100 characters": (body) => { body.changeSetId = long(101); },
    "an alsoShows report ID over 100 characters": (body) => { body.alsoShows = [long(101)]; },
    "more than 50 alsoShows report IDs": (body) => { body.alsoShows = Array.from({ length: 51 }, (_, index) => "r" + index); },
    "a supersedes report ID over 100 characters": withEdit(1, (edit) => { edit.supersedes = { reportId: long(101), editId: "e0" }; }),
    "no edits": (body) => { body.edits = []; body.captures = []; },
    "more than 500 edits": (body) => { body.captures = []; body.edits = Array.from({ length: 501 }, (_, index) => textEdit(index + 1)); },
    "more than 2 MiB of edits": (body) => { body.edits.push(...Array.from({ length: 250 }, (_, index) => textEdit(index + 3, { before: long(5000), after: "y".repeat(5000) }))); },
    "more than 4 captures": (body) => {
      body.captures = ["c1", "c2", "c3", "c4", "c5"].map((id, index) => ({ id, capturedAt: "2026-10-25T14:02:00Z", after: pngOf(800, 2000, index), before: before1 }));
      body.edits.push(...["c2", "c3", "c4", "c5"].map((capture, index) => textEdit(index + 3, { box: { ...box, capture } })));
    },
    "original text over 10,000 characters": withEdit(0, (edit) => { edit.before = long(10001); }),
    "new text over 10,000 characters": withEdit(0, (edit) => { edit.after = long(10001); }),
    "markup over 40,000 characters": withEdit(1, (edit) => { edit.afterHtml = long(40001); }),
    "markup without its pair": withEdit(1, (edit) => { delete edit.beforeHtml; }),
    "a page title over 300 characters": (body) => { body.pageTitle = long(301); },
    "a selector over 2,000 characters": withEdit(1, (edit) => { edit.element = { ...element, selector: long(2001) }; }),
    "a heading over 300 characters": withEdit(1, (edit) => { edit.element = { ...element, heading: long(301) }; }),
    "a source value over 1,000 characters": withEdit(1, (edit) => { edit.element = { ...element, source: { "data-astro-source-file": long(1001) } }; }),
    "a source key that is not a data-*source* attribute": withEdit(1, (edit) => { edit.element = { ...element, source: { onclick: "x" } }; }),
    "more than 10 source keys": withEdit(1, (edit) => { edit.element = { ...element, source: Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`data-source-${index}`, "x"])) }; }),
    "a note over 10,000 characters": (body) => { body.description = long(10001); },
    "new text equal to the original": withEdit(0, (edit) => { edit.after = edit.before; }),
    "a duplicate edit ID": withEdit(1, (edit) => { edit.id = "e1"; }),
    "an edit ID over 100 characters": withEdit(0, (edit) => { edit.id = long(101); }),
    "a duplicate number": withEdit(1, (edit) => { edit.number = 1; }),
    "a number that is not a positive integer": withEdit(1, (edit) => { edit.number = 1.5; }),
    "a zero number": withEdit(0, (edit) => { edit.number = 0; }),
    "an unknown target": withEdit(0, (edit) => { edit.target = "image"; }),
    "an unknown status": withEdit(0, (edit) => { edit.status = "live"; }),
    "a text edit without an element": withEdit(1, (edit) => { delete edit.element; }),
    "a text edit without a selector": withEdit(1, (edit) => { edit.element = { ...element, selector: "" }; }),
    "a title edit with an element": withEdit(0, (edit) => { edit.element = element; }),
    "a title edit with a box": withEdit(0, (edit) => { edit.box = box; }),
    "a box naming a missing capture": withEdit(1, (edit) => { edit.box = { ...box, capture: "c9" }; }),
    "an after box outside its image": withEdit(1, (edit) => { edit.box = { ...box, after: { x: 300, y: 10, w: 501, h: 10 } }; }),
    "a before box outside its image": withEdit(1, (edit) => { edit.box = { ...box, before: { x: 0, y: 1990, w: 10, h: 11 } }; }),
    "a box with a negative coordinate": withEdit(1, (edit) => { edit.box = { ...box, after: { x: -1, y: 10, w: 10, h: 10 } }; }),
    "a capture no box references": withEdit(1, (edit) => { delete edit.box; }),
    "a duplicate capture ID": (body) => { body.captures.push({ ...body.captures[0] }); },
    "a capture without a capture time": (body) => { delete body.captures[0].capturedAt; },
    "an image that is not a PNG": (body) => { body.captures[0].after = "data:image/jpeg;base64,/9j/4AAQSkZJRg=="; },
    "an image over 3 MiB": (body) => { body.captures[0].after = "data:image/png;base64," + pngBytes(800, 2000, randomBytes(3 * MiB)).toString("base64"); },
    "an image over 32,767 pixels on a side": (body) => { body.captures[0].before = "data:image/png;base64," + pngBytes(800, 32768, deflateSync(Buffer.alloc(10))).toString("base64"); },
    "an invalid capturedAt": (body) => { body.capturedAt = "yesterday"; },
    "a missing clientReportId": (body) => { delete body.clientReportId; },
    "a missing page URL": (body) => { body.environment = {}; },
    "a page on another website": (body) => { body.environment = { pageUrl: "http://127.0.0.1:4399/pricing" }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const body = structuredClone(content("invalid"));
    change(body);
    const result = await s.request(reports, { method: "POST", session: collaborator, body });
    assert.equal(result.status, 400, `${name}: ${JSON.stringify(result.data)}`);
  }
  assert.equal((await s.request(reports, { method: "POST", session: collaborator, body: content("invalid", { siteId: "site-framework" }) })).status, 400, "the page must belong to the named website");
  assert.equal((await s.request(reports, { method: "POST", session: collaborator, body: content("invalid", { siteId: "missing" }) })).status, 403);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM reports").get().n, 0, "nothing is stored");

  const accepted = await s.request(reports, { method: "POST", session: collaborator, body: content("valid", { description: undefined, alsoShows: undefined, capturedAt: undefined }) });
  assert.equal(accepted.status, 201, "the note, alsoShows, and capturedAt are optional");
  assert.equal(stored(s, accepted.data.report.id).capturedAt, "2026-10-25T14:02:00Z", "the latest capture's time stands in for capturedAt");
  const bug = await s.request(reports, { method: "POST", session: collaborator, body: payload("bug") });
  assert.equal(bug.status, 201);
  assert.equal(bug.data.report.kind, "bug");
  assert.equal(stored(s, bug.data.report.id).kind, undefined, "bug reports are stored as before");
});

test("the generated description lists the changes and stops before 20,000 characters; no captures means no screenshot", async (t) => {
  const s = await setupEditing(t), collaborator = await s.login("collaborator-a"), member = await s.login("member-a");
  const edits = Array.from({ length: 12 }, (_, index) => textEdit(index + 1, { before: "a".repeat(2000), after: "b".repeat(2000) }));
  const created = await s.request(reports, { method: "POST", session: collaborator, body: content("long", { captures: [], edits }) });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.report.id, data = stored(s, id);
  assert.ok(data.description.length < 20000);
  const listed = data.description.match(/^\d+\. /gm).length;
  assert.ok(listed > 0 && listed < 12);
  assert.ok(data.description.endsWith(`\n\n${12 - listed} more changes are in the report.`), data.description.slice(-80));
  assert.deepEqual(data.edits.length, 12, "every edit stays in the report");

  assert.equal(data.screenshot, false);
  assert.equal(data.original, false);
  assert.deepEqual(imageFile(s, id), { screenshot: false, original: false, captures: {} });
  const detail = (await s.request(reports + "/" + id, { session: member })).data.report;
  assert.equal(detail.imageUrl, undefined);
  assert.deepEqual(detail.captures, []);
  assert.equal((await s.request(reports + "/" + id + "/image", { session: member })).status, 404);

  const big = { id: "x", target: "title", before: "a".repeat(9000), after: "b".repeat(9000) };
  const two = describeChanges("", [{ ...big, number: 1 }, { ...big, id: "y", number: 2 }]);
  assert.ok(two.length < 20000);
  assert.ok(two.endsWith("\n\n1 more change is in the report."));
});

test("content images follow the report's access rules", async (t) => {
  const s = await setupEditing(t);
  const collaborator = await s.login("collaborator-a"), other = await s.login("collaborator-b"), member = await s.login("member-a"), outsider = await s.login("outsider");
  const widget = await s.widget(collaborator);
  const id = (await s.request(reports, { method: "POST", headers: widget, body: content("images") })).data.report.id;
  const bug = (await s.request(reports, { method: "POST", session: collaborator, body: payload("bug") })).data.report.id;
  const path = `${reports}/${id}/content-images`;
  assert.deepEqual(await bytes(s, path + "/c1/after", member), { status: 200, data: base64(after1) });
  assert.deepEqual(await bytes(s, path + "/c1/before", collaborator), { status: 200, data: base64(before1) });
  assert.equal((await bytes(s, path + "/c1/after", other)).status, 404, "another collaborator cannot see the report");
  assert.equal((await bytes(s, path + "/c1/after", outsider)).status, 403);
  assert.equal((await s.request(path + "/c1/after")).status, 401);
  assert.equal((await s.request(path + "/c1/after", { headers: widget })).status, 403, "widget tokens only submit");
  for (const missing of ["/c2/after", "/c1/sideways", "/__proto__/after"]) assert.equal((await bytes(s, path + missing, member)).status, 404, missing);
  assert.equal((await bytes(s, `${reports}/${bug}/content-images/c1/after`, member)).status, 404, "bug reports have no content images");
});

test("the list filters by kind, and a change set lists only the other pages the reader may open", async (t) => {
  const s = await setupEditing(t);
  const collaborator = await s.login("collaborator-a"), other = await s.login("collaborator-b"), member = await s.login("member-a");
  const page = (name, extra = {}) => content("page-" + name, {
    changeSetId: "set-x", pageTitle: "Page " + name, environment: { pageUrl: "http://127.0.0.1:4322/" + name },
    edits: [textEdit(1)], captures: [], ...extra,
  });
  const ids = [];
  for (const name of ["a", "b", "c"]) ids.push((await s.request(reports, { method: "POST", session: collaborator, body: page(name) })).data.report.id);
  const bug = (await s.request(reports, { method: "POST", session: collaborator, body: payload("bug") })).data.report.id;
  const elsewhere = await s.request("/api/projects/project-b/reports", { method: "POST", session: member, body: page("d", { siteId: "site-b", environment: { pageUrl: "http://127.0.0.1:4324/d" } }) });
  assert.equal(elsewhere.status, 201, JSON.stringify(elsewhere.data));

  const list = async (query, session = member) => (await s.request(reports + query, { session })).data;
  assert.equal((await list("")).total, 4);
  const onlyContent = await list("?kind=content");
  assert.deepEqual(new Set(onlyContent.reports.map((report) => report.id)), new Set(ids));
  assert.ok(onlyContent.reports.every((report) => report.kind === "content" && report.pageTitle.startsWith("Page ")));
  const onlyBugs = await list("?kind=bug");
  assert.deepEqual(onlyBugs.reports.map((report) => [report.id, report.kind, report.pageTitle]), [[bug, "bug", undefined]], "reports stored without a kind are bugs");
  assert.equal((await s.request(reports + "?kind=feature", { session: member })).status, 400);
  assert.equal((await s.request(reports + "?kind=bug&kind=content", { session: member })).status, 400);
  assert.equal((await list("?kind=content&search=page-b")).total, 0, "search and kind combine");
  assert.equal((await list("?kind=content&search=/b")).total, 1);

  const changeSet = async (session, id = ids[0]) => (await s.request(reports + "/" + id, { session })).data.report.changeSet;
  assert.deepEqual(await changeSet(member), [
    { id: ids[1], title: "Content changes: Page b", pageUrl: "http://127.0.0.1:4322/b", status: "New" },
    { id: ids[2], title: "Content changes: Page c", pageUrl: "http://127.0.0.1:4322/c", status: "New" },
  ], "the same change set in another project is left out");
  assert.deepEqual((await changeSet(collaborator)).map((report) => report.id), [ids[1], ids[2]]);
  await s.request(`${reports}/${ids[0]}/subscribers`, { method: "POST", session: member, body: { collaboratorId: "collaborator-b" } });
  assert.deepEqual(await changeSet(other), [], "a subscriber to one page does not see the others");
  await s.request(project + "/collaborators/collaborator-b/report-access", { method: "PUT", session: member, body: { reportScope: "all" } });
  assert.deepEqual((await changeSet(other)).map((report) => report.id), [ids[1], ids[2]]);
});

test("each content report queues its own receipt with content wording, and its emails use the content title", async (t) => {
  const s = await setupEditing(t), collaborator = await s.login("collaborator-a"), member = await s.login("member-a");
  const ids = [];
  for (const name of ["Home", "Pricing", "About"])
    ids.push((await s.request(reports, { method: "POST", session: collaborator, body: content("receipt-" + name, { pageTitle: name, edits: [textEdit(1)], captures: [] }) })).data.report.id);
  const bug = (await s.request(reports, { method: "POST", session: collaborator, body: payload("bug") })).data.report.id;
  await s.resumeMail();
  const receipts = s.mail.filter((message) => message.kind === "report-update");
  assert.equal(receipts.length, 4);
  for (const [index, id] of ids.entries()) {
    const sent = receipts.filter((message) => message.reportId === id);
    assert.equal(sent.length, 1, "one receipt per page");
    assert.equal(sent[0].updateType, "manual", "Odin receives the receipt as a manual update");
    assert.equal(sent[0].comment, CONTENT_RECEIPT);
    assert.equal(sent[0].title, "Content changes: " + ["Home", "Pricing", "About"][index]);
    assert.equal(s.store.db.prepare("SELECT json_extract(data,'$.updateType') AS type FROM report_updates WHERE report_id=?").get(id).type, "submitted");
  }
  assert.match(receipts.find((message) => message.reportId === bug).comment, /^We received your bug report\./, "bug receipts keep their wording");

  await s.request(`${reports}/${ids[1]}`, { method: "PATCH", session: member, body: { version: 1, status: "Resolved", customerComment: "Updated on the site." } });
  await s.resumeMail();
  const resolved = s.mail.filter((message) => message.reportId === ids[1] && message.updateType === "status");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].title, "Content changes: Pricing");
});

test("FaultLine gets every edit and at most eight images in the stated order", async (t) => {
  const sends = [];
  const s = await setupEditing(t, { faultlineFetch: async (url, init) => {
    if (init.method === "GET") return Response.json({ ...s.adapter.projectReference("project-a"), reporterOrigin: "http://127.0.0.1:4320", repositorySlug: "acme/site" });
    sends.push(JSON.parse(init.body));
    return Response.json({ incidentId: "inc_content" });
  } });
  const collaborator = await s.login("collaborator-a"), member = await s.login("member-a");
  assert.equal((await s.request(project + "/faultline", { method: "PUT", session: member, body: faultlineConfig })).status, 200);
  // Sent out of order; the newest capture is c4.
  const images = Object.fromEntries(["c1", "c2", "c3", "c4"].map((id, index) => [id, { after: pngOf(400, 600, 10 + index), before: pngOf(400, 600, 100 + index) }]));
  const captures = ["c2", "c4", "c1", "c3"].map((id) => ({ id, capturedAt: `2026-10-25T14:0${id.slice(1)}:00Z`, ...images[id] }));
  const edits = [
    { id: "e1", number: 1, target: "meta-description", before: "", after: "Plans for every team.", status: "applied" },
    ...["c1", "c2", "c3", "c4"].map((capture, index) => textEdit(index + 2, { box: { capture, after: { x: 0, y: 0, w: 400, h: 600 }, before: { x: 10, y: 10, w: 20, h: 20 } } })),
    textEdit(6, { status: "not-found" }),
  ];
  const created = await s.request(reports, { method: "POST", session: collaborator, body: content("four", { captures, edits, alsoShows: ["earlier-report"] }) });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.report.id;
  assert.deepEqual(stored(s, id).captures.map((capture) => capture.id), ["c4", "c3", "c2", "c1"], "captures are stored newest first");
  const sent = await s.request(`${reports}/${id}/faultline`, { method: "POST", session: member, body: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const { evidence, description } = sends[0];
  assert.equal(evidence.screenshot, base64(images.c4.after));
  assert.deepEqual(evidence.screenshots, [images.c4.before, images.c3.after, images.c3.before, images.c2.after, images.c2.before, images.c1.after, images.c1.before].map(base64));
  assert.equal(1 + evidence.screenshots.length, 8);
  assert.deepEqual(evidence.screenshotOrder.slice(0, 3), [{ capture: "c4", side: "after" }, { capture: "c4", side: "before" }, { capture: "c3", side: "after" }]);
  assert.equal(evidence.original, undefined, "the before image goes once, in screenshots");
  assert.deepEqual(evidence.edits, stored(s, id).edits);
  assert.equal(evidence.edits.length, 6);
  assert.equal(evidence.kind, "content");
  assert.equal(evidence.changeSetId, "set-1");
  assert.deepEqual(evidence.alsoShows, ["earlier-report"]);
  assert.deepEqual(evidence.captures[0], { id: "c4", capturedAt: "2026-10-25T14:04:00Z", after: { width: 400, height: 600 }, before: { width: 400, height: 600 } });
  assert.equal(description, stored(s, id).description);
  assert.match(description, /^1\. Meta description\nOriginal: \(empty\)\nNew: Plans for every team\.$/m);
});

test("assistants read content reports, their captures, and filter by kind", async (t) => {
  const s = await setupEditing(t), token = (await s.link("member-a")).access_token, collaborator = await s.login("collaborator-a");
  const later = { id: "c2", capturedAt: "2026-10-25T14:05:00Z", after: pngOf(800, 2000, 30), before: pngOf(800, 2000, 40) };
  const body = content("mcp", { captures: [...content("x").captures, later] });
  body.edits.push(textEdit(3, { box: { ...box, capture: "c2" } }));
  const id = (await s.request(reports, { method: "POST", session: collaborator, body })).data.report.id;
  const sibling = (await s.request(reports, { method: "POST", session: collaborator, body: content("mcp-2", { pageTitle: "About", edits: [textEdit(1)], captures: [] }) })).data.report.id;
  const bug = (await s.request(reports, { method: "POST", session: collaborator, body: payload("bug") })).data.report.id;

  const report = (await s.tool(token, "get_report", { projectId: "project-a", reportId: id })).structuredContent.report;
  assert.equal(report.kind, "content");
  assert.equal(report.changeSetId, "set-1");
  assert.deepEqual(report.changeSet.map((item) => item.id), [sibling]);
  assert.equal(report.pageTitle, "Pricing");
  assert.deepEqual(report.edits, stored(s, id).edits);
  assert.deepEqual(report.captures, [
    { id: "c2", capturedAt: "2026-10-25T14:05:00Z", after: { width: 800, height: 2000 }, before: { width: 800, height: 2000 } },
    { id: "c1", capturedAt: "2026-10-25T14:02:00Z", after: { width: 800, height: 2000 }, before: { width: 800, height: 2000 } },
  ]);
  assert.equal(report.hasScreenshot, true);
  const text = JSON.stringify(report);
  assert.ok(!text.includes("iVBOR") && !text.includes("content-images"), "no image data or image addresses");

  const shot = async (args) => (await s.tool(token, "get_report_screenshot", { projectId: "project-a", reportId: id, ...args }));
  assert.equal((await shot({})).content[0].data, base64(later.after), "the latest capture by default");
  assert.equal((await shot({ variant: "original" })).content[0].data, base64(later.before));
  assert.equal((await shot({ captureId: "c1" })).content[0].data, base64(after1));
  const before = await shot({ captureId: "c1", variant: "original" });
  assert.equal(before.content[0].data, base64(before1));
  assert.deepEqual(before.structuredContent, { reportId: id, variant: "original", captureId: "c1", size: Buffer.from(base64(before1), "base64").length });
  assert.equal((await shot({ captureId: "c9" })).structuredContent.error.code, "NOT_FOUND");
  assert.equal((await s.tool(token, "get_report_screenshot", { projectId: "project-a", reportId: bug, captureId: "c1" })).structuredContent.error.code, "NOT_FOUND");

  const listed = async (kind) => (await s.tool(token, "list_reports", { projectId: "project-a", ...(kind ? { kind } : {}) })).structuredContent.reports;
  assert.deepEqual(new Set((await listed("content")).map((item) => item.id)), new Set([id, sibling]));
  assert.deepEqual((await listed("bug")).map((item) => [item.id, item.kind]), [[bug, "bug"]]);
  assert.equal((await listed()).length, 3);
  assert.ok((await listed()).some((item) => item.kind === "content"));
  assert.equal((await s.tool(token, "list_reports", { projectId: "project-a", kind: "feature" })).structuredContent.error.code, "INVALID_ARGUMENTS");
});

test("the content edit module is served like the bug editor, to any website", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-widget-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ["widget.js", "editor.js", "content.js"]) writeFileSync(join(directory, name), `/* ${name} */`);
  const s = await setupEditing(t, { widgetPath: join(directory, "widget.js") });
  for (const name of ["editor.js", "content.js"]) {
    const response = await fetch(`${s.base}/${name}`, { headers: { Origin: "https://unknown.example" } });
    assert.equal(response.status, 200, name);
    assert.equal(await response.text(), `/* ${name} */`);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.equal((await fetch(`${s.base}/${name}`, { method: "OPTIONS", headers: { Origin: "https://unknown.example" } })).status, 204);
  }
});

test("page text editing is off by default, internal members turn it on, and content reports need it", async (t) => {
  const s = await setup(t), editing = project + "/sites/site-a/editing";
  const collaborator = await s.login("collaborator-a"), member = await s.login("member-a"), token = (await s.link("member-a")).access_token;
  const status = async () => (await s.request("/api/widget/status?projectId=project-a&siteId=site-a", { headers: { Origin: "http://127.0.0.1:4322" } })).data;
  assert.deepEqual(await status(), { reportingEnabled: true, contentEditing: false });
  const refused = await s.request(reports, { method: "POST", session: collaborator, body: content("off-1") });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error.code, "EDITING_DISABLED");
  assert.equal((await s.request(reports, { method: "POST", session: collaborator, body: payload("bug-1") })).status, 201, "bug reports are unaffected");
  assert.equal((await s.request(editing, { method: "PUT", session: collaborator, body: { enabled: true } })).status, 403);
  assert.equal((await s.request(editing, { method: "PUT", session: member, body: { enabled: "yes" } })).status, 400);
  assert.equal((await s.request(editing, { method: "PUT", session: member, body: { enabled: true, extra: 1 } })).status, 400);
  assert.equal((await s.request(project + "/sites/missing/editing", { method: "PUT", session: member, body: { enabled: true } })).status, 404);
  const turnedOn = await s.request(editing, { method: "PUT", session: member, body: { enabled: true } });
  assert.equal(turnedOn.data.project.sites.find((site) => site.id === "site-a").contentEditing, true);
  assert.deepEqual(await status(), { reportingEnabled: true, contentEditing: true });
  const stored = await s.request(reports, { method: "POST", session: collaborator, body: content("on-1") });
  assert.equal(stored.status, 201);
  // Turning editing off refuses new content reports but still acknowledges a retry of a stored one.
  assert.equal((await s.tool(token, "set_website_editing", { projectId: "project-a", siteId: "site-a", enabled: false })).structuredContent.website.contentEditing, false);
  assert.deepEqual(await status(), { reportingEnabled: true, contentEditing: false });
  const replay = await s.request(reports, { method: "POST", session: collaborator, body: content("on-1") });
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.report.id, stored.data.report.id);
  assert.equal((await s.request(reports, { method: "POST", session: collaborator, body: content("off-2") })).data.error.code, "EDITING_DISABLED");
  // Editing the website's addresses keeps the setting, and reporting off hides editing too.
  await s.request(editing, { method: "PUT", session: member, body: { enabled: true } });
  await s.request(project + "/sites/site-a", { method: "PUT", session: member, body: { origin: "http://127.0.0.1:4322", aliases: ["http://localhost:4322"] } });
  assert.equal((await s.request("/api/session", { session: member })).data.projects[0].sites.find((site) => site.id === "site-a").contentEditing, true);
  await s.request(project + "/sites/site-a/reporting", { method: "PUT", session: member, body: { enabled: false } });
  assert.deepEqual(await status(), { reportingEnabled: false, contentEditing: false });
});
