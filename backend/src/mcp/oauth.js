import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";

// Assistant connections. An MCP client such as an assistant registers itself, the person
// signs in to Odin and approves it, and the client receives tokens bound to that person's
// own Odin delegated session. Every request rechecks the person's Odin access, so a
// connection can never do more than the person could do in the inbox.
const hash = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const ACCESS_LIFETIME = 3600000,
  REFRESH_LIFETIME = 30 * 86400000,
  CODE_LIFETIME = 120000,
  REQUEST_LIFETIME = 600000;
export const SCOPE = "bugreporter";
export const ownerOf = (identity) => `${identity.kind}:${identity.tenantId ?? ""}:${identity.id}`;
const escape = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const loopbackHttp = (url) => url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
const safeEqual = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createMcpOAuth({
  app, store, clock, origin, secure, fixture, adapter, accessFor, startOdin, authenticate,
  redirectOrigins = [], allowLoopbackRedirects = fixture, onRevoke = () => {},
}) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_requests (hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES mcp_clients(id), session_hash TEXT NOT NULL REFERENCES sessions(hash), owner TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER);
    CREATE INDEX IF NOT EXISTS mcp_grants_owner ON mcp_grants(owner);
    CREATE TABLE IF NOT EXISTS mcp_codes (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE, data TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_tokens (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES mcp_grants(id) ON DELETE CASCADE, kind TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER);
    CREATE INDEX IF NOT EXISTS mcp_tokens_grant ON mcp_tokens(grant_id);`);
  const resource = origin + "/mcp";
  // ChatGPT sends the resource from the metadata below; the bare origin names this server too.
  const resources = [resource, resource + "/", origin, origin + "/"];
  const cookieName = secure ? "__Host-br_mcp" : "br_mcp";
  const cookieOptions = { httpOnly: true, secure, sameSite: "lax", path: "/" };
  const cookie = (req) =>
    req.headers.cookie?.split(";").map((v) => v.trim()).find((v) => v.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const form = express.urlencoded({ extended: false, limit: "16kb" });

  function redirectAllowed(value) {
    let url;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (url.hash || url.username || url.password || value.length > 2000) return false;
    return (url.protocol === "https:" && redirectOrigins.includes(url.origin)) || (allowLoopbackRedirects && loopbackHttp(url));
  }
  // A client on the person's computer listens on whichever port is free when it signs in, so a
  // loopback address matches its registration on any port (RFC 8252 §7.3). Everything else must match exactly.
  const withoutPort = (value) => {
    const url = new URL(value);
    url.port = "";
    return url.href;
  };
  const registered = (client, uri) => client.redirectUris.includes(uri) || (loopbackHttp(new URL(uri)) &&
    client.redirectUris.some((item) => loopbackHttp(new URL(item)) && withoutPort(item) === withoutPort(uri)));
  function page(res, status, title, body, formAction) {
    res
      .status(status)
      .set({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formAction ? " " + formAction : ""}; frame-ancestors 'none'; base-uri 'none'`,
        "X-Frame-Options": "DENY",
        // The consent form must send this site's origin; no-referrer would make it null.
        "Referrer-Policy": "same-origin",
      })
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · Bug Reporter</title><style>
body{margin:0;font:0.875rem/1.4 Inter,ui-sans-serif,system-ui,sans-serif;color:#202832;background:#f4f6f8}main{max-width:32rem;margin:8vh auto;padding:1.5rem;background:#fff;border:1px solid #d9dfe6;border-radius:.5rem}
h1{font-size:1.25rem;line-height:1.2;margin:0 0 1rem}ul{padding-left:1.25rem}dt{font-weight:600}dd{margin:0 0 .5rem;overflow-wrap:anywhere}.muted{color:#596575}.actions{display:flex;gap:.5rem;justify-content:flex-end;margin-top:1.5rem}
button,select{font:inherit;min-height:2.75rem;border:1px solid #d9dfe6;border-radius:.4rem;background:#fff;padding:.5rem .75rem}button{cursor:pointer}button:focus-visible,select:focus-visible{outline:3px solid #4674df;outline-offset:3px}.primary{background:#2858cf;border-color:#2858cf;color:#fff}label{display:block;font-weight:600;margin:1rem 0}select{display:block;width:100%;margin-top:.4rem}
</style></head><body><main><h1>${escape(title)}</h1>${body}</main></body></html>`);
  }
  const fail = (status, error, description) => Object.assign(new Error(description), { status, oauth: error });
  function oauthError(res, error) {
    if (!error.oauth) throw error;
    res.status(error.status).json({ error: error.oauth, error_description: error.message });
  }
  function redirectWith(res, request, params) {
    const url = new URL(request.redirectUri);
    for (const [key, value] of Object.entries({ ...params, ...(request.state !== undefined ? { state: request.state } : {}), iss: origin }))
      url.searchParams.set(key, value);
    res.redirect(302, url.href);
  }
  const loadClient = (id) => {
    const row = typeof id === "string" ? db.prepare("SELECT * FROM mcp_clients WHERE id=?").get(id) : null;
    return row && { ...row, redirectUris: JSON.parse(row.redirect_uris) };
  };
  function loadRequest(req, token) {
    const row = typeof token === "string" ? db.prepare("SELECT * FROM mcp_requests WHERE hash=?").get(hash(token)) : null;
    if (!row || row.expires <= clock()) return null;
    const data = store.unseal(row.data), binding = cookie(req);
    return binding && safeEqual(hash(binding), data.binding) ? data : null;
  }
  const saveRequest = (token, data) =>
    db.prepare("UPDATE mcp_requests SET data=? WHERE hash=?").run(store.seal(data), hash(token));

  // A linked session is a Bug Reporter session with no browser cookie. It holds the person's
  // Odin identity, and its inactivity limit applies like any other session.
  function linkedSession(identity) {
    const sessionHash = hash(secret());
    db.prepare("INSERT INTO sessions(hash,identity,csrf,last_activity,key_id) VALUES(?,?,?,?,NULL)").run(
      sessionHash, store.seal(identity), secret(), clock());
    return sessionHash;
  }
  async function endSession(sessionHash) {
    const row = db.prepare("SELECT identity FROM sessions WHERE hash=?").get(sessionHash);
    db.prepare("UPDATE sessions SET revoked=1 WHERE hash=?").run(sessionHash);
    try {
      if (row) await adapter.revoke?.(store.unseal(row.identity));
    } catch {
      /* Local revocation stands while Odin is unavailable. */
    }
  }
  async function revokeGrant(id) {
    const grant = db.prepare("SELECT * FROM mcp_grants WHERE id=?").get(id);
    if (!grant) return false;
    store.transaction(() => {
      db.prepare("UPDATE mcp_grants SET revoked=? WHERE id=? AND revoked IS NULL").run(clock(), id);
      db.prepare("DELETE FROM mcp_tokens WHERE grant_id=?").run(id);
      db.prepare("DELETE FROM mcp_codes WHERE grant_id=?").run(id);
      onRevoke(id);
    });
    await endSession(grant.session_hash);
    return true;
  }
  function issueTokens(grantId) {
    const access = "bra_" + secret(), refresh = "brr_" + secret();
    db.prepare("INSERT INTO mcp_tokens(hash,grant_id,kind,expires) VALUES(?,?,?,?)").run(hash(access), grantId, "access", clock() + ACCESS_LIFETIME);
    db.prepare("INSERT INTO mcp_tokens(hash,grant_id,kind,expires) VALUES(?,?,?,?)").run(hash(refresh), grantId, "refresh", clock() + REFRESH_LIFETIME);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_LIFETIME / 1000, refresh_token: refresh, scope: SCOPE };
  }
  function liveGrant(id) {
    const grant = db.prepare("SELECT g.*,s.revoked AS session_revoked,s.last_activity FROM mcp_grants g JOIN sessions s ON s.hash=g.session_hash WHERE g.id=?").get(id);
    return grant && !grant.revoked && !grant.session_revoked && clock() - grant.last_activity < REFRESH_LIFETIME ? grant : null;
  }

  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) =>
    res.json({ resource, authorization_servers: [origin], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Bug Reporter" }));
  app.get("/.well-known/oauth-authorization-server", (_req, res) =>
    res.json({
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      registration_endpoint: origin + "/oauth/register",
      revocation_endpoint: origin + "/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    }));

  // OAuth and OpenID discovery documents this server does not publish answer 404, not the
  // inbox page, so clients fall back to the metadata above.
  app.get(/^\/\.well-known\/(openid-configuration|oauth-authorization-server|oauth-protected-resource)(\/.*)?$/, (_req, res) =>
    res.status(404).json({ error: "not_found" }));

  // Dynamic client registration for public clients. Redirect addresses must belong to an
  // approved assistant origin, so an unknown site cannot collect authorization codes.
  app.post("/oauth/register", (req, res) => {
    const body = req.body || {};
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every((uri) => typeof uri === "string" && redirectAllowed(uri))) {
      // The origins alone show operators which assistant to approve.
      const origins = (Array.isArray(uris) ? uris : []).map((uri) => { try { return new URL(uri).origin; } catch { return "invalid"; } });
      console.warn(`Assistant registration refused for redirect origins: ${origins.join(", ") || "none"}`);
      return res.status(400).json({ error: "invalid_redirect_uri", error_description: "Each redirect URI must belong to an approved assistant origin." });
    }
    // Every client is registered as a public authorization-code client with PKCE. Other requested
    // authentication methods or grant types are replaced rather than refused (RFC 7591 §3.2.1),
    // and the response states what was registered.
    if (body.response_types !== undefined && (!Array.isArray(body.response_types) || !body.response_types.includes("code")))
      return res.status(400).json({ error: "invalid_client_metadata", error_description: "Only authorization-code clients are supported." });
    const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "MCP client";
    // Unused registrations expire after a day and the total stays bounded.
    db.prepare("DELETE FROM mcp_clients WHERE created<? AND id NOT IN (SELECT client_id FROM mcp_grants)").run(clock() - 86400000);
    if (db.prepare("SELECT count(*) AS n FROM mcp_clients").get().n >= 500)
      return res.status(429).json({ error: "temporarily_unavailable", error_description: "Too many registered clients." });
    const id = "brc_" + randomUUID();
    db.prepare("INSERT INTO mcp_clients(id,name,redirect_uris,created) VALUES(?,?,?,?)").run(id, name, JSON.stringify(uris), clock());
    res.status(201).json({
      client_id: id, client_id_issued_at: Math.floor(clock() / 1000), client_name: name, redirect_uris: uris,
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: SCOPE,
    });
  });

  app.get("/oauth/authorize", async (req, res) => {
    const q = req.query, client = loadClient(q.client_id);
    if (!client || typeof q.redirect_uri !== "string" || !redirectAllowed(q.redirect_uri) || !registered(client, q.redirect_uri))
      return page(res, 400, "Connection request not recognized", "<p>This assistant connection request is incomplete or comes from an unregistered application. Start connecting again from the assistant.</p>");
    const request = { clientId: client.id, redirectUri: q.redirect_uri, ...(typeof q.state === "string" ? { state: q.state.slice(0, 1000) } : {}) };
    if (q.response_type !== "code") return redirectWith(res, request, { error: "unsupported_response_type" });
    if (typeof q.code_challenge !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge) || q.code_challenge_method !== "S256")
      return redirectWith(res, request, { error: "invalid_request", error_description: "PKCE with S256 is required." });
    if (q.scope !== undefined && (typeof q.scope !== "string" || q.scope.split(" ").some((item) => item && item !== SCOPE)))
      return redirectWith(res, request, { error: "invalid_scope" });
    if (q.resource !== undefined && !resources.includes(q.resource))
      return redirectWith(res, request, { error: "invalid_target" });
    const token = secret(), binding = secret();
    db.prepare("DELETE FROM mcp_requests WHERE expires<=?").run(clock());
    db.prepare("INSERT INTO mcp_requests(hash,data,expires) VALUES(?,?,?)").run(
      hash(token), store.seal({ ...request, challenge: q.code_challenge, binding: hash(binding), formToken: secret() }), clock() + REQUEST_LIFETIME);
    res.cookie(cookieName, binding, { ...cookieOptions, maxAge: REQUEST_LIFETIME });
    // The connection gets its own Odin sign-in, separate from any inbox session.
    if (adapter.authorizationUrl) return res.redirect(await startOdin(res, { mcpRequest: token }));
    if (fixture) return res.redirect("/oauth/consent?" + new URLSearchParams({ request: token }));
    page(res, 503, "Odin sign-in unavailable", "<p>Bug Reporter cannot reach Odin sign-in. Try again later.</p>");
  });

  // Called by the Odin sign-in callback for a connection request.
  async function linkIdentity(req, res, token, identity) {
    const request = loadRequest(req, token);
    if (!request) return page(res, 400, "Connection request expired", "<p>Start connecting again from the assistant.</p>");
    if (request.sessionHash) await endSession(request.sessionHash);
    saveRequest(token, { ...request, sessionHash: linkedSession(identity) });
    res.redirect("/oauth/consent?" + new URLSearchParams({ request: token }));
  }

  const people = () => (fixture && adapter.people ? [...adapter.people.values()].filter((person) => person.kind === "internal") : []);
  app.get("/oauth/consent", (req, res) => {
    const token = req.query.request, request = loadRequest(req, token);
    if (!request) return page(res, 400, "Connection request expired", "<p>Start connecting again from the assistant.</p>");
    const client = loadClient(request.clientId), target = new URL(request.redirectUri);
    const session = request.sessionHash && db.prepare("SELECT identity FROM sessions WHERE hash=? AND revoked=0").get(request.sessionHash);
    const identity = session ? store.unseal(session.identity) : null;
    if (!identity && !fixture) return page(res, 400, "Sign-in required", "<p>Start connecting again from the assistant.</p>");
    page(res, 200, `Allow ${client.name} to use Bug Reporter?`, `
      <dl><dt>Application</dt><dd>${escape(client.name)}</dd><dt>Returns to</dt><dd>${loopbackHttp(target) ? `An application on this computer (${escape(target.origin)})` : escape(target.origin)}</dd>${identity ? `<dt>Acting as</dt><dd>${escape(identity.name || identity.id)}</dd>` : ""}</dl>
      <p>It can do what you can do in Bug Reporter, and only in projects where Odin assigns you:</p>
      <ul><li>Read reports, screenshots, files, logs, and comments.</li><li>Change status, priority, and assignee; close, reopen, and comment on reports; send reports to FaultLine.</li><li>Add and edit websites and turn reporting on or off.</li><li>Email collaborator keys and remove collaborator access.</li><li>Receive notices when reports are created, change status, or are reopened by their reporter.</li></ul>
      <p class="muted">Closing or resolving a report emails its reporter, as it does in the inbox. You can disconnect it under Project settings.</p>
      <form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${escape(token)}"><input type="hidden" name="formToken" value="${escape(request.formToken)}">
      ${identity ? "" : `<label>Local synthetic identity<select name="identityId">${people().map((person) => `<option value="${escape(person.id)}">${escape(person.id)} · ${escape(person.name)}</option>`).join("")}</select></label>`}
      <div class="actions"><button name="decision" value="deny">Deny</button><button class="primary" name="decision" value="allow">Allow</button></div></form>`, target.origin);
  });

  app.post("/oauth/consent", form, async (req, res) => {
    const body = req.body || {}, token = body.request, request = loadRequest(req, token);
    if (!request || !safeEqual(body.formToken, request.formToken))
      return page(res, 400, "Connection request expired", "<p>Start connecting again from the assistant.</p>");
    db.prepare("DELETE FROM mcp_requests WHERE hash=?").run(hash(token));
    res.clearCookie(cookieName, cookieOptions);
    if (body.decision !== "allow") {
      if (request.sessionHash) await endSession(request.sessionHash);
      return redirectWith(res, request, { error: "access_denied" });
    }
    let sessionHash = request.sessionHash;
    if (!sessionHash && fixture) {
      const person = people().find((item) => item.id === body.identityId);
      if (!person) return page(res, 400, "Unknown identity", "<p>Choose a local synthetic identity.</p>");
      sessionHash = linkedSession(person);
    }
    const session = sessionHash && db.prepare("SELECT identity FROM sessions WHERE hash=? AND revoked=0").get(sessionHash);
    if (!session) return page(res, 400, "Sign-in required", "<p>Start connecting again from the assistant.</p>");
    const identity = store.unseal(session.identity);
    try {
      const access = await accessFor(identity, { row: { hash: sessionHash } });
      if (access.identity?.kind !== "internal") throw new Error("Internal membership is required.");
    } catch {
      await endSession(sessionHash);
      return redirectWith(res, request, { error: "access_denied", error_description: "Bug Reporter access could not be verified." });
    }
    const grantId = "brg_" + randomUUID(), code = secret();
    store.transaction(() => {
      db.prepare("INSERT INTO mcp_grants(id,client_id,session_hash,owner,created) VALUES(?,?,?,?,?)").run(grantId, request.clientId, sessionHash, ownerOf(identity), clock());
      db.prepare("INSERT INTO mcp_codes(hash,grant_id,data,expires) VALUES(?,?,?,?)").run(
        hash(code), grantId, JSON.stringify({ clientId: request.clientId, redirectUri: request.redirectUri, challenge: request.challenge }), clock() + CODE_LIFETIME);
    });
    redirectWith(res, request, { code });
  });

  app.post("/oauth/token", form, async (req, res) => {
    try {
      const body = req.body || {};
      if (body.grant_type === "authorization_code") {
        if (typeof body.code !== "string") throw fail(400, "invalid_request", "A code is required.");
        const row = db.prepare("SELECT * FROM mcp_codes WHERE hash=?").get(hash(body.code));
        if (!row) throw fail(400, "invalid_grant", "The code is invalid or already used.");
        db.prepare("DELETE FROM mcp_codes WHERE hash=?").run(row.hash);
        const data = JSON.parse(row.data);
        if (row.expires <= clock() || body.client_id !== data.clientId || body.redirect_uri !== data.redirectUri ||
            typeof body.code_verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier) ||
            createHash("sha256").update(body.code_verifier).digest("base64url") !== data.challenge)
          throw fail(400, "invalid_grant", "The code does not match this request.");
        if (body.resource !== undefined && !resources.includes(body.resource)) throw fail(400, "invalid_target", "Unknown resource.");
        if (!liveGrant(row.grant_id)) throw fail(400, "invalid_grant", "The connection is no longer active.");
        return res.json(issueTokens(row.grant_id));
      }
      if (body.grant_type === "refresh_token") {
        const row = typeof body.refresh_token === "string" ? db.prepare("SELECT t.*,g.client_id FROM mcp_tokens t JOIN mcp_grants g ON g.id=t.grant_id WHERE t.hash=? AND t.kind='refresh'").get(hash(body.refresh_token)) : null;
        if (!row || row.client_id !== body.client_id) throw fail(400, "invalid_grant", "The refresh token is invalid.");
        // A rotated token presented again means it leaked; end the whole connection.
        if (row.used) {
          await revokeGrant(row.grant_id);
          throw fail(400, "invalid_grant", "The refresh token was already used.");
        }
        if (row.expires <= clock() || !liveGrant(row.grant_id)) throw fail(400, "invalid_grant", "The connection is no longer active.");
        const claimed = db.prepare("UPDATE mcp_tokens SET used=? WHERE hash=? AND used IS NULL").run(clock(), row.hash).changes;
        if (!claimed) throw fail(400, "invalid_grant", "The refresh token was already used.");
        db.prepare("DELETE FROM mcp_tokens WHERE grant_id=? AND kind='access'").run(row.grant_id);
        return res.json(issueTokens(row.grant_id));
      }
      throw fail(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
    } catch (error) {
      oauthError(res, error);
    }
  });

  // Revoking either token ends the whole connection.
  app.post("/oauth/revoke", form, async (req, res) => {
    const token = req.body?.token;
    const row = typeof token === "string" ? db.prepare("SELECT grant_id FROM mcp_tokens WHERE hash=?").get(hash(token)) : null;
    if (row) await revokeGrant(row.grant_id);
    res.status(200).json({});
  });

  app.get("/api/assistant-connections", authenticate, (req, res) => {
    res.json({
      connections: db
        .prepare("SELECT g.id,g.created,c.name,s.last_activity FROM mcp_grants g JOIN mcp_clients c ON c.id=g.client_id JOIN sessions s ON s.hash=g.session_hash WHERE g.owner=? AND g.revoked IS NULL AND s.revoked=0 ORDER BY g.created DESC")
        .all(ownerOf(req.auth.identity))
        .map((row) => ({ id: row.id, clientName: row.name, createdAt: new Date(row.created).toISOString(), lastUsedAt: new Date(row.last_activity).toISOString() })),
    });
  });
  app.delete("/api/assistant-connections/:id", authenticate, async (req, res) => {
    const grant = db.prepare("SELECT id FROM mcp_grants WHERE id=? AND owner=? AND revoked IS NULL").get(req.params.id, ownerOf(req.auth.identity));
    if (!grant) throw Object.assign(new Error("Connection not found."), { status: 404, code: "NOT_FOUND" });
    await revokeGrant(grant.id);
    res.json({ ok: true });
  });

  return {
    linkIdentity,
    revokeGrant,
    // Resolves a bearer token to its connection, or null.
    verify(token) {
      if (typeof token !== "string" || !token.startsWith("bra_")) return null;
      const row = db.prepare("SELECT grant_id,expires FROM mcp_tokens WHERE hash=? AND kind='access'").get(hash(token));
      const grant = row && row.expires > clock() ? liveGrant(row.grant_id) : null;
      return grant ? { grantId: grant.id, sessionHash: grant.session_hash, owner: grant.owner } : null;
    },
    liveGrant,
    // Ends Odin sessions created for connection requests that were never approved.
    async sweep() {
      for (const row of db.prepare("SELECT hash,data FROM mcp_requests WHERE expires<=?").all(clock())) {
        db.prepare("DELETE FROM mcp_requests WHERE hash=?").run(row.hash);
        const data = store.unseal(row.data);
        if (data.sessionHash) await endSession(data.sessionHash);
      }
      db.prepare("DELETE FROM mcp_tokens WHERE expires<=?").run(clock());
      db.prepare("DELETE FROM mcp_codes WHERE expires<=?").run(clock());
    },
  };
}
