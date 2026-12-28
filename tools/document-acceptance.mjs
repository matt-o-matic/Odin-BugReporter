// Attaches Word, PDF, PowerPoint, and Excel files through the inbox in a real browser, then
// reads them as Markdown and fetches their screenshots as a linked assistant would, over HTTP
// and MCP. Uses an isolated fixture service and synthetic files; no Odin or production access.
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { createApp } from "../backend/src/app.js";
import { fixtureAdapter } from "../backend/src/fixtures.js";

const { chromium } = createRequire(new URL("../widget/package.json", import.meta.url))("playwright");
const channel = process.env.ACCEPT_BROWSER || "chrome";
const base = "http://127.0.0.1:4335";
const fixtures = resolve("backend/test/fixtures/documents");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const evidence = resolve("output/document-acceptance");
mkdirSync(evidence, { recursive: true });
const directory = mkdtempSync(join(tmpdir(), "reporter-documents-"));
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin: base, frontendDirectory: resolve("frontend/dist"), mailer: { async send() {} }, mcp: { clientRedirectOrigins: [] } });
const server = service.app.listen(4335, "127.0.0.1");
await new Promise((done) => server.once("listening", done));
const browser = await chromium.launch({ channel, headless: true });
let checks = 0;
function check(value, label) {
  assert.ok(value, label);
  checks++;
  console.log(`PASS ${label}`);
}
async function signedIn(identityId) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  assert.equal((await context.request.post(base + "/api/dev/login", { data: { identityId } })).status(), 200);
  return context;
}
// Links an assistant for a person through registration, consent, and the token exchange.
async function link(identityId) {
  const redirectUri = "http://127.0.0.1:9/callback", verifier = randomBytes(32).toString("base64url");
  const client = await (await fetch(base + "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Synthetic assistant", redirect_uris: [redirectUri] }) })).json();
  const started = await fetch(base + "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, state: "s", scope: "bugreporter", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: base + "/mcp" }), { redirect: "manual" });
  const cookie = started.headers.get("set-cookie").split(";")[0];
  const page = await (await fetch(new URL(started.headers.get("location"), base), { headers: { Cookie: cookie } })).text();
  const field = (name) => page.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
  const decided = await fetch(base + "/oauth/consent", { method: "POST", redirect: "manual", headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: field("request"), formToken: field("formToken"), decision: "allow", identityId }) });
  const code = new URL(decided.headers.get("location")).searchParams.get("code");
  const tokens = await (await fetch(base + "/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: client.client_id, code_verifier: verifier }) })).json();
  let id = 0;
  return async (name, args) => {
    const response = await (await fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens.access_token }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) })).json();
    assert.ok(response.result, JSON.stringify(response));
    return response.result;
  };
}

