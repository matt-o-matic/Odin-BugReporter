import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { createApp } from "../src/app.js";
import { createMcpOAuth } from "../src/mcp/oauth.js";
import { fixtureAdapter } from "../src/fixtures.js";
import { toolCatalog } from "../src/mcp/server.js";
import { setup, payload, pdf, png } from "./support.js";

const project = "/api/projects/project-a";
const faultlineConfig = { origin: "https://faultline.example.test", organizationId: "org_test", sourceId: "odin_test", token: "a".repeat(43) };

test("assistant access is off unless configured", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reporter-off-"));
  const service = createApp({ directory, fixture: true, adapter: fixtureAdapter() });
  const server = service.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); service.close(); rmSync(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const path of ["/mcp", "/oauth/register", "/oauth/token"])
    assert.equal((await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404, path);
  assert.equal((await fetch(base + "/.well-known/oauth-authorization-server")).status, 404);
});

test("discovery metadata and unauthenticated MCP requests point clients to OAuth", async (t) => {
  const s = await setup(t);
  const unauthenticated = await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.response.headers.get("www-authenticate"), /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:4320\/\.well-known\/oauth-protected-resource\/mcp", scope="bugreporter"$/);
  const invalid = await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers: { Authorization: "Bearer bra_forged" } });
  assert.equal(invalid.status, 401);
  assert.match(invalid.response.headers.get("www-authenticate"), /error="invalid_token"/);
  const resource = (await s.request("/.well-known/oauth-protected-resource/mcp")).data;
  assert.deepEqual(resource.authorization_servers, ["http://127.0.0.1:4320"]);
  assert.equal(resource.resource, "http://127.0.0.1:4320/mcp");
  const server = (await s.request("/.well-known/oauth-authorization-server")).data;
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(server.registration_endpoint, "http://127.0.0.1:4320/oauth/register");
  assert.equal((await s.request("/mcp")).status, 405, "no server-sent event stream");
});

test("client registration and authorization refuse unapproved redirects, missing PKCE, and wrong resources", async (t) => {
  const s = await setup(t, { mcp: { clientRedirectOrigins: ["https://assistant.example"], eventCallbackHosts: [] } });
  for (const redirect_uris of [["https://evil.example/cb"], ["https://assistant.example/cb#frag"], [], "https://assistant.example/cb"])
    assert.equal((await s.request("/oauth/register", { method: "POST", body: { redirect_uris } })).status, 400, JSON.stringify(redirect_uris));
  const substituted = await s.request("/oauth/register", { method: "POST", body: { redirect_uris: ["https://assistant.example/cb"], token_endpoint_auth_method: "client_secret_post", grant_types: ["authorization_code", "client_credentials"] } });
  assert.equal(substituted.status, 201, "requested client authentication is replaced, not refused");
  assert.equal(substituted.data.token_endpoint_auth_method, "none");
  assert.deepEqual(substituted.data.grant_types, ["authorization_code", "refresh_token"]);
  assert.equal(substituted.data.client_secret, undefined);
  assert.equal((await s.request("/oauth/register", { method: "POST", body: { redirect_uris: ["https://assistant.example/cb"], response_types: ["token"] } })).status, 400);
  const client = (await s.request("/oauth/register", { method: "POST", body: { client_name: "<b>Assistant</b>", redirect_uris: ["https://assistant.example/cb"] } })).data;
  const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
  const authorize = (params) => s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: "https://assistant.example/cb", code_challenge: challenge, code_challenge_method: "S256", state: "s", ...params }));
  const unknown = await authorize({ redirect_uri: "https://assistant.example/other" });
  assert.equal(unknown.status, 400, "an unregistered redirect gets a page, never a redirect");
  assert.equal(unknown.location, null);
  assert.equal((await authorize({ client_id: "brc_missing" })).status, 400);
  for (const [params, error] of [[{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge: "" }, "invalid_request"], [{ scope: "admin" }, "invalid_scope"], [{ resource: "https://other.example/mcp" }, "invalid_target"], [{ response_type: "token" }, "unsupported_response_type"]]) {
    const result = await authorize(params);
    assert.equal(result.status, 302);
    const target = new URL(result.location);
    assert.equal(target.origin, "https://assistant.example");
    assert.equal(target.searchParams.get("error"), error);
    assert.equal(target.searchParams.get("state"), "s");
  }
  const started = await authorize({});
  const consent = await s.request(started.location, { headers: { Cookie: started.response.headers.get("set-cookie").split(";")[0] } });
  assert.match(consent.data, /&lt;b&gt;Assistant&lt;\/b&gt;/, "client names are escaped");
  assert.match(consent.response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(consent.response.headers.get("content-security-policy"), /form-action 'self' https:\/\/assistant\.example/);
  assert.equal((await s.request(started.location)).status, 400, "consent requires the browser that started the request");
});

