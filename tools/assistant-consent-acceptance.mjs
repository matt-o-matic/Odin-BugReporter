// Drives the assistant connection consent page in a real browser, the way a person approves
// ChatGPT: open the authorize link, choose Allow or Deny on the form, and follow the redirect.
// Uses an isolated fixture service and synthetic data; no Odin, ChatGPT, or production access.
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createApp } from "../backend/src/app.js";
import { fixtureAdapter } from "../backend/src/fixtures.js";

const { chromium } = createRequire(new URL("../widget/package.json", import.meta.url))("playwright");
const channel = process.env.ACCEPT_BROWSER || "chrome";
const directory = mkdtempSync(join(tmpdir(), "reporter-consent-"));
const service = createApp({ directory, fixture: true, adapter: fixtureAdapter(), origin: "http://127.0.0.1:4331", mcp: { clientRedirectOrigins: [] } });
const server = service.app.listen(4331, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const base = "http://127.0.0.1:4331", redirectUri = "http://127.0.0.1:9/callback";
const browser = await chromium.launch({ channel, headless: true });
let checks = 0;
function check(value, label) { assert.ok(value, label); checks++; console.log(`PASS ${label}`); }
async function consent(decision) {
  const client = await (await fetch(base + "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Synthetic assistant", redirect_uris: [redirectUri] }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const authorize = base + "/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirectUri, state: "state-" + decision, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: base + "/mcp" });
  const context = await browser.newContext(), page = await context.newPage();
  // The assistant's callback is not running; capture where the browser is sent instead.
  let returned;
  await page.route(redirectUri + "**", (route) => { returned = new URL(route.request().url()); return route.fulfill({ contentType: "text/plain", body: "assistant callback" }); });
  await page.goto(authorize);
  await page.getByRole("heading", { name: /Allow Synthetic assistant to use Bug Reporter/ }).waitFor();
  await page.getByLabel("Local synthetic identity").selectOption("member-a");
  await page.getByRole("button", { name: decision === "allow" ? "Allow" : "Deny", exact: true }).click();
  await page.waitForURL((url) => url.href.startsWith(redirectUri), { timeout: 15000 });
  await context.close();
  return { client, verifier, returned };
}
try {
  const allowed = await consent("allow");
  check(allowed.returned.searchParams.get("code"), "Allow returns an authorization code to the assistant");
  check(allowed.returned.searchParams.get("state") === "state-allow" && allowed.returned.searchParams.get("iss") === base, "state and issuer are returned");
  const tokens = await (await fetch(base + "/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: allowed.returned.searchParams.get("code"), redirect_uri: redirectUri, client_id: allowed.client.client_id, code_verifier: allowed.verifier }) })).json();
  check(tokens.access_token?.startsWith("bra_"), "the code exchanges for tokens");
  const tools = await (await fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens.access_token }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json();
  check(tools.result.tools.length > 0, "the connection can call MCP");
  const denied = await consent("deny");
  check(denied.returned.searchParams.get("error") === "access_denied", "Deny returns access_denied");
  console.log(`${checks} consent checks passed in ${channel}. Synthetic fixtures, real browser form submission.`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  service.close();
  rmSync(directory, { recursive: true, force: true });
}