try {
  // A collaborator attaches the files with the New bug dialog.
  const reporter = await signedIn("collaborator-a");
  const page = await reporter.newPage(), errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(base + "/?projectId=project-a");
  await page.getByRole("button", { name: "New bug" }).click();
  const dialog = page.getByRole("dialog", { name: "New bug" });
  const input = dialog.locator("input[type=file]");
  const accept = (await input.getAttribute("accept")).split(",");
  check(accept.includes(".xlsx") && accept.includes(".pptx"), "the file picker offers Excel and PowerPoint files");
  await dialog.getByRole("textbox", { name: "What went wrong?" }).fill("Checkout fails after a coupon. Steps, deck, workbook, and PDF attached.");
  const names = ["report.docx", "report.pdf", "deck.pptx", "orders.xlsx", "protected.docx"];
  await input.setInputFiles(names.map((name) => resolve(fixtures, name)));
  await dialog.getByText("5 files").waitFor();
  check((await dialog.getByRole("alert").count()) === 0, "the dialog accepts all five files");
  await dialog.screenshot({ path: resolve(evidence, "new-bug-with-documents.png") });
  await dialog.getByRole("button", { name: "Create bug" }).click();
  await dialog.waitFor({ state: "hidden" });
  const reports = (await (await reporter.request.get(base + "/api/projects/project-a/reports")).json()).reports;
  check(reports.length === 1, "the report was created");
  const reportId = reports[0].id, reportPath = `${base}/api/projects/project-a/reports/${reportId}`;

  // The team sees every file; conversion runs in the background.
  const member = await signedIn("member-a");
  const attachments = async () => (await (await member.request.get(reportPath)).json()).report.attachments;
  check((await attachments()).map((file) => file.name).join() === names.join(), "the inbox lists every attached file");
  await service.resumeDocuments();
  check((await attachments()).map((file) => file.document.status).join() === "ready,ready,ready,ready,failed", "the background pass converted four files and marked the protected one failed");
  const memberPage = await member.newPage();
  await memberPage.goto(`${base}/?projectId=project-a&reportId=${reportId}`);
  await memberPage.getByText("orders.xlsx").first().waitFor();
  await memberPage.screenshot({ path: resolve(evidence, "report-with-documents.png"), fullPage: true });
  check(true, "the report detail shows the workbook");

  // An assistant linked by the member reads the documents and their images over MCP.
  const tool = await link("member-a");
  const args = { projectId: "project-a", reportId };
  const files = (await tool("get_report", args)).structuredContent.report.attachments;
  const id = (name) => files.find((file) => file.name === name).id;
  const headings = { "report.docx": /### What we saw/, "report.pdf": /## Page 2/, "deck.pptx": /## Slide 3: Affected browsers/, "orders.xlsx": /## Sheet 2: Errors/ };
  for (const [name, heading] of Object.entries(headings)) {
    const result = await tool("get_report_attachment_markdown", { ...args, attachmentId: id(name) });
    const text = result.content[0].text;
    check(heading.test(text) && text.includes(`source: "${name}"`), `${name} reads as Markdown with its source and structure`);
    for (const image of result.structuredContent.document.images) {
      const fetched = await tool("get_report_attachment_image", { ...args, attachmentId: id(name), image: image.link });
      const bytes = Buffer.from(fetched.content[1].data, "base64");
      check(text.includes(`](${image.link})`) && fetched.content[1].type === "image" && bytes.subarray(1, 4).toString() === "PNG" && bytes.length === image.size, `${name} links ${image.link}, which the assistant receives as an image`);
    }
  }
  const pictures = (await tool("get_report_attachment_markdown", { ...args, attachmentId: id("report.docx") })).structuredContent.document.images;
  const first = await tool("get_report_attachment_image", { ...args, attachmentId: id("report.docx"), image: pictures[0].name });
  check(sha(Buffer.from(first.content[1].data, "base64")) === sha(readFileSync(resolve(fixtures, "error-dialog.png"))), "the Word screenshot is the original image, byte for byte");
  const locked = await tool("get_report_attachment_markdown", { ...args, attachmentId: id("protected.docx") });
  check(locked.structuredContent.document.error.code === "ENCRYPTED" && !locked.isError, "the password-protected file explains why it has no Markdown");

  // The Markdown opens for the member; its relative image links resolve; others cannot read it.
  const markdownUrl = `${reportPath}/attachments/${id("report.docx")}/markdown`;
  const markdown = await member.request.get(markdownUrl);
  check(markdown.ok() && markdown.headers()["content-type"] === "text/markdown; charset=utf-8", "the inbox serves the Markdown to the team member");
  const image = await member.request.get(new URL("images/image-1.png", markdownUrl).href);
  check(image.ok() && sha(await image.body()) === sha(readFileSync(resolve(fixtures, "error-dialog.png"))), "a relative image link in the Markdown resolves to the screenshot");
  const outsider = await signedIn("collaborator-b");
  check((await outsider.request.get(markdownUrl)).status() === 404, "another collaborator cannot read it");
  check(errors.length === 0, "no page errors");
  console.log(`${checks} document checks passed in ${channel}. Synthetic files, real browser upload, HTTP and MCP reads.`);
} finally {
  await browser.close();
  await service.stopDocuments();
  await new Promise((done) => server.close(done));
  service.close();
  rmSync(directory, { recursive: true, force: true });
}