test("a client on the person's computer signs in through a loopback address on any port", async (t) => {
  const s = await setup(t);
  // Claude Code registers http://localhost:<port>/callback; a later sign-in may listen on another port.
  const client = (await s.request("/oauth/register", { method: "POST", body: { client_name: "Claude Code (bug-reporter)", redirect_uris: ["http://localhost:49161/callback"] } })).data;
  const verifier = randomBytes(32).toString("base64url");
  const authorize = (redirect_uri) => s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
  for (const uri of ["http://localhost:50000/other", "http://127.0.0.1:50000/callback", "https://localhost:50000/callback", "http://localhost:50000/callback?x=1"])
    assert.equal((await authorize(uri)).status, 400, uri + " must match the registered host, path, and query");
  const started = await authorize("http://localhost:50000/callback");
  assert.equal(started.status, 302);
  const cookie = started.response.headers.get("set-cookie").split(";")[0];
  const consent = await s.request(started.location, { headers: { Cookie: cookie } });
  assert.match(consent.data, /An application on this computer \(http:\/\/localhost:50000\)/);
  assert.match(consent.response.headers.get("content-security-policy"), /form-action 'self' http:\/\/localhost:50000/);
  const fields = { request: consent.data.match(/name="request" value="([^"]+)"/)[1], formToken: consent.data.match(/name="formToken" value="([^"]+)"/)[1] };
  const decided = await s.request("/oauth/consent", { method: "POST", headers: { Cookie: cookie }, form: { ...fields, decision: "allow", identityId: "member-a" } });
  const target = new URL(decided.location);
  assert.equal(target.origin + target.pathname, "http://localhost:50000/callback");
  const exchange = (redirect_uri) => s.request("/oauth/token", { method: "POST", form: { grant_type: "authorization_code", code: target.searchParams.get("code"), redirect_uri, client_id: client.client_id, code_verifier: verifier } });
  assert.equal((await exchange("http://localhost:50000/callback")).status, 200, "the token request names the port it signed in on");
  // Outside fixture mode, loopback addresses are refused unless BUGREPORTER_MCP_LOOPBACK_REDIRECTS allows them.
  for (const allowLoopbackRedirects of [false, true]) {
    const app = express();
    app.use(express.json());
    createMcpOAuth({ app, store: s.store, clock: Date.now, origin: "https://bugs.example", secure: true, fixture: false, adapter: {}, authenticate: () => {}, accessFor: () => {}, startOdin: () => {}, redirectOrigins: ["https://chatgpt.com"], allowLoopbackRedirects });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:33418/callback"] }) });
    await new Promise((resolve) => server.close(resolve));
    assert.equal(response.status, allowLoopbackRedirects ? 201 : 400);
  }
  // HTTPS redirects still match exactly, port included.
  const hosted = await setup(t, { mcp: { clientRedirectOrigins: ["https://assistant.example"], eventCallbackHosts: [] } });
  const web = (await hosted.request("/oauth/register", { method: "POST", body: { redirect_uris: ["https://assistant.example/cb"] } })).data;
  assert.equal((await hosted.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: web.client_id, redirect_uri: "https://assistant.example:8443/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }))).status, 400);
});

test("a 2026-07-28 client is served statelessly with complete results, caching hints, and checked headers", async (t) => {
  const s = await setup(t), { access_token: token } = await s.link();
  // As Claude Code sends it: the revision in _meta and in the headers, with no initialize.
  const send = (method, params = {}, headers = {}) => s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "claude-code", version: "2" } } } },
    headers: { Authorization: "Bearer " + token, "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, ...(params.name ? { "Mcp-Name": params.name } : {}), ...headers } });
  const serverInfo = { name: "bug-reporter", title: "Bug Reporter", version: "0.1.0" };
  const discover = (await send("server/discover")).data.result;
  assert.deepEqual({ ...discover, instructions: undefined }, { resultType: "complete", ttlMs: 300000, cacheScope: "private", supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
    capabilities: { tools: { listChanged: false }, events: {} }, instructions: undefined, _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } });
  const listed = (await send("tools/list")).data.result;
  assert.equal(listed.resultType, "complete");
  assert.equal(listed.ttlMs, 300000);
  assert.equal(listed.cacheScope, "private");
  assert.deepEqual(listed._meta, { "io.modelcontextprotocol/serverInfo": serverInfo });
  assert.equal(listed.tools.length, toolCatalog().length);
  const called = (await send("tools/call", { name: "list_projects", arguments: {} })).data.result;
  assert.equal(called.resultType, "complete");
  assert.equal(called.ttlMs, undefined, "tool results are not cacheable");
  assert.ok(called.structuredContent.projects.length);
  assert.equal((await send("tools/call", { name: "list_projects", arguments: {} }, { "Mcp-Name": "=?base64?" + Buffer.from("list_projects").toString("base64") + "?=" })).status, 200, "a Base64 Mcp-Name is decoded");
  for (const method of ["ping", "events/list"]) assert.equal((await send(method)).data.result.resultType, "complete", method);

  const unknown = await send("nope");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error.code, -32601);
  for (const [params, headers] of [[{}, { "Mcp-Method": "tools/call" }], [{ name: "list_projects", arguments: {} }, { "Mcp-Name": "get_report" }], [{}, { "MCP-Protocol-Version": "2025-11-25" }]]) {
    const mismatch = await send(params.name ? "tools/call" : "tools/list", params, headers);
    assert.equal(mismatch.status, 400, JSON.stringify(headers));
    assert.equal(mismatch.data.error.code, -32020);
  }
  const future = await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01", "io.modelcontextprotocol/clientCapabilities": {} } } },
    headers: { Authorization: "Bearer " + token, "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/list" } });
  assert.equal(future.status, 400);
  assert.deepEqual(future.data.error.data, { supported: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"], requested: "2099-01-01" });
});

