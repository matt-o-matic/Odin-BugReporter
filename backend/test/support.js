import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/app.js";
import { fixtureAdapter } from "../src/fixtures.js";

// Shared helpers for the assistant (MCP) and website reporting tests. All data is synthetic,
// mail goes to an in-memory list, and every server listens on loopback only.
export const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9uoAAAAASUVORK5CYII=";
export const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n").toString("base64");
export const payload = (id = "one", overrides = {}) => ({
  clientReportId: id,
  siteId: "site-a",
  capturedAt: "2026-09-17T12:00:00Z",
  description: "Synthetic checkout failure",
  screenshot: png,
  originalScreenshot: png,
  annotations: [],
  logs: Array.from({ length: 5 }, (_, index) => ({ level: "error", args: [`synthetic log ${index}`] })),
  completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 50 },
  environment: { pageUrl: "http://127.0.0.1:4322/cart" },
  ...overrides,
});
// Ports browsers' fetch refuses; a test server never listens on one.
const unsafePorts = new Set([0, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
async function listen(server) {
  for (;;) {
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    if (server.address().port >= 1024 && !unsafePorts.has(server.address().port)) return server.address().port;
    await new Promise((resolve) => server.close(resolve));
  }
}

export async function setup(t, options = {}) {
  const directory = options.directory || mkdtempSync(join(tmpdir(), "reporter-mcp-"));
  let now = options.now ?? Date.parse("2026-09-17T12:00:00Z");
  const adapter = options.adapter || fixtureAdapter(), mail = [];
  const service = createApp({
    directory,
    fixture: true,
    adapter,
    clock: () => now,
    mailer: { async send(message) { mail.push(message); } },
    mcp: { clientRedirectOrigins: [], eventCallbackHosts: [], allowLoopbackCallbacks: true },
    ...options,
  });
  const server = createServer(service.app);
  const base = `http://127.0.0.1:${await listen(server)}`;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await service.stopEvents();
    await new Promise((resolve) => server.close(resolve));
    service.close();
  }
  t.after(async () => {
    await close();
    if (!options.directory) rmSync(directory, { recursive: true, force: true });
  });
  async function request(path, { method = "GET", body, form, session, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : form ? new URLSearchParams(form).toString() : undefined,
    });
    const type = response.headers.get("content-type") || "";
    const data = type.includes("json") ? await response.json() : type.includes("text") ? await response.text() : null;
    return { status: response.status, data, response, location: response.headers.get("location") };
  }
  async function login(id) {
    const result = await request("/api/dev/login", { method: "POST", body: { identityId: id } });
    assert.equal(result.status, 200);
    const cookie = result.response.headers.get("set-cookie").split(";")[0];
    return { cookie, csrf: (await request("/api/session", { headers: { Cookie: cookie } })).data.csrfToken };
  }
  // Connects the reporter the way the widget does and returns its request headers.
  async function widget(session, { siteId = "site-a", origin = "http://127.0.0.1:4322", nonce = "nonce-" + randomBytes(4).toString("hex") } = {}) {
    const binding = { projectId: "project-a", siteId, origin, nonce };
    const authorized = await request("/api/widget/authorize", { method: "POST", session, body: binding });
    assert.equal(authorized.status, 200, JSON.stringify(authorized.data));
    const exchanged = await request("/api/widget/exchange", { method: "POST", body: { ...binding, code: authorized.data.code }, headers: { Origin: origin } });
    assert.equal(exchanged.status, 200);
    return { Origin: origin, Authorization: "Bearer " + exchanged.data.token };
  }
  // Runs the whole assistant connection flow: registration, sign-in, consent, and tokens.
  async function link(identityId = "member-a", { redirectUri = "http://127.0.0.1:9/callback", name = "Synthetic assistant" } = {}) {
    const registered = await request("/oauth/register", { method: "POST", body: { client_name: name, redirect_uris: [redirectUri] } });
    assert.equal(registered.status, 201, JSON.stringify(registered.data));
    const clientId = registered.data.client_id, verifier = randomBytes(32).toString("base64url");
    const authorize = await request("/oauth/authorize?" + new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, state: "state-1", scope: "bugreporter",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: "http://127.0.0.1:4320/mcp",
    }));
    assert.equal(authorize.status, 302, authorize.data);
    const cookie = authorize.response.headers.get("set-cookie").split(";")[0];
    const consent = await request(authorize.location, { headers: { Cookie: cookie } });
    assert.equal(consent.status, 200);
    const formToken = consent.data.match(/name="formToken" value="([^"]+)"/)[1], requestToken = consent.data.match(/name="request" value="([^"]+)"/)[1];
    const decided = await request("/oauth/consent", { method: "POST", headers: { Cookie: cookie }, form: { request: requestToken, formToken, decision: "allow", identityId } });
    assert.equal(decided.status, 302, decided.data);
    const code = new URL(decided.location).searchParams.get("code");
    const tokens = await request("/oauth/token", { method: "POST", form: { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier } });
    assert.equal(tokens.status, 200, JSON.stringify(tokens.data));
    return { clientId, redirectUri, ...tokens.data };
  }
  let rpcId = 0;
  async function rpc(token, method, params, headers = {}) {
    const result = await request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: ++rpcId, method, ...(params !== undefined ? { params } : {}) }, headers: { Authorization: "Bearer " + token, ...headers } });
    return result.data;
  }
  async function tool(token, name, args = {}) {
    const response = await rpc(token, "tools/call", { name, arguments: args });
    assert.ok(response.result, JSON.stringify(response));
    return response.result;
  }
  return {
    ...service, base, directory, adapter, mail, request, login, widget, link, rpc, tool, close,
    advance: (value) => { now += value; },
    now: () => now,
  };
}

// A loopback webhook receiver that checks Standard Webhooks signatures independently.
export async function receiver(t, respond = () => 200) {
  const received = [];
  let secret;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8"), id = req.headers["webhook-id"], timestamp = req.headers["webhook-timestamp"];
      const expected = secret && "v1," + createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${timestamp}.${body}`).digest("base64");
      const entry = { headers: req.headers, body: JSON.parse(body), valid: expected === req.headers["webhook-signature"] };
      received.push(entry);
      const answer = respond(entry);
      const status = typeof answer === "number" ? answer : answer.status;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(entry.body.type === "verification" && answer.echo !== false ? { challenge: entry.body.challenge } : {}));
    });
  });
  const url = `http://127.0.0.1:${await listen(server)}/events`;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url, received,
    events: () => received.filter((entry) => entry.body.type !== "verification"),
    secret(value = "whsec_" + randomBytes(32).toString("base64")) { secret = value; return value; },
  };
}