test("consent, code exchange, refresh rotation, reuse detection, revocation, and the inbox connection list", async (t) => {
  const s = await setup(t);
  const linked = await s.link("member-a");
  assert.match(linked.access_token, /^bra_/);
  assert.equal(linked.token_type, "Bearer");
  assert.equal((await s.rpc(linked.access_token, "ping")).result !== undefined, true);

  // Codes are single use and bound to the verifier.
  const second = await s.request("/oauth/register", { method: "POST", body: { redirect_uris: ["http://127.0.0.1:9/cb"] } });
  const verifier = randomBytes(32).toString("base64url");
  const started = await s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: second.data.client_id, redirect_uri: "http://127.0.0.1:9/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
  const cookie = started.response.headers.get("set-cookie").split(";")[0];
  const page = (await s.request(started.location, { headers: { Cookie: cookie } })).data;
  const fields = { request: page.match(/name="request" value="([^"]+)"/)[1], formToken: page.match(/name="formToken" value="([^"]+)"/)[1] };
  assert.equal((await s.request("/oauth/consent", { method: "POST", headers: { Cookie: cookie }, form: { ...fields, formToken: "wrong", decision: "allow", identityId: "member-a" } })).status, 400);
  assert.equal((await s.request("/oauth/consent", { method: "POST", headers: { Cookie: cookie }, form: { ...fields, decision: "allow", identityId: "collaborator-a" } })).status, 400, "collaborators cannot link an assistant");
  const restarted = await s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: second.data.client_id, redirect_uri: "http://127.0.0.1:9/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
  const cookie2 = restarted.response.headers.get("set-cookie").split(";")[0], page2 = (await s.request(restarted.location, { headers: { Cookie: cookie2 } })).data;
  const fields2 = { request: page2.match(/name="request" value="([^"]+)"/)[1], formToken: page2.match(/name="formToken" value="([^"]+)"/)[1] };
  const code = new URL((await s.request("/oauth/consent", { method: "POST", headers: { Cookie: cookie2 }, form: { ...fields2, decision: "allow", identityId: "member-b" } })).location).searchParams.get("code");
  const exchange = (form) => s.request("/oauth/token", { method: "POST", form: { grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:9/cb", client_id: second.data.client_id, code_verifier: verifier, ...form } });
  assert.equal((await exchange({ code_verifier: randomBytes(32).toString("base64url") })).data.error, "invalid_grant", "wrong verifier");
  assert.equal((await exchange({})).data.error, "invalid_grant", "a code that failed once is spent");

  // Denying returns access_denied and ends the linked session.
  const denied = await s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: second.data.client_id, redirect_uri: "http://127.0.0.1:9/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: "d" }));
  const cookie3 = denied.response.headers.get("set-cookie").split(";")[0], page3 = (await s.request(denied.location, { headers: { Cookie: cookie3 } })).data;
  const refused = await s.request("/oauth/consent", { method: "POST", headers: { Cookie: cookie3 }, form: { request: page3.match(/name="request" value="([^"]+)"/)[1], formToken: page3.match(/name="formToken" value="([^"]+)"/)[1], decision: "deny" } });
  assert.equal(new URL(refused.location).searchParams.get("error"), "access_denied");

  // Refresh tokens rotate; presenting a used one ends the connection.
  const refresh = (token, clientId = linked.clientId) => s.request("/oauth/token", { method: "POST", form: { grant_type: "refresh_token", refresh_token: token, client_id: clientId } });
  assert.equal((await refresh(linked.refresh_token, second.data.client_id)).data.error, "invalid_grant", "bound to its client");
  const rotated = await refresh(linked.refresh_token);
  assert.equal(rotated.status, 200);
  assert.equal((await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + linked.access_token } })).status, 401, "the previous access token ends");
  assert.ok((await s.rpc(rotated.data.access_token, "ping")).result);
  assert.equal((await refresh(linked.refresh_token)).data.error, "invalid_grant");
  assert.equal((await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + rotated.data.access_token } })).status, 401, "reuse revoked the connection");

  // Access tokens expire after an hour.
  const fresh = await s.link("member-a");
  s.advance(3600001);
  assert.equal((await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + fresh.access_token } })).status, 401);
  const renewed = await refresh(fresh.refresh_token, fresh.clientId);
  assert.equal(renewed.status, 200);

  // The person sees and disconnects their own connections; others cannot.
  const member = await s.login("member-a"), other = await s.login("member-b");
  const listed = (await s.request("/api/assistant-connections", { session: member })).data.connections;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].clientName, "Synthetic assistant");
  assert.equal((await s.request("/api/assistant-connections", { session: other })).data.connections.length, 1, "member-b sees only their own");
  assert.equal((await s.request("/api/assistant-connections/" + listed[0].id, { method: "DELETE", session: other })).status, 404);
  assert.equal((await s.request("/api/assistant-connections/" + listed[0].id, { method: "DELETE", session: member })).status, 200);
  assert.equal((await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + renewed.data.access_token } })).status, 401);
  assert.equal((await refresh(renewed.data.refresh_token, fresh.clientId)).data.error, "invalid_grant");

  // RFC 7009 revocation always answers 200 and ends the connection.
  const last = await s.link("member-a");
  assert.equal((await s.request("/oauth/revoke", { method: "POST", form: { token: last.refresh_token } })).status, 200);
  assert.equal((await s.request("/oauth/revoke", { method: "POST", form: { token: "unknown" } })).status, 200);
  assert.equal((await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + last.access_token } })).status, 401);
});

test("the MCP protocol surface: discovery, initialization, tool catalog, notifications, and malformed requests", async (t) => {
  const s = await setup(t), { access_token: token } = await s.link();
  const discover = (await s.rpc(token, "server/discover")).result;
  assert.equal(discover.resultType, "complete");
  assert.ok(discover.supportedVersions.includes("2026-07-28"));
  assert.deepEqual(Object.keys(discover.capabilities).sort(), ["events", "tools"]);
  // The legacy handshake never answers with a modern revision.
  assert.equal((await s.rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result.protocolVersion, "2025-06-18");
  assert.equal((await s.rpc(token, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-11-25");
  assert.equal((await s.rpc(token, "initialize", { protocolVersion: "2026-07-28", capabilities: {} }, { "MCP-Protocol-Version": "2026-07-28" })).result.protocolVersion, "2025-11-25");
  assert.equal((await s.rpc(token, "tools/list", undefined, { "MCP-Protocol-Version": "2025-11-25" })).result.resultType, undefined, "legacy results keep their shape");
  const tools = (await s.rpc(token, "tools/list")).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), toolCatalog().map((tool) => tool.name));
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
  }
  const names = tools.map((tool) => tool.name);
  for (const absent of ["remove_website", "delete_website", "set_faultline_automatic_sending", "send_customer_update"])
    assert.ok(!names.includes(absent), absent);
  assert.ok(tools.filter((tool) => tool.annotations.readOnlyHint).every((tool) => /^(list|get)_/.test(tool.name)));
  assert.equal((await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" }, headers: { Authorization: "Bearer " + token } })).status, 202);
  assert.equal((await s.rpc(token, "nope")).error.code, -32601);
  assert.equal((await s.rpc(token, "tools/call", { name: "nope", arguments: {} })).error.code, -32602);
  const batch = await s.request("/mcp", { method: "POST", body: [{ jsonrpc: "2.0", id: 1, method: "ping" }], headers: { Authorization: "Bearer " + token } });
  assert.equal(batch.status, 400);
  const unsupported = await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + token, "MCP-Protocol-Version": "1999-01-01" } });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.data.error.code, -32022);
  assert.deepEqual(unsupported.data.error.data, { supported: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"], requested: "1999-01-01" });
  assert.ok((await s.rpc(token, "ping", undefined, { "MCP-Protocol-Version": "2025-06-18" })).result);
  const browser = await s.request("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { Authorization: "Bearer " + token, Origin: "https://evil.example" } });
  assert.equal(browser.status, 403, "browser origins other than the inbox are refused");
});

test("tools enforce the linked person's own project access, including access removed in Odin", async (t) => {
  const s = await setup(t);
  const memberA = (await s.link("member-a")).access_token, memberB = (await s.link("member-b")).access_token, outsider = (await s.link("outsider")).access_token;
  const projects = (await s.tool(memberA, "list_projects")).structuredContent;
  assert.deepEqual(projects.projects.map((p) => p.id), ["project-a", "project-b"]);
  assert.equal(projects.you.name, "Alex Morgan");
  assert.equal(JSON.stringify(projects).includes("csrf"), false, "no session secrets");
  assert.deepEqual((await s.tool(memberB, "list_projects")).structuredContent.projects.map((p) => p.id), ["project-a"]);
  assert.deepEqual((await s.tool(outsider, "list_projects")).structuredContent.projects, []);
  for (const [token, name, args] of [
    [memberB, "list_reports", { projectId: "project-b" }],
    [outsider, "list_reports", { projectId: "project-a" }],
    [memberB, "set_website_reporting", { projectId: "project-b", siteId: "site-b", enabled: false }],
    [memberB, "rename_project", { projectId: "project-b", name: "Taken over" }],
    [memberB, "list_contributors", { projectId: "project-b" }],
    [outsider, "save_website", { projectId: "project-a", siteId: "new", origin: "https://new.example" }],
  ]) {
    const result = await s.tool(token, name, args);
    assert.equal(result.isError, true, name);
    assert.equal(result.structuredContent.error.code, "PROJECT_ACCESS_DENIED", name);
  }
  const collaborator = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "x", description: "Synthetic" } })).data.report;
  assert.equal((await s.tool(memberB, "get_report", { projectId: "project-a", reportId: report.id })).isError, undefined);
  // Odin removes member-b from the project: the next call is refused, as in the inbox.
  s.adapter.memberships.set("member-b", []);
  const removed = await s.tool(memberB, "get_report", { projectId: "project-a", reportId: report.id });
  assert.equal(removed.structuredContent.error.code, "PROJECT_ACCESS_DENIED");
  // An Odin outage is reported, not treated as access.
  const getAccess = s.adapter.getAccess;
  s.adapter.getAccess = async () => { throw new Error("Synthetic outage"); };
  assert.equal((await s.tool(memberA, "list_projects")).structuredContent.error.code, "IDENTITY_UNAVAILABLE");
  s.adapter.getAccess = getAccess;
  const invalid = await s.tool(memberA, "list_reports", { projectId: "project-a", status: ["Done"] });
  assert.equal(invalid.structuredContent.error.code, "INVALID_ARGUMENTS");
  assert.equal((await s.tool(memberA, "list_reports", { projectId: "project-a", extra: 1 })).structuredContent.error.code, "INVALID_ARGUMENTS");
  assert.equal((await s.tool(memberA, "get_report", { projectId: "project-a", reportId: "missing" })).structuredContent.error.code, "NOT_FOUND");
});

test("an assistant that only reads keeps its Odin session alive, while inbox reads still do not count", async (t) => {
  // Models Odin's reporting session: it ends 30 days after the last activity Bug Reporter
  // reports, and Odin then answers 401.
  const adapter = fixtureAdapter(), getAccess = adapter.getAccess, DAY = 86400000, expires = new Map(), seen = [];
  let s;
  adapter.getAccess = async (identity, { activity = false } = {}) => {
    seen.push({ id: identity.id, activity });
    if (!expires.has(identity.id)) expires.set(identity.id, s.now() + 30 * DAY);
    if (s.now() >= expires.get(identity.id)) throw Object.assign(new Error("Synthetic expired session"), { status: 401 });
    if (activity) expires.set(identity.id, s.now() + 30 * DAY);
    return getAccess(identity);
  };
  s = await setup(t, { adapter });
  let linked = await s.link("member-a");
  const { clientId } = linked;
  for (let round = 1; round <= 3; round += 1) {
    s.advance(20 * DAY);
    linked = (await s.request("/oauth/token", { method: "POST", form: { grant_type: "refresh_token", refresh_token: linked.refresh_token, client_id: clientId } })).data;
    const listed = await s.tool(linked.access_token, "list_reports", { projectId: "project-a" });
    assert.equal(listed.isError, undefined, `day ${round * 20}: ${JSON.stringify(listed.structuredContent)}`);
    assert.equal(seen.at(-1).activity, true);
  }
  const inbox = await s.login("member-b");
  assert.equal((await s.request(project + "/reports", { session: inbox })).status, 200);
  assert.deepEqual(seen.at(-1), { id: "member-b", activity: false }, "an inbox read is not activity");
});

test("when Odin ends the session behind a connection, the connection ends and the client is told to sign in again", async (t) => {
  const s = await setup(t), linked = await s.link("member-a"), other = await s.link("member-b");
  const getAccess = s.adapter.getAccess;
  s.adapter.getAccess = async (identity, options) => {
    if (identity.id === "member-a") throw Object.assign(new Error("Synthetic ended session"), { status: 401 });
    return getAccess(identity, options);
  };
  const call = (token) => s.request("/mcp", { method: "POST", headers: { Authorization: "Bearer " + token }, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_projects", arguments: {} } } });
  const ended = await call(linked.access_token);
  assert.equal(ended.status, 401);
  assert.match(ended.response.headers.get("www-authenticate"), /error="invalid_token"/);
  assert.match(ended.response.headers.get("www-authenticate"), /resource_metadata=/);
  assert.equal((await call(linked.access_token)).status, 401, "the access token no longer works");
  const refreshed = await s.request("/oauth/token", { method: "POST", form: { grant_type: "refresh_token", refresh_token: linked.refresh_token, client_id: linked.clientId } });
  assert.equal(refreshed.data.error, "invalid_grant", "the client has to sign in again");
  assert.equal((await call(other.access_token)).status, 200, "other connections are unaffected");
  // Other failures stay tool errors and leave the connection in place.
  s.adapter.getAccess = async () => { throw new Error("Synthetic outage"); };
  const outage = await call(other.access_token);
  assert.equal(outage.status, 200);
  assert.equal(outage.data.result.structuredContent.error.code, "IDENTITY_UNAVAILABLE");
  s.adapter.getAccess = getAccess;
  assert.equal((await s.tool(other.access_token, "list_projects")).isError, undefined);
});

test("listing, searching, filtering, and paging reports, and reading details, logs, screenshots, and files", async (t) => {
  const s = await setup(t), token = (await s.link("member-a")).access_token;
  const collaborator = await s.login("collaborator-a"), member = await s.login("member-a"), widget = await s.widget(collaborator);
  const created = [];
  for (let index = 0; index < 5; index++) {
    created.push((await s.request(project + "/reports", { method: "POST", headers: widget, body: payload("r" + index, { description: index === 3 ? "Payment gateway timeout" : "Synthetic failure " + index }) })).data.report);
    s.advance(60000);
  }
  const withFile = (await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "file", description: "Has files", attachments: [{ name: "steps.pdf", data: pdf }, { name: "shot.png", data: png.slice(22) }] } })).data.report;
  await s.request(project + "/reports/" + created[0].id, { method: "PATCH", session: member, body: { version: 1, status: "Triaged", priority: "High" } });
  const page1 = (await s.tool(token, "list_reports", { projectId: "project-a", limit: 2 })).structuredContent;
  assert.equal(page1.total, 6);
  assert.equal(page1.reports.length, 2);
  assert.equal(page1.nextOffset, 2);
  assert.equal(page1.reports[0].id, withFile.id, "newest first");
  const last = (await s.tool(token, "list_reports", { projectId: "project-a", limit: 4, offset: 4 })).structuredContent;
  assert.equal(last.reports.length, 2);
  assert.equal(last.nextOffset, null);
  assert.equal((await s.tool(token, "list_reports", { projectId: "project-a", sort: "oldest", limit: 1 })).structuredContent.reports[0].id, created[0].id);
  assert.deepEqual((await s.tool(token, "list_reports", { projectId: "project-a", search: "gateway" })).structuredContent.reports.map((r) => r.id), [created[3].id]);
  assert.deepEqual((await s.tool(token, "list_reports", { projectId: "project-a", status: ["Triaged"], priority: ["High"] })).structuredContent.reports.map((r) => r.id), [created[0].id]);
  assert.equal((await s.tool(token, "list_reports", { projectId: "project-a", assignee: ["unassigned"] })).structuredContent.total, 6);
  assert.equal((await s.tool(token, "list_reports", { projectId: "project-a", from: "2026-09-17T12:02:00Z", to: "2026-09-17T12:03:30Z" })).structuredContent.total, 2);
  assert.equal((await s.tool(token, "list_reports", { projectId: "project-a", from: "yesterday" })).structuredContent.error.code, "INVALID_ARGUMENTS");
  assert.equal((await s.tool(token, "list_reports", { projectId: "project-a", limit: 101 })).structuredContent.error.code, "INVALID_ARGUMENTS");

  const detail = (await s.tool(token, "get_report", { projectId: "project-a", reportId: created[0].id })).structuredContent.report;
  assert.equal(detail.logCount, 5);
  assert.equal(detail.logs, undefined, "logs are paged separately");
  assert.equal(detail.hasScreenshot, true);
  assert.equal(detail.hasOriginalScreenshot, true);
  assert.equal(detail.imageUrl, undefined);
  assert.ok(Array.isArray(detail.comments), "internal comments are included for members");
  const logs = (await s.tool(token, "get_report_logs", { projectId: "project-a", reportId: created[0].id, offset: 3, limit: 1 })).structuredContent;
  assert.deepEqual(logs.logs, [{ level: "error", args: ["synthetic log 3"] }]);
  assert.equal(logs.nextOffset, 4);
  const shot = await s.tool(token, "get_report_screenshot", { projectId: "project-a", reportId: created[0].id, variant: "original" });
  assert.equal(shot.content[0].type, "image");
  assert.equal(shot.content[0].data, png.slice(22));
  const noShot = await s.tool(token, "get_report_screenshot", { projectId: "project-a", reportId: withFile.id });
  assert.equal(noShot.structuredContent.error.code, "NOT_FOUND");
  const files = (await s.tool(token, "get_report", { projectId: "project-a", reportId: withFile.id })).structuredContent.report.attachments;
  assert.deepEqual(files.map((file) => Object.keys(file).sort()), [["document", "id", "mediaType", "name", "size"], ["id", "mediaType", "name", "size"]]);
  assert.equal(files[0].document.format, "pdf", "documents carry their conversion status; images do not");
  const document = await s.tool(token, "get_report_attachment", { projectId: "project-a", reportId: withFile.id, attachmentId: files[0].id });
  assert.equal(document.content[1].type, "resource");
  assert.equal(document.content[1].resource.blob, pdf);
  assert.equal(document.content[1].resource.mimeType, "application/pdf");
  const image = await s.tool(token, "get_report_attachment", { projectId: "project-a", reportId: withFile.id, attachmentId: files[1].id });
  assert.equal(image.content[1].type, "image");
  assert.equal((await s.tool(token, "get_report_attachment", { projectId: "project-a", reportId: created[0].id, attachmentId: files[0].id })).structuredContent.error.code, "NOT_FOUND", "files are scoped to their report");
});

test("report edits, closing, reopening, comments, and explicit FaultLine sending use the inbox rules", async (t) => {
  let incidents = 0;
  const s = await setup(t, {
    faultlineFetch: async (url, init) => {
      if (init.method === "GET") {
        if (url.pathname.endsWith("/resolution")) return Response.json({ reportId: url.pathname.split("/").at(-2), incidentId: "inc_x", merged: false });
        return Response.json({ ...s.adapter.projectReference("project-a"), reporterOrigin: "http://127.0.0.1:4320", repositorySlug: "acme/site" });
      }
      incidents++;
      return Response.json({ incidentId: "inc_" + JSON.parse(init.body).reportId });
    },
  });
  const token = (await s.link("member-a")).access_token, member = await s.login("member-a"), collaborator = await s.login("collaborator-a");
  const report = (await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "edit", description: "Synthetic edit target" } })).data.report;
  const args = { projectId: "project-a", reportId: report.id };
  const updatesBefore = s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n;
  assert.equal((await s.tool(token, "update_report", { ...args, version: 1 })).structuredContent.error.code, "INVALID_UPDATE");
  assert.equal((await s.tool(token, "update_report", { ...args, version: 1, assigneeId: "collaborator-a" })).structuredContent.error.code, "INVALID_ASSIGNEE");
  const updated = (await s.tool(token, "update_report", { ...args, version: 1, status: "Triaged", priority: "Urgent", assigneeId: "member-b" })).structuredContent.report;
  assert.deepEqual([updated.status, updated.priority, updated.assigneeId, updated.version], ["Triaged", "Urgent", "member-b", 2]);
  assert.equal((await s.tool(token, "update_report", { ...args, version: 1, status: "New" })).structuredContent.error.code, "VERSION_CONFLICT");
  assert.equal((await s.tool(token, "update_report", { ...args, version: 2, customerComment: "hi" })).structuredContent.error.code, "INVALID_ARGUMENTS", "assistants cannot write reporter-facing text");
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n, updatesBefore, "triage sends no reporter email");
  const closed = (await s.tool(token, "close_report", { ...args, version: 2 })).structuredContent.report;
  assert.equal(closed.status, "Closed");
  const updates = s.store.db.prepare("SELECT data FROM report_updates ORDER BY created,rowid").all().map((row) => JSON.parse(row.data));
  assert.equal(updates.length, updatesBefore + 1, "closing queues exactly the inbox's closure update");
  assert.equal(updates.at(-1).status, "Closed");
  assert.equal(updates.at(-1).comment, "");
  assert.equal(updates.at(-1).authorName, "Alex Morgan");
  const requestId = "2f1d9a4e-7c3b-4a5d-9e8f-0123456789ab";
  const reopened = (await s.tool(token, "reopen_report", { ...args, version: 3, reason: "Still fails on Safari", requestId })).structuredContent.report;
  assert.equal(reopened.status, "Reopened");
  assert.equal((await s.tool(token, "reopen_report", { ...args, version: 3, reason: "Still fails on Safari", requestId })).structuredContent.report.version, reopened.version, "a retried request reopens once");
  assert.equal((await s.tool(token, "reopen_report", { ...args, version: reopened.version, reason: "Again" })).structuredContent.error.code, "NOT_REOPENABLE");
  const comment = (await s.tool(token, "add_internal_comment", { ...args, body: "Synthetic internal note" })).structuredContent.comment;
  assert.equal(comment.authorName, "Alex Morgan");
  assert.equal((await s.request(project + "/reports/" + report.id, { session: collaborator })).data.report.comments, undefined, "reporters never see internal comments");
  const queued = s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n;
  assert.equal((await s.tool(token, "send_report_update", { ...args, version: reopened.version - 1, body: "Stale" })).structuredContent.error.code, "VERSION_CONFLICT");
  const progress = { ...args, version: reopened.version, body: "Found the cause; a fix is in review.", requestId: "6b0e3c1a-2d4f-4e5a-8b9c-abcdef012345" };
  const posted = (await s.tool(token, "send_report_update", progress)).structuredContent.update;
  assert.deepEqual([posted.id, posted.updateType, posted.comment, posted.status, posted.authorName], [progress.requestId, "manual", progress.body, "Reopened", "Alex Morgan"]);
  assert.equal((await s.tool(token, "send_report_update", progress)).structuredContent.update.id, posted.id);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM report_updates").get().n, queued + 1, "a retried update emails the reporter once");
  assert.ok((await s.request(project + "/reports/" + report.id, { session: collaborator })).data.report.updates.some((update) => update.comment === progress.body), "the reporter sees the update");

  assert.equal((await s.tool(token, "send_report_to_faultline", args)).structuredContent.error.code, "FAULTLINE_ERROR", "needs a connection");
  await s.request(project + "/faultline", { method: "PUT", session: member, body: faultlineConfig });
  const settings = (await s.tool(token, "get_project_settings", { projectId: "project-a" })).structuredContent;
  assert.deepEqual(settings.faultline, { connected: true, automaticSending: false, repositorySlug: "acme/site" });
  assert.match(settings.websites[0].installCode, /data-site="site-a"/);
  const another = (await s.request(project + "/dashboard-reports", { method: "POST", session: collaborator, body: { clientReportId: "auto", description: "Not sent automatically" } })).data.report;
  await s.resumeFaultline();
  assert.equal(incidents, 0, "the assistant does not turn automatic sending on");
  const sent = (await s.tool(token, "send_report_to_faultline", { projectId: "project-a", reportId: another.id })).structuredContent;
  assert.equal(sent.incidentId, "inc_" + another.id);
  assert.equal(sent.report.status, "In progress");
  assert.equal((await s.tool(token, "send_report_to_faultline", { projectId: "project-a", reportId: another.id })).structuredContent.incidentId, sent.incidentId);
  assert.equal(incidents, 1, "sending twice creates one incident");
});

test("an assistant files a bug as the linked person, as New bug does in the inbox", async (t) => {
  const s = await setup(t), token = (await s.link("member-a")).access_token, memberB = (await s.link("member-b")).access_token, member = await s.login("member-a");
  const requestId = "3c9e7b2a-5d1f-4a8e-9b6c-fedcba987654";
  const args = { projectId: "project-a", description: "Export fails\nSteps: open billing, choose Export", requestId };
  const created = (await s.tool(token, "create_report", args)).structuredContent;
  assert.equal(created.replayed, false);
  assert.deepEqual([created.report.kind, created.report.status, created.report.priority, created.report.version, created.report.reporter.name, created.report.pageUrl], ["bug", "New", "Normal", 1, "Alex Morgan", null]);
  assert.equal(created.reportUrl, `http://127.0.0.1:4320/?projectId=project-a&reportId=${created.report.id}`);
  const retried = (await s.tool(token, "create_report", args)).structuredContent;
  assert.deepEqual([retried.report.id, retried.replayed], [created.report.id, true], "a retried request files one report");
  const detail = (await s.request(project + "/reports/" + created.report.id, { session: member })).data.report;
  assert.equal(detail.description, args.description);
  assert.equal(detail.updates.filter((update) => update.updateType === "submitted").length, 1, "the reporter gets one receipt");
  assert.equal((await s.tool(token, "create_report", { projectId: "project-a", description: "   " })).structuredContent.error.code, "INVALID_REPORT");
  assert.equal((await s.tool(token, "create_report", { projectId: "project-a", description: "x", siteId: "site-a" })).structuredContent.error.code, "INVALID_ARGUMENTS");
  assert.equal((await s.tool(memberB, "create_report", { projectId: "project-b", description: "Not my project" })).structuredContent.error.code, "PROJECT_ACCESS_DENIED");
});

test("an internal member sets up an allowlisted Odin project through the assistant, as Add project does", async (t) => {
  const s = await setup(t), token = (await s.link("member-a")).access_token, other = (await s.link("member-b")).access_token;
  const listed = (await s.tool(token, "list_projects")).structuredContent;
  assert.deepEqual(listed.availableToSetUp.map((p) => p.name), ["Harbor"]);
  assert.deepEqual((await s.tool(other, "list_projects")).structuredContent.availableToSetUp, []);
  const { odinProjectId } = listed.availableToSetUp[0];
  assert.equal((await s.tool(other, "set_up_project", { odinProjectId })).structuredContent.error.code, "PROJECT_ACCESS_DENIED", "only Odin projects assigned to the person");
  const created = (await s.tool(token, "set_up_project", { odinProjectId })).structuredContent;
  assert.deepEqual(created.project, { id: "harbor", name: "Harbor", sites: [] });
  assert.equal((await s.tool(token, "set_up_project", { odinProjectId })).structuredContent.error.code, "PROJECT_ACCESS_DENIED", "a project is set up once");
  const after = (await s.tool(token, "list_projects")).structuredContent;
  assert.deepEqual(after.availableToSetUp, []);
  assert.ok(after.projects.some((p) => p.id === "harbor"));
  const saved = (await s.tool(token, "save_website", { projectId: "harbor", siteId: "production", origin: "http://127.0.0.1:4331" })).structuredContent;
  assert.deepEqual(saved.websites.map((site) => site.id), ["production"]);
});

test("websites and contributor access through the assistant match Project settings and Collaborator access", async (t) => {
  const s = await setup(t), token = (await s.link("member-a")).access_token, member = await s.login("member-a");
  const saved = (await s.tool(token, "save_website", { projectId: "project-a", siteId: "staging", origin: "http://127.0.0.1:4330", aliases: ["http://localhost:4330"] })).structuredContent;
  assert.deepEqual(saved.websites.find((site) => site.id === "staging"), { id: "staging", origin: "http://127.0.0.1:4330", aliases: ["http://localhost:4330"], reportingEnabled: true, contentEditing: false });
  assert.equal((await s.tool(token, "save_website", { projectId: "project-a", siteId: "dupe", origin: "http://127.0.0.1:4322" })).structuredContent.error.code, "SITE_CONFLICT");
  assert.equal((await s.tool(token, "save_website", { projectId: "project-a", siteId: "Bad ID", origin: "https://x.example" })).structuredContent.error.code, "INVALID_ARGUMENTS");
  assert.equal((await s.tool(token, "set_website_reporting", { projectId: "project-a", siteId: "site-a", enabled: false })).structuredContent.website.reportingEnabled, false);
  assert.deepEqual((await s.tool(token, "rename_project", { projectId: "project-a", name: "Renamed" })).structuredContent.project, { id: "project-a", name: "Renamed" });
  assert.equal((await s.request("/api/session", { session: member })).data.projects[0].name, "Renamed", "the inbox shows the new name");
  const inbox = (await s.request("/api/session", { session: member })).data.projects[0].sites.find((site) => site.id === "site-a");
  assert.equal(inbox.reportingEnabled, false, "the inbox shows the assistant's change");
  await s.request(project + "/sites/site-a/reporting", { method: "PUT", session: member, body: { enabled: true } });
  assert.equal((await s.tool(token, "list_projects")).structuredContent.projects[0].sites.find((site) => site.id === "site-a").reportingEnabled, true, "and the assistant sees the inbox's");

  const contributors = (await s.tool(token, "list_contributors", { projectId: "project-a" })).structuredContent.contributors;
  assert.deepEqual(contributors.map((person) => person.id), ["collaborator-a", "collaborator-b"]);
  const mailBefore = s.mail.length;
  const key = (await s.tool(token, "send_contributor_key", { projectId: "project-a", contributorId: "collaborator-a" })).structuredContent.key;
  assert.equal(key.status, "sent");
  assert.equal(s.mail.length, mailBefore + 1, "synthetic mail only");
  assert.equal(JSON.stringify(key).includes(s.mail.at(-1).key), false, "the one-time key is never returned to the assistant");
  assert.equal((await s.tool(token, "retry_contributor_key_email", { projectId: "project-a", keyId: key.id })).structuredContent.error.code, "KEY_UNAVAILABLE");
  assert.equal((await s.tool(token, "revoke_contributor_key", { projectId: "project-a", keyId: key.id })).structuredContent.key.status, "revoked");
  assert.equal((await s.tool(token, "send_contributor_key", { projectId: "project-a", contributorId: "stranger" })).structuredContent.error.code, "NOT_FOUND");
  const collaborator = await s.login("collaborator-a");
  assert.equal((await s.tool(token, "remove_contributor_access", { projectId: "project-a", contributorId: "collaborator-a" })).structuredContent.removed, true);
  assert.equal((await s.request("/api/session", { session: collaborator })).status, 200, "dev sign-in sessions are not key sessions");
});

test("with Odin sign-in, each connection gets its own Odin session and never a browser session", async (t) => {
  const adapter = fixtureAdapter(), revoked = [];
  let sessions = 0;
  Object.assign(adapter, {
    authorizationUrl: ({ state, redirectUri }) => `https://odin.example/app/oauth/authorize?${new URLSearchParams({ state, redirect_uri: redirectUri })}`,
    exchangeCode: async ({ code }) => ({ ...adapter.people.get(code), refreshToken: "odin-refresh-" + ++sessions }),
    revoke: async (identity) => { revoked.push(identity.refreshToken); },
  });
  const s = await setup(t, { adapter });
  const client = (await s.request("/oauth/register", { method: "POST", body: { redirect_uris: ["http://127.0.0.1:9/cb"] } })).data;
  const verifier = randomBytes(32).toString("base64url");
  async function begin(identityId) {
    const started = await s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: "http://127.0.0.1:9/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
    const odin = new URL(started.location);
    assert.equal(odin.origin, "https://odin.example");
    const cookies = started.response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    const callback = await s.request("/api/auth/odin/callback?" + new URLSearchParams({ state: odin.searchParams.get("state"), code: identityId }), { headers: { Cookie: cookies } });
    assert.equal(callback.status, 302);
    assert.match(callback.location, /^\/oauth\/consent\?request=/);
    assert.ok(!callback.response.headers.getSetCookie().some((value) => /br_session=[^;]/.test(value)), "no inbox session is created");
    const page = (await s.request(callback.location, { headers: { Cookie: cookies } })).data;
    return { cookies, page, fields: { request: page.match(/name="request" value="([^"]+)"/)[1], formToken: page.match(/name="formToken" value="([^"]+)"/)[1] } };
  }
  const first = await begin("member-a");
  assert.match(first.page, /Acting as<\/dt><dd>Alex Morgan/);
  assert.ok(!first.page.includes("<select"), "no identity choice outside fixtures");
  const allowed = await s.request("/oauth/consent", { method: "POST", headers: { Cookie: first.cookies }, form: { ...first.fields, decision: "allow" } });
  const code = new URL(allowed.location).searchParams.get("code");
  const tokens = (await s.request("/oauth/token", { method: "POST", form: { grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:9/cb", client_id: client.client_id, code_verifier: verifier } })).data;
  assert.equal((await s.tool(tokens.access_token, "list_projects")).structuredContent.you.name, "Alex Morgan");
  const denied = await begin("member-b");
  await s.request("/oauth/consent", { method: "POST", headers: { Cookie: denied.cookies }, form: { ...denied.fields, decision: "deny" } });
  assert.deepEqual(revoked, ["odin-refresh-2"], "a denied request ends its Odin session");
  await s.request("/oauth/revoke", { method: "POST", form: { token: tokens.access_token } });
  assert.deepEqual(revoked, ["odin-refresh-2", "odin-refresh-1"], "disconnecting ends the connection's Odin session");
  // Requests abandoned before consent are cleaned up.
  await begin("member-a");
  s.advance(600001);
  await s.resumeEvents();
  assert.deepEqual(revoked.at(-1), "odin-refresh-3");
});

test("with the built inbox served, unpublished discovery documents are 404 JSON rather than the inbox page", async (t) => {
  const frontendDirectory = mkdtempSync(join(tmpdir(), "reporter-inbox-"));
  (await import("node:fs")).writeFileSync(join(frontendDirectory, "index.html"), "<!doctype html><title>Inbox</title>");
  t.after(() => rmSync(frontendDirectory, { recursive: true, force: true }));
  const s = await setup(t, { frontendDirectory });
  for (const path of ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server/mcp", "/.well-known/oauth-protected-resource/other"]) {
    const result = await s.request(path);
    assert.equal(result.status, 404, path);
    assert.deepEqual(result.data, { error: "not_found" }, path);
  }
  assert.equal((await s.request("/.well-known/oauth-authorization-server")).data.issuer, "http://127.0.0.1:4320");
  assert.equal((await s.request("/.well-known/oauth-protected-resource")).data.resource, "http://127.0.0.1:4320/mcp");
  assert.match((await s.request("/some/inbox/route")).data, /Inbox/, "the inbox still serves other paths");
});

test("the consent form works when the browser sends Origin: null, and refuses foreign origins", async (t) => {
  const s = await setup(t);
  const client = (await s.request("/oauth/register", { method: "POST", body: { redirect_uris: ["http://127.0.0.1:9/cb"] } })).data;
  const verifier = randomBytes(32).toString("base64url");
  async function begin() {
    const started = await s.request("/oauth/authorize?" + new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: "http://127.0.0.1:9/cb", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }));
    const cookie = started.response.headers.get("set-cookie").split(";")[0], page = await s.request(started.location, { headers: { Cookie: cookie } });
    assert.equal(page.response.headers.get("referrer-policy"), "same-origin", "the form sends this site's origin");
    return { cookie, form: { request: page.data.match(/name="request" value="([^"]+)"/)[1], formToken: page.data.match(/name="formToken" value="([^"]+)"/)[1], decision: "allow", identityId: "member-a" } };
  }
  const foreign = await begin();
  assert.equal((await s.request("/oauth/consent", { method: "POST", headers: { Cookie: foreign.cookie, Origin: "https://evil.example" }, form: foreign.form })).status, 403);
  for (const origin of ["null", "http://127.0.0.1:4320"]) {
    const { cookie, form } = await begin();
    const result = await s.request("/oauth/consent", { method: "POST", headers: { Cookie: cookie, Origin: origin }, form });
    assert.equal(result.status, 302, origin);
    assert.ok(new URL(result.location).searchParams.get("code"), origin);
  }
  // A null origin is accepted only on the consent form.
  const member = await s.login("member-a");
  assert.equal((await s.request("/api/projects/project-a/sites/site-a/reporting", { method: "PUT", session: member, headers: { Origin: "null" }, body: { enabled: false } })).status, 403);
});
