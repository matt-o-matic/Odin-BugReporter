import express from "express";
import {
  randomBytes,
  randomUUID,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { join, dirname } from "node:path";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import { createReportUpdates } from './report-updates.js';
import { createReportActivity, REPORT_SORTS, ATTENTION, NEWEST } from './report-activity.js';
import { siteAllows } from './sites.js';
import { createReportAudience, REPORT_SCOPES, SUBSCRIBER_LIMIT } from './report-audience.js';
import {
  collaboratorKeyEmailContent,
  createEmailLog,
} from "./email-log.js";
import { openStore } from "./store.js";
import { createAttachmentStore, parseAttachments } from "./attachments.js";

export const DAY = 86400000;
const SESSION_LIFETIME = 30 * DAY,
  // Widget tokens are remembered per website and renew with reporting activity, like the dashboard session.
  TOKEN_LIFETIME = SESSION_LIFETIME;
// Browsers cap persistent cookies. Server inactivity remains the access boundary.
const COOKIE_LIFETIME = 400 * DAY;
// Collaborator sessions one browser keeps, one per project key.
const MAX_SESSIONS = 20;
const RECEIPT = "We received your bug report. Use the link below to follow its progress.";
const statuses = ["New", "Reopened", "Triaged", "In progress", "Resolved", "Closed"];
const priorities = ["Low", "Normal", "High", "Urgent"];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const safeIdentity = (identity) => ({
  id: identity.id,
  kind: identity.kind,
  name: identity.name,
});
const iso = (value) => new Date(value).toISOString();
const parseIsoTimestamp = (value) => {
  if (typeof value !== "string") return Number.NaN;
  const match = value.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/,
  );
  if (!match) return Number.NaN;
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]),
    hour = Number(match[4]),
    minute = Number(match[5]),
    second = Number(match[6]),
    offsetHour = Number(match[9] ?? 0),
    offsetMinute = Number(match[10] ?? 0),
    leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0),
    monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > monthDays[month - 1] ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 14 ||
    offsetMinute > 59 ||
    (offsetHour === 14 && offsetMinute !== 0)
  )
    return Number.NaN;
  return Date.parse(value);
};
const fail = (status, code, message) =>
  Object.assign(new Error(message), { status, code });
// A website whose reporting is turned off keeps its install code and reports, but takes no new ones.
const reportingDisabled = () =>
  fail(409, "REPORTING_DISABLED", "Bug reporting is turned off for this website.");
const isString = (value, max = 500) =>
  typeof value === "string" && value.length > 0 && value.length <= max;
const TRAIL_TYPES = new Set(["start", "load", "reload", "back_forward", "push", "replace", "pop", "hash"]);
// Pages the reporting tab visited on the website. Rebuilt from known fields only.
function parseTrail(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200 || Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) return null;
  const optional = (text, max) => text === undefined || text === "" || isString(text, max);
  const web = (text) => { try { return ["http:", "https:"].includes(new URL(text).protocol); } catch { return false; } };
  const entries = value.map((entry) =>
    entry && typeof entry === "object" && TRAIL_TYPES.has(entry.type) && isString(entry.url, 8001) && web(entry.url) && Number.isFinite(Date.parse(entry.at)) && optional(entry.title, 301) && optional(entry.referrer, 8001) && (!entry.referrer || web(entry.referrer))
      ? { at: entry.at, type: entry.type, url: entry.url, ...(entry.title ? { title: entry.title } : {}), ...(entry.referrer ? { referrer: entry.referrer } : {}) }
      : null,
  );
  return entries.includes(null) ? null : entries;
}
const safeEqual = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookie = (req, name) =>
  req.headers.cookie
    ?.split(";")
    .map((v) => v.trim())
    .find((v) => v.startsWith(name + "="))
    ?.slice(name.length + 1);

import { normalizeDescription } from "./description.js";
import { CONTENT_RECEIPT, contentTitle, parseContentReport } from "./content-reports.js";
import { createMetadataQueue } from "./metadata.js";

import { registerFaultline } from "./faultline.js";
import { registerDocuments } from "./documents.js";
import { registerProjectRoutes } from "./project-routes.js";
import { createOdinSync } from "./odin-sync.js";
import { createEmailReplies } from "./email-replies.js";
import { createDispatcher, MCP_AUTH } from "./mcp/dispatch.js";
import { createMcpOAuth } from "./mcp/oauth.js";
import { createMcpEvents } from "./mcp/events.js";
import { registerMcp } from "./mcp/server.js";

export function createApp({
  directory,
  adapter,
  mailer,
  origin = "http://127.0.0.1:4320",
  fixture = false,
  environment = process.env.NODE_ENV,
  clock = Date.now,
  encryptionKey,
  removeFile = unlinkSync,
  frontendDirectory,
  widgetPath,
  dashboardOrigins = [],
  faultlineOrigin,
  faultlineFetch,
  metadataConfig,
  metadataFetch,
  odinTicketSync = false,
  // Collect reporters' email replies from Odin and add them to their reports.
  emailReplies = false,
  // Emails a bug's assignee when its reporter adds information or reopens it. Off until Odin's
  // report update endpoint takes the addition and reopening types.
  assigneeEmails = false,
  store: providedStore,
  // Assistant (MCP) access. Off unless configured: { clientRedirectOrigins, eventCallbackHosts }.
  mcp,
  eventPost,
  // Overrides for document conversion limits, for tests.
  documentLimits,
} = {}) {
  if (!adapter) throw new Error("An identity adapter is required.");
  const { projects } = adapter;
  if (!projects) throw new Error("The identity adapter needs a project registry.");
  if (
    fixture &&
    (environment === "production" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname))
  )
    throw new Error("Fixtures require a loopback origin outside production.");
  const store = providedStore || openStore(directory, encryptionKey),
    { db } = store;
  const attachments = createAttachmentStore({ store });
  const metadataQueue = createMetadataQueue({ store, config: metadataConfig, fetchImpl: metadataFetch, clock });
  const emailLog = createEmailLog({ store, clock });
  // Reports sent together from the widget's content edit mode share a change set.
  db.exec("CREATE INDEX IF NOT EXISTS reports_change_set ON reports(project,json_extract(data,'$.changeSetId'))");
  const contentData = (id) => {
    const row = db.prepare("SELECT data FROM reports WHERE id=? AND json_extract(data,'$.kind')='content'").get(id);
    return row ? JSON.parse(row.data) : null;
  };
  const titleFor = (id, description) =>
    (metadataQueue.read(id).metadata?.title || contentTitle(contentData(id)) || String(description).split("\n").find((line) => line.trim()) || "Bug report")
      .replace(/\s+/g, " ").trim().slice(0, 200) || "Bug report";
  // The title in status and team update emails. Bug reports keep this rule, which uses the
  // description's first line as it is.
  const updateTitle = (id, data) =>
    metadataQueue.read(id).metadata?.title || contentTitle(data) || data.description.split("\n")[0].slice(0, 160) || "Bug report";
  const odinSync = createOdinSync({ store, adapter, attachments, origin, clock, enabled: odinTicketSync, titleFor });
  const audience = createReportAudience({ store, clock });
  const reportUpdates = createReportUpdates({ store, mailer, clock, origin, emailLog, audience });
  const reportActivity = createReportActivity({ store, clock });
  emailLog.backfill();
  const app = express();
  app.disable("x-powered-by");
  const secure = new URL(origin).protocol === "https:";
  const dashboardOriginAllowed = (value) =>
    value === origin ||
    dashboardOrigins.includes(value) ||
    (fixture && value === "http://127.0.0.1:4321");
  const sessionCookie = secure ? "__Host-br_session" : "br_session";
  const imagePath = (id) => join(directory, "images", id + ".json");
  const getSession = (hashValue) =>
    db.prepare("SELECT * FROM sessions WHERE hash=?").get(hashValue);
  const isLive = (row) =>
    Boolean(row && !row.revoked && clock() - row.last_activity < SESSION_LIFETIME);
  const requireLiveSession = (row) => {
    if (!isLive(row)) throw fail(401, "SESSION_EXPIRED", "Sign in to continue.");
    return row;
  };
  // A collaborator keeps one session per project in this browser, each from that project's own
  // key, so the cookie holds their tokens separated by dots. A session still covers only its own
  // project: revoking or expiring one leaves the others as they are, and none grants another.
  const cookieTokens = (req) =>
    [...new Set((cookie(req, sessionCookie) ?? "").split(".").filter((token) => isString(token, 256)))].slice(0, MAX_SESSIONS);
  const browserSessions = (req) =>
    cookieTokens(req).flatMap((token) => {
      const row = getSession(hash(token));
      return isLive(row) ? [{ token, row }] : [];
    });
  const collaboratorProject = (row) => {
    const identity = store.unseal(row.identity);
    return identity.kind === "collaborator" ? identity.projectId : null;
  };
  // A request about one project uses that project's session; anything else uses the first.
  function sessionFor(req, sessions) {
    const target = req.params?.projectId ?? (typeof req.body?.projectId === "string" ? req.body.projectId : null);
    return (target && sessions.find(({ row }) => collaboratorProject(row) === target)) || sessions[0] || null;
  }
  async function accessFor(identity, { row, activity = false } = {}) {
    try {
      const before = JSON.stringify(identity);
      const access = await adapter.getAccess(identity, { activity });
      if (row && JSON.stringify(identity) !== before)
        db.prepare(
          "UPDATE sessions SET identity=? WHERE hash=? AND revoked=0",
        ).run(store.seal(identity), row.hash);
      return access;
    } catch (error) {
      if (error.status === 401)
        throw fail(401, "SESSION_EXPIRED", "Sign in again.");
      if (error.status === 403)
        throw fail(
          403,
          "PROJECT_ACCESS_DENIED",
          "Project access is no longer available.",
        );
      throw fail(
        503,
        "IDENTITY_UNAVAILABLE",
        "Project access could not be verified. Try again.",
      );
    }
  }
  const touch = (row) =>
    db
      .prepare(
        "UPDATE sessions SET last_activity=? WHERE hash=? AND revoked=0 AND last_activity>?",
      )
      .run(clock(), row.hash, clock() - SESSION_LIFETIME);
  function setSessionCookie(res, tokens) {
    res.cookie(sessionCookie, tokens.join("."), {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: COOKIE_LIFETIME,
    });
  }
  // `kept` are this browser's sessions that stay beside the new one, and `linked` are sessions
  // added with it for other projects ({identity, keyId}). They all share one CSRF token.
  function establish(res, identity, keyId = null, kept = [], linked = []) {
    const csrf = kept[0]?.row.csrf ?? secret();
    const create = (person, grantKey) => {
      const token = secret();
      db.prepare(
        "INSERT INTO sessions(hash,identity,csrf,last_activity,key_id) VALUES(?,?,?,?,?)",
      ).run(hash(token), store.seal(person), csrf, clock(), grantKey);
      return token;
    };
    const tokens = [create(identity, keyId), ...linked.map((item) => create(item.identity, item.keyId))];
    setSessionCookie(res, [...kept.map((session) => session.token), ...tokens].slice(-MAX_SESSIONS));
    return csrf;
  }
  const normalEmail = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");
  // The address a collaborator key was emailed to, from the email log. Keys sent before the log
  // kept addresses have none, so they never link projects.
  function keyRecipient(keyId) {
    const row = db.prepare("SELECT content FROM email_log WHERE id=? AND type='collaborator-key'").get(keyId);
    try {
      return row ? normalEmail(store.unseal(row.content).recipient?.email) : "";
    } catch {
      return "";
    }
  }
  // Redeeming a key proves control of the address it was emailed to. Access a collaborator was
  // already granted elsewhere comes back with it: another project in the same Odin tenant whose
  // team emailed a key to that same address, which was redeemed and not revoked since, and where
  // Odin still lists that collaborator at that address. Signing out or inactivity ends sessions,
  // not these grants; revoking access in a project ends its grant. Each linked project keeps its
  // own collaborator identity and is tied to its own grant key, so revocation works as before.
  async function linkedGrants(key, collaborator, skip) {
    const email = keyRecipient(key.id),
      tenant = projects.get(key.project)?.odinTenantId;
    if (!email || !tenant || normalEmail(collaborator.email) !== email) return [];
    const found = new Map();
    for (const grant of db
      .prepare("SELECT id,project,collaborator FROM collaborator_keys WHERE project<>? AND used IS NOT NULL AND revoked=0 ORDER BY used DESC,rowid DESC")
      .all(key.project)) {
      if (found.has(grant.project) || skip.has(grant.project)) continue;
      if (projects.get(grant.project)?.odinTenantId !== tenant || keyRecipient(grant.id) !== email) continue;
      try {
        const person = await adapter.getCollaborator(grant.project, grant.collaborator);
        if (!person || normalEmail(person.email) !== email) continue;
        const identity = { id: person.id, kind: "collaborator", name: person.name, projectId: grant.project };
        const access = await accessFor(identity);
        if (access.projects.some((project) => project.id === grant.project && project.role === "collaborator"))
          found.set(grant.project, { identity, keyId: grant.id });
      } catch {
        /* A project whose access cannot be verified now is left for the next key. */
      }
    }
    return [...found.values()];
  }
  // Rewrites the cookie with the sessions that are still live, so ended ones drop out of it.
  function refreshCookie(req, res) {
    const tokens = browserSessions(req).map((session) => session.token);
    if (tokens.length) setSessionCookie(res, tokens);
  }
  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    if (
      fixture &&
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress,
      )
    )
      return next(
        fail(
          403,
          "FIXTURE_LOCAL_ONLY",
          "Fixture access is restricted to loopback.",
        ),
      );
    if (
      ["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      ["/widget.js", "/editor.js", "/content.js"].includes(req.path)
    ) {
      res.set("Access-Control-Allow-Origin", "*");
      if (req.method === "OPTIONS") return res.sendStatus(204);
      return next();
    }
    const requestOrigin = req.headers.origin;
    const widgetRoute =
      req.path.startsWith("/api/widget/") ||
      ((req.method === "POST" || req.method === "OPTIONS") &&
        /^\/api\/projects\/[^/]+\/reports$/.test(req.path));
    // A browser may send `Origin: null` when submitting the assistant consent form. That form is
    // bound to its browser by a cookie and carries a single-use token, so a null origin is accepted
    // there only; a foreign origin is still refused.
    const consentForm = req.method === "POST" && req.path === "/oauth/consent" && requestOrigin === "null";
    if (requestOrigin && !consentForm && !dashboardOriginAllowed(requestOrigin)) {
      if (!widgetRoute || !projects.origins().includes(requestOrigin))
        return next(
          fail(403, "ORIGIN_DENIED", "This request origin is not allowed."),
        );
      // Preflight permits configured hosts; actual requests also validate token binding.
      res.set({
        "Access-Control-Allow-Origin": requestOrigin,
        Vary: "Origin",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Authorization,Content-Type",
      });
      if (req.method === "OPTIONS") return res.sendStatus(204);
    }
    next();
  });
  app.use(express.json({ limit: "80mb" }));
  app.get("/api/config", (_req, res) =>
    res.json({ fixtureMode: fixture, fixtureEnabled: fixture }),
  );
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.post("/api/dev/login", async (req, res) => {
    if (!fixture) throw fail(404, "NOT_FOUND", "Not found.");
    const identity = adapter.people?.get(req.body.identityId);
    if (!identity)
      throw fail(400, "INVALID_IDENTITY", "Unknown fixture identity.");
    establish(res, identity);
    res.json({ ok: true });
  });
  app.get("/api/auth/odin/start", async (req, res) => {
    if (!adapter.authorizationUrl)
      throw fail(503, "ODIN_UNAVAILABLE", "Odin sign-in is not configured.");
    const returnTo =
      typeof req.query.returnTo === "string" &&
      /^\/(?!\/)/.test(req.query.returnTo) &&
      !/[\\\r\n]/.test(req.query.returnTo)
        ? req.query.returnTo
        : "/";
    res.redirect(await startOdin(res, { returnTo }));
  });
  // Starts an Odin sign-in. `mcpRequest` links the result to an assistant connection request
  // instead of signing in this browser.
  async function startOdin(res, { returnTo = "/", mcpRequest } = {}) {
    const state = secret(),
      verifier = secret(),
      binding = secret(),
      redirectUri = origin + "/api/auth/odin/callback";
    db.prepare("INSERT INTO oauth VALUES(?,?,?)").run(
      hash(state),
      store.seal({ verifier, returnTo, binding: hash(binding), ...(mcpRequest ? { mcpRequest } : {}) }),
      clock() + 10 * 60000,
    );
    res.cookie("br_oauth", binding, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/api/auth/odin",
      maxAge: 600000,
    });
    return adapter.authorizationUrl({
      state,
      codeChallenge: createHash("sha256")
        .update(verifier)
        .digest("base64url"),
      redirectUri,
    });
  }
  app.get("/api/auth/odin/callback", async (req, res) => {
    if (!isString(req.query.state) || !isString(req.query.code, 4000))
      throw fail(400, "INVALID_CALLBACK", "Sign-in response is incomplete.");
    const row = db
      .prepare("SELECT * FROM oauth WHERE state=?")
      .get(hash(req.query.state));
    if (!row || row.expires <= clock())
      throw fail(400, "INVALID_CALLBACK", "Sign-in request expired.");
    const data = store.unseal(row.data),
      binding = cookie(req, "br_oauth");
    if (!binding || !safeEqual(hash(binding), data.binding))
      throw fail(
        400,
        "INVALID_CALLBACK",
        "Sign-in browser verification failed.",
      );
    db.prepare("DELETE FROM oauth WHERE state=?").run(hash(req.query.state));
    const identity = await adapter.exchangeCode({
      code: req.query.code,
      codeVerifier: data.verifier,
      redirectUri: origin + "/api/auth/odin/callback",
    });
    await accessFor(identity);
    res.clearCookie("br_oauth", { path: "/api/auth/odin" });
    if (data.mcpRequest) {
      if (!mcpOAuth) throw fail(404, "NOT_FOUND", "Not found.");
      return mcpOAuth.linkIdentity(req, res, data.mcpRequest, identity);
    }
    establish(res, identity);
    res.redirect(data.returnTo);
  });
  app.post("/api/auth/key", async (req, res) => {
    if (!isString(req.body.key, 256))
      throw fail(400, "INVALID_KEY", "Enter a valid one-time key.");
    const row = db
      .prepare("SELECT * FROM collaborator_keys WHERE hash=?")
      .get(hash(req.body.key.trim()));
    if (!row || row.used || row.revoked || row.expires <= clock())
      throw fail(
        401,
        "INVALID_KEY",
        "This key is invalid, expired, or already used.",
      );
    let collaborator;
    try {
      collaborator = await adapter.getCollaborator(
        row.project,
        row.collaborator,
      );
    } catch {
      throw fail(
        503,
        "IDENTITY_UNAVAILABLE",
        "Project access could not be verified.",
      );
    }
    if (!collaborator)
      throw fail(
        403,
        "PROJECT_ACCESS_DENIED",
        "This collaborator no longer has project access.",
      );
    const identity = {
      id: collaborator.id,
      kind: "collaborator",
      name: collaborator.name,
      projectId: row.project,
    };
    const access = await accessFor(identity);
    if (
      !access.projects.some(
        (project) =>
          project.id === row.project && project.role === "collaborator",
      )
    ) {
      throw fail(
        403,
        "PROJECT_ACCESS_DENIED",
        "This collaborator no longer has project access.",
      );
    }
    // The browser keeps its sessions for other collaborator projects. A session for this same
    // project is replaced, and an Odin sign-in is replaced as before.
    const current = browserSessions(req),
      kept = current.some((session) => !collaboratorProject(session.row))
        ? []
        : current.filter((session) => collaboratorProject(session.row) !== row.project);
    // Projects this browser already holds keep their sessions.
    const linked = await linkedGrants(row, collaborator, new Set(kept.map((session) => collaboratorProject(session.row))));
    store.transaction(() => {
      const updated = db
        .prepare(
          "UPDATE collaborator_keys SET used=?,status='redeemed',payload=NULL WHERE id=? AND used IS NULL AND revoked=0 AND expires>?",
        )
        .run(clock(), row.id, clock());
      if (!updated.changes)
        throw fail(
          401,
          "INVALID_KEY",
          "This key is invalid, expired, or already used.",
        );
      // A grant revoked while Odin was being checked is left out.
      const live = db.prepare("SELECT 1 FROM collaborator_keys WHERE id=? AND used IS NOT NULL AND revoked=0");
      establish(res, identity, row.id, kept, linked.filter((item) => live.get(item.keyId)));
    });
    res.json({ ok: true });
  });
  async function authenticate(req, res, next) {
    try {
      let row, widget;
      const mcpAuth = req[MCP_AUTH];
      if (mcpAuth) {
        // An assistant tool call dispatched in-process for a linked connection. It carries no
        // cookie, so it needs no CSRF token; access is checked below like any session.
        row = getSession(mcpAuth.sessionHash);
      } else if (req.headers.authorization?.startsWith("Bearer ")) {
        widget = db
          .prepare("SELECT * FROM widget_tokens WHERE hash=?")
          .get(hash(req.headers.authorization.slice(7)));
        if (
          !widget ||
          widget.expires <= clock() ||
          widget.origin !== req.headers.origin
        )
          throw fail(
            401,
            "INVALID_TOKEN",
            "Reconnect the reporter to continue.",
          );
        if (!(
          req.path.startsWith("/api/widget/") ||
          (req.method === "POST" &&
            /^\/api\/projects\/[^/]+\/reports$/.test(req.path))
        ))
          throw fail(
            403,
            "TOKEN_SCOPE",
            "The widget cannot use this endpoint.",
          );
        row = getSession(widget.session_hash);
      } else {
        if (req.headers.origin && !dashboardOriginAllowed(req.headers.origin))
          throw fail(
            403,
            "ORIGIN_DENIED",
            "Dashboard sessions cannot be used from this origin.",
          );
        row = sessionFor(req, browserSessions(req))?.row ?? null;
      }
      requireLiveSession(row);
      const mutation = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      if (
        !widget &&
        !mcpAuth &&
        mutation &&
        !safeEqual(req.headers["x-csrf-token"], row.csrf)
      )
        throw fail(403, "CSRF", "Refresh the page before trying again.");
      // Every assistant request renews its linked session (mcp/server.js), reads included, so it
      // renews the Odin session behind it too. Otherwise a connection used only to read would lose
      // Odin access 30 days after its last change while still looking connected.
      const identity = store.unseal(row.identity),
        access = await accessFor(identity, { row, activity: mutation || Boolean(mcpAuth) });
      requireLiveSession(getSession(row.hash));
      if (
        widget &&
        !access.projects.some(
          (p) =>
            p.id === widget.project &&
            p.sites.some(
              (s) => s.id === widget.site && siteAllows(s, widget.origin),
            ),
        )
      )
        throw fail(
          403,
          "PROJECT_ACCESS_DENIED",
          "Project access is no longer available.",
        );
      if (
        !widget &&
        !mcpAuth &&
        !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        !safeEqual(req.headers["x-csrf-token"], row.csrf)
      )
        throw fail(403, "CSRF", "Refresh the page before trying again.");
      req.auth = { row, identity, access, widget, mcp: Boolean(mcpAuth) };
      next();
    } catch (error) {
      next(error);
    }
  }
  function projectAccess(req, internal = false) {
    const project = req.auth.access.projects.find(
      (p) => p.id === req.params.projectId,
    );
    if (
      !project ||
      (req.auth.widget && req.auth.widget.project !== project.id) ||
      (internal && project.role !== "internal")
    )
      throw fail(
        403,
        "PROJECT_ACCESS_DENIED",
        "You do not have access to this action.",
      );
    return project;
  }
  function reportAccess(req, internal = false) {
    const project = projectAccess(req, internal),
      row = db
        .prepare("SELECT * FROM reports WHERE id=? AND project=?")
        .get(req.params.id, project.id);
    if (!row || !audience.canSee(row, project, req.auth.identity))
      throw fail(404, "NOT_FOUND", "Report not found.");
    return row;
  }
  registerProjectRoutes({ app, authenticate, projectAccess, projects, db, clock });
  // Events are recorded whether or not assistant access is on, so turning it on never
  // replays history; undelivered records are purged after seven days.
  const mcpEvents = createMcpEvents({
    store, clock, origin,
    accessFor: (identity, options) => accessFor(identity, options),
    liveGrant: (id) => mcpOAuth?.liveGrant(id) ?? null,
    callbackHosts: mcp?.eventCallbackHosts ?? [],
    allowLoopbackCallbacks: Boolean(mcp?.allowLoopbackCallbacks),
    ...(eventPost ? { post: eventPost } : {}),
  });
  const mcpOAuth = mcp
    ? createMcpOAuth({
        app, store, clock, origin, secure, fixture, adapter, authenticate,
        accessFor: (identity, options) => accessFor(identity, options),
        startOdin,
        redirectOrigins: mcp.clientRedirectOrigins ?? [],
        allowLoopbackRedirects: fixture || Boolean(mcp.allowLoopbackRedirects),
        onRevoke: (grantId) => mcpEvents.revokeGrant(grantId),
      })
    : null;
  if (mcpOAuth)
    registerMcp({
      app, origin, oauth: mcpOAuth, events: mcpEvents,
      dispatch: createDispatcher(app),
      touchSession: (sessionHash) =>
        db.prepare("UPDATE sessions SET last_activity=? WHERE hash=? AND revoked=0 AND last_activity>?").run(clock(), sessionHash, clock() - SESSION_LIFETIME),
    });
  const documents = registerDocuments({ app, authenticate, reportAccess, store, attachments, clock, limits: documentLimits });
  const faultlineReport = registerFaultline({ app, authenticate, projectAccess, reportAccess, store, attachments, documents, adapter, origin, faultlineOrigin, fetchImpl: faultlineFetch, clock, reportUpdates, metadataQueue, metadataConfig, metadataFetch, odinSync });
  // Why the reporter cannot add information now, or null when they can. Status and FaultLine
  // do not matter: the reporter can respond at any stage, including after resolution.
  function additionBlock(row) {
    if (row.cleanup_status === "deleting") return "deleting";
    if (db.prepare("SELECT count(*) AS n FROM report_additions WHERE report_id=?").get(row.id).n >= 50) return "limit";
    return null;
  }
  const { isParticipant } = audience;
  const ADDITION_BLOCKED = {
    limit: [409, "ADDITION_LIMIT", "This report already has 50 additions. Create a new bug instead."],
    deleting: [409, "CLEANUP_STARTED", "This report is being deleted."],
  };
  // Stores the reporter's text and files on their report, from the inbox or an email reply.
  // Repeating a request ID adds nothing again; the result is false for a repeat.
  function addInformation(row, { requestId, text, files, author, source = "inbox", created = clock() }) {
    const replayed = () => {
      const existing = db.prepare("SELECT report_id FROM report_additions WHERE id=?").get(requestId);
      if (existing && existing.report_id !== row.id) throw fail(409, "ADDITION_CONFLICT", "This request was already used for another report.");
      return !!existing;
    };
    const check = (current) => {
      const reason = additionBlock(current);
      if (reason) throw fail(...ADDITION_BLOCKED[reason]);
    };
    if (replayed()) return false;
    check(row);
    let added = false;
    attachments.stage(files);
    try {
      store.transaction(() => {
        if (replayed()) return;
        check(db.prepare("SELECT * FROM reports WHERE id=?").get(row.id));
        db.prepare("INSERT INTO report_additions(id,report_id,created,data) VALUES(?,?,?,?)").run(requestId, row.id, created,
          JSON.stringify({ text, author, ...(source === "inbox" ? {} : { source }), recorded: reportActivity.nextStored(row.id) }));
        attachments.insert(row.id, files, null, requestId);
        notifyAssignee(db.prepare("SELECT * FROM reports WHERE id=?").get(row.id), "addition", text, author, files.length);
        added = true;
      });
    } finally {
      if (!added) attachments.discard(files);
    }
    if (added) reportUpdates.run().catch(() => {});
    return added;
  }
  // Tells a bug's assignee that its reporter added information or reopened it, in the same
  // transaction. A reporter assigned to their own bug is not told.
  function notifyAssignee(report, updateType, comment, author, fileCount) {
    if (!assigneeEmails || !report.assignee || (report.reporter_kind === "internal" && report.reporter_id === report.assignee)) return;
    const data = JSON.parse(report.data);
    reportUpdates.enqueue(report, report.status, comment || "", author?.name || data.reporter?.name || "The reporter", titleFor(report.id, data.description),
      { updateType, recipient: { kind: "internal", id: report.assignee, name: null }, fileCount });
  }
  const replyPoller = createEmailReplies({ store, adapter, projects, addInformation, audience, clock, enabled: emailReplies });
  // `viewer` is the person reading the detail; the reporter also learns whether they can add information.
  function reportJson(row, detail = false, internal = false, viewer = null) {
    const data = JSON.parse(row.data);
    const result = {
      id: row.id,
      kind: data.kind ?? "bug",
      ...(data.kind === "content" ? { pageTitle: data.pageTitle } : {}),
      description: data.description,
      ...metadataQueue.read(row.id),
      status: row.status,
      priority: row.priority,
      assigneeId: row.assignee,
      reporter: data.reporter,
      createdAt: iso(row.created),
      closedAt: row.closed === null ? null : iso(row.closed),
      version: row.version,
      pageUrl: data.environment?.pageUrl ?? null,
    };
    if (internal) {
      result.faultline = faultlineReport.read(row.id);
      result.faultlinePromotion = faultlineReport.promotionStatus(row.id);
      if (detail) result.odin = odinSync.read(row.id);
    }
    if (detail) {
      result.updates = reportUpdates.read(row.id, internal);
      const files = attachments.list(row.id, `/api/projects/${row.project}/reports/${row.id}/attachments`).map(documents.decorate);
      result.reopenings = db
        .prepare("SELECT id,created,data FROM report_reopenings WHERE report_id=? ORDER BY created,rowid")
        .all(row.id)
        .map((item) => {
          const value = JSON.parse(item.data);
          return {
            id: item.id,
            reason: value.reason,
            reopenedBy: { name: value.author.name },
            previousStatus: value.previousStatus,
            createdAt: iso(item.created),
            attachments: files.filter((file) => file.reopeningId === item.id),
            ...(internal ? { faultline: faultlineReport.reopeningStatus(item.id) } : {}),
          };
        });
      result.additions = db
        .prepare("SELECT id,created,data FROM report_additions WHERE report_id=? ORDER BY created,rowid")
        .all(row.id)
        .map((item) => {
          const value = JSON.parse(item.data);
          return {
            id: item.id,
            text: value.text,
            addedBy: { name: value.author.name },
            source: value.source ?? "inbox",
            createdAt: iso(item.created),
            attachments: files.filter((file) => file.additionId === item.id),
          };
        });
      // The reporter and subscribers can respond: add information and reopen. Others who can see
      // every report in the project only read it.
      const participant = isParticipant(row, viewer);
      if (participant) {
        const reason = additionBlock(row);
        result.addInformation = { allowed: !reason, ...(reason ? { reason } : {}) };
      }
      if (!internal) result.participant = participant;
      result.subscribers = audience.subscribers(row.id).map((person) => (internal ? person : { name: person.name }));
      Object.assign(result, {
        descriptionHtml: data.descriptionHtml || null,
        siteId: data.siteId,
        capturedAt: data.capturedAt,
        environment: data.environment,
        annotations: data.annotations,
        logs: data.logs,
        trail: data.trail || [],
        completeness: data.completeness,
        attachments: files.filter((file) => !file.reopeningId && !file.additionId),
        ...(data.screenshot === false ? {} : { imageUrl: `/api/projects/${row.project}/reports/${row.id}/image` }),
        ...(data.original
          ? {
              originalImageUrl: `/api/projects/${row.project}/reports/${row.id}/original-image`,
            }
          : {}),
      });
      if (data.kind === "content") {
        const imageUrl = (capture, side) => `/api/projects/${row.project}/reports/${row.id}/content-images/${encodeURIComponent(capture.id)}/${side}`;
        Object.assign(result, {
          note: data.note,
          changeSetId: data.changeSetId,
          alsoShows: data.alsoShows,
          edits: data.edits,
          captures: data.captures.map((capture) => ({
            ...capture,
            after: { ...capture.after, url: imageUrl(capture, "after") },
            before: { ...capture.before, url: imageUrl(capture, "before") },
          })),
          changeSet: changeSet(row, data.changeSetId, internal, viewer),
        });
      }
      if (internal)
        result.comments = db
          .prepare("SELECT data FROM comments WHERE report_id=? ORDER BY rowid")
          .all(row.id)
          .map((r) => JSON.parse(r.data));
    }
    return result;
  }
  // The other reports sent in the same change set as a content report, limited to those this
  // person may open.
  function changeSet(row, changeSetId, internal, viewer) {
    const project = { id: row.project, role: internal ? "internal" : "collaborator" };
    return db
      .prepare("SELECT * FROM reports WHERE project=? AND json_extract(data,'$.changeSetId')=? AND id<>? ORDER BY created,rowid")
      .all(row.project, changeSetId, row.id)
      .filter((other) => audience.canSee(other, project, viewer))
      .map((other) => {
        const data = JSON.parse(other.data);
        return { id: other.id, title: titleFor(other.id, data.description), pageUrl: data.environment?.pageUrl ?? null, status: other.status };
      });
  }
  // The reporter's receipt and tracking link. It commits with the report, so a replayed
  // submission never queues a second one; Odin resolves the reporter's address when sending.
  function confirmSubmission(id) {
    const row = db.prepare("SELECT * FROM reports WHERE id=?").get(id),
      data = JSON.parse(row.data);
    reportUpdates.enqueue(row, row.status, data.kind === "content" ? CONTENT_RECEIPT : RECEIPT, data.reporter.name, titleFor(id, data.description), { updateType: "submitted" });
  }
  const activity = (req, res) => {
    requireLiveSession(getSession(req.auth.row.hash));
    touch(req.auth.row);
    if (!req.auth.widget) refreshCookie(req, res);
  };
  app.get("/api/session", authenticate, async (req, res) => {
    // Lists the projects of every session in this browser. Each project's access is checked
    // with its own session, so one that fails leaves the others listed.
    const views = [{ identity: req.auth.identity, access: req.auth.access }];
    if (!req.auth.widget && !req.auth.mcp)
      for (const { row } of browserSessions(req)) {
        if (row.hash === req.auth.row.hash) continue;
        const identity = store.unseal(row.identity);
        try {
          views.push({ identity, access: await accessFor(identity, { row }) });
        } catch {
          /* That project is left out until its access can be verified. */
        }
      }
    const projectList = [];
    for (const { identity, access } of views)
      for (const p of access.projects)
        if (!projectList.some((item) => item.id === p.id))
          // A collaborator's reportScope says whether they see only their own and subscribed reports or all of them.
          projectList.push(p.role === "collaborator" ? { ...p, reportScope: audience.seesAll(p.id, identity) ? "all" : "own" } : p);
    res.json({
      identity: safeIdentity(req.auth.access.identity),
      projects: projectList,
      availableProjects: req.auth.access.available || [],
      csrfToken: req.auth.row.csrf,
      fixtureEnabled: fixture,
    });
  });
  app.post("/api/session/activity", authenticate, (req, res) => {
    activity(req, res);
    res.json({ expiresAt: iso(clock() + SESSION_LIFETIME) });
  });
  // Signing out ends every session in this browser.
  app.post("/api/logout", async (req, res) => {
    const rows = cookieTokens(req)
      .map((token) => getSession(hash(token)))
      .filter(Boolean);
    if (rows.length) {
      if (!rows.some((row) => safeEqual(req.headers["x-csrf-token"], row.csrf)))
        throw fail(403, "CSRF", "Refresh the page before trying again.");
      for (const row of rows)
        db.prepare("UPDATE sessions SET revoked=1 WHERE hash=?").run(row.hash);
      for (const row of rows)
        try {
          await adapter.revoke?.(store.unseal(row.identity));
        } catch {
          /* Local logout must succeed while Odin is unavailable. */
        }
    }
    res.clearCookie(sessionCookie, { path: "/" });
    res.json({ ok: true });
  });
  app.post("/api/widget/authorize", authenticate, (req, res) => {
    if (req.auth.widget)
      throw fail(
        403,
        "SERVICE_SESSION_REQUIRED",
        "Connect through the reporting service.",
      );
    const { projectId, siteId, origin: hostOrigin, nonce } = req.body;
    const project = req.auth.access.projects.find((p) => p.id === projectId);
    if (
      !project?.sites.some((s) => s.id === siteId && siteAllows(s, hostOrigin)) ||
      !isString(nonce, 200)
    )
      throw fail(
        403,
        "SITE_DENIED",
        "This website is not configured for this project.",
      );
    if (project.sites.find((s) => s.id === siteId).reportingEnabled === false)
      throw reportingDisabled();
    const code = secret();
    db.prepare("INSERT INTO handoffs VALUES(?,?,?)").run(
      hash(code),
      JSON.stringify({
        projectId,
        siteId,
        origin: hostOrigin,
        nonce,
        sessionHash: req.auth.row.hash,
      }),
      clock() + 60000,
    );
    activity(req, res);
    res.json({ code });
  });
  app.post("/api/widget/exchange", async (req, res) => {
    if (!isString(req.body.code, 256))
      throw fail(401, "INVALID_CODE", "Reconnect the reporter.");
    const row = db
      .prepare("SELECT * FROM handoffs WHERE hash=?")
      .get(hash(req.body.code));
    if (!row || row.expires <= clock())
      throw fail(401, "INVALID_CODE", "Reconnect the reporter.");
    const data = JSON.parse(row.data);
    if (
      data.projectId !== req.body.projectId ||
      data.siteId !== req.body.siteId ||
      data.nonce !== req.body.nonce ||
      data.origin !== req.headers.origin
    )
      throw fail(
        403,
        "INVALID_BINDING",
        "Reporter authorization does not match this website.",
      );
    const session = requireLiveSession(getSession(data.sessionHash)),
      access = await accessFor(store.unseal(session.identity), {
        row: session,
      });
    if (
      !access.projects.some(
        (p) =>
          p.id === data.projectId &&
          p.sites.some((s) => s.id === data.siteId && siteAllows(s, data.origin)),
      )
    )
      throw fail(
        403,
        "PROJECT_ACCESS_DENIED",
        "Project access is no longer available.",
      );
    if (projects.get(data.projectId)?.sites.find((s) => s.id === data.siteId)?.reportingEnabled === false)
      throw reportingDisabled();
    const token = secret(),
      expires = clock() + TOKEN_LIFETIME;
    store.transaction(() => {
      requireLiveSession(getSession(data.sessionHash));
      const consumed = db
        .prepare("DELETE FROM handoffs WHERE hash=? AND expires>?")
        .run(hash(req.body.code), clock());
      if (!consumed.changes)
        throw fail(401, "INVALID_CODE", "Reconnect the reporter.");
      db.prepare("INSERT INTO widget_tokens VALUES(?,?,?,?,?,?)").run(
        hash(token),
        data.sessionHash,
        data.projectId,
        data.siteId,
        data.origin,
        expires,
      );
    });
    res.json({
      token,
      expiresAt: iso(expires),
      identity: safeIdentity(access.identity),
    });
  });
  app.post("/api/widget/logout", (req, res) => {
    const token = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice(7)
      : null;
    if (!isString(token, 256))
      throw fail(401, "TOKEN_REQUIRED", "A widget token is required.");
    const tokenHash = hash(token);
    const widget = db.prepare("SELECT origin FROM widget_tokens WHERE hash=?").get(tokenHash);
    if (widget && widget.origin !== req.headers.origin)
      throw fail(403, "ORIGIN_DENIED", "This token belongs to another website.");
    // Revoke only this tab's token, including during an Odin outage or after expiry.
    db.prepare("DELETE FROM widget_tokens WHERE hash=?").run(tokenHash);
    res.json({ ok: true });
  });
  app.get("/api/widget/session", authenticate, (req, res) => {
    if (!req.auth.widget)
      throw fail(401, "TOKEN_REQUIRED", "A widget token is required.");
    res.json({
      identity: safeIdentity(req.auth.access.identity),
      expiresAt: iso(req.auth.widget.expires),
    });
  });
  // The installed script asks whether to show its bug icon. Project and site identifiers are
  // public, so this needs no sign-in and reveals only whether this page's website takes reports.
  app.get("/api/widget/status", (req, res) => {
    const site = projects
      .get(String(req.query.projectId ?? ""))
      ?.sites.find((s) => s.id === req.query.siteId);
    const reportingEnabled = Boolean(
      site && site.reportingEnabled !== false && siteAllows(site, req.headers.origin),
    );
    res.json({ reportingEnabled, contentEditing: reportingEnabled && site.contentEditing === true });
  });
  app.post("/api/widget/activity", authenticate, (req, res) => {
    if (
      !req.auth.widget ||
      !["enable", "capture", "edit", "submit", "view"].includes(
        req.body.activity,
      )
    )
      throw fail(400, "INVALID_ACTIVITY", "Unsupported activity.");
    if (projects.get(req.auth.widget.project)?.sites.find((s) => s.id === req.auth.widget.site)?.reportingEnabled === false)
      throw reportingDisabled();
    activity(req, res);
    const expires = clock() + TOKEN_LIFETIME;
    db.prepare("UPDATE widget_tokens SET expires=? WHERE hash=?").run(
      expires,
      req.auth.widget.hash,
    );
    res.json({ expiresAt: iso(expires) });
  });
  app.get("/api/projects/:projectId/reports", authenticate, (req, res) => {
    const project = projectAccess(req),
      query = req.query,
      clauses = ["project=?"],
      parameters = [project.id];
    const visible = audience.listClause(project, req.auth.identity);
    if (visible) {
      clauses.push(visible.sql);
      parameters.push(...visible.params);
    }
    const from = query.from ? Date.parse(query.from) : null,
      to = query.to ? Date.parse(query.to) : null;
    if (
      (from !== null && !Number.isFinite(from)) ||
      (to !== null && !Number.isFinite(to))
    )
      throw fail(400, "INVALID_FILTER", "Choose valid dates.");
    for (const field of ["status", "priority", "assignee"]) {
      const values = query[field] === undefined ? [] : [...new Set(Array.isArray(query[field]) ? query[field] : [query[field]])];
      if (values.length > 100 || values.some(value => typeof value !== 'string' || !value || value.length > 200)) throw fail(400, "INVALID_FILTER", "Choose valid filter values.");
      if (field === 'status' && values.some(value => !statuses.includes(value)) || field === 'priority' && values.some(value => !priorities.includes(value))) throw fail(400, "INVALID_FILTER", "Choose valid statuses and priorities.");
      const selected = values.filter(value => field !== 'assignee' || value !== 'unassigned');
      const alternatives = [];
      if (selected.length) { alternatives.push(`${field} IN (${selected.map(() => '?').join(',')})`); parameters.push(...selected); }
      if (field === 'assignee' && values.includes('unassigned')) alternatives.push('assignee IS NULL');
      if (alternatives.length) clauses.push('(' + alternatives.join(' OR ') + ')');
    }
    if (from !== null) {
      clauses.push("created>=?");
      parameters.push(from);
    }
    if (to !== null) {
      clauses.push("created<=?");
      parameters.push(to);
    }
    if (query.search) {
      clauses.push(
        "instr(lower(json_extract(data,'$.description') || ' ' || coalesce((SELECT result FROM metadata_jobs WHERE report_id=reports.id),'') || ' ' || id || ' ' || coalesce(json_extract(data,'$.environment.pageUrl'),'')),lower(?))>0",
      );
      parameters.push(String(query.search));
    }
    // Reports stored without a kind are bug reports.
    if (query.kind !== undefined) {
      if (!["bug", "content"].includes(query.kind)) throw fail(400, "INVALID_FILTER", "Choose bug or content reports.");
      clauses.push("coalesce(json_extract(data,'$.kind'),'bug')=?");
      parameters.push(query.kind);
    }
    const where = clauses.join(" AND "),
      total = db
        .prepare("SELECT count(*) AS total FROM reports WHERE " + where)
        .get(...parameters).total;
    const limit = Math.min(
        100,
        Math.max(1, Math.floor(Number(query.limit) || 25)),
      ),
      offset = Math.max(0, Math.floor(Number(query.offset) || 0));
    const projection =
      "id,project,created,closed,version,status,priority,assignee,json_object('kind',json_extract(data,'$.kind'),'pageTitle',json_extract(data,'$.pageTitle'),'description',json_extract(data,'$.description'),'reporter',json_extract(data,'$.reporter'),'environment',json_object('pageUrl',json_extract(data,'$.environment.pageUrl'))) AS data";
    // New activity belongs to internal members. Assistants see the linked person's, but list
    // reports in the documented order, and reading never marks anything seen.
    const internal = project.role === "internal",
      assistant = Boolean(req[MCP_AUTH]),
      viewer = internal ? req.auth.identity : null,
      activityColumns = reportActivity.columns({ internal, viewer });
    if (query.attention !== undefined && (query.attention !== "new" || !viewer))
      throw fail(400, "INVALID_FILTER", "Only internal members can list reports with new activity.");
    // `newest` and `oldest` are the older names for sorting by when reports were created.
    const sort = query.sort === "newest" || query.sort === "oldest" || !Object.hasOwn(REPORT_SORTS, query.sort) ? "created" : query.sort,
      direction = query.sort === "oldest" || (query.sort !== "newest" && query.direction === "ascending") ? "ASC" : "DESC";
    const listed = `SELECT ${projection},${activityColumns.sql} FROM reports WHERE ${where}`,
      onlyNew = query.attention === "new" ? ` WHERE ${ATTENTION} IS NOT NULL` : "";
    const reports = db
      .prepare(
        `SELECT *,${ATTENTION} AS attention,${NEWEST} AS attention_at FROM (${listed})${onlyNew} ORDER BY ` +
          // A bug thought fixed that came back leads the list by date, and in the inbox new
          // activity leads it.
          (sort === "created" ? (assistant ? "" : "attention IS NOT NULL DESC,") + "status='Reopened' DESC," : "") +
          `${REPORT_SORTS[sort]} ${direction},created DESC,id LIMIT ? OFFSET ?`,
      )
      .all(...activityColumns.params, ...parameters, limit, offset)
      .map((r) => ({
        ...reportJson(r, false, internal),
        lastActivityAt: iso(r.last_activity),
        messageCount: r.message_count,
        reopenCount: r.reopen_count,
        latestMessage: reportActivity.latestMessage(r.id, internal),
        attention: r.attention,
        attentionThrough: r.attention ? iso(r.attention_at) : null,
      }));
    const attentionTotal = viewer
      ? db.prepare(`SELECT count(*) AS n FROM (${listed}) WHERE ${ATTENTION} IS NOT NULL`).get(...activityColumns.params, ...parameters).n
      : 0;
    res.json({ reports, total: onlyNew ? attentionTotal : total, attentionTotal });
  });
  app.post("/api/projects/:projectId/reports", authenticate, (req, res) => {
    const project = projectAccess(req),
      body = req.body,
      // A report with a kind is a content report: text changes on one page, with no logs,
      // annotations, or trail. Reports without one are bug reports, checked as before.
      content = body.kind === undefined ? null : parseContentReport(body, clock());
    let description, trail;
    if (content) {
      trail = [];
      if (!isString(body.clientReportId, 100) || !isString(body.siteId) || !body.environment || !isString(body.environment.pageUrl, 16000))
        throw fail(400, "INVALID_REPORT", "The report is incomplete or exceeds the evidence limits.");
    } else {
      try { description = normalizeDescription(body); } catch { throw fail(400, "INVALID_REPORT", "Enter a description of up to 20,000 characters."); }
      if (
        !isString(body.clientReportId, 100) ||
        !isString(body.siteId) ||
        !Array.isArray(body.logs) ||
        body.logs.length > 5000 ||
        Buffer.byteLength(JSON.stringify(body.logs)) > 5 * 1024 * 1024 ||
        !Array.isArray(body.annotations) ||
        Buffer.byteLength(JSON.stringify(body.annotations)) > 2 * 1024 * 1024 ||
        !body.environment ||
        !isString(body.environment.pageUrl, 16000) ||
        !Number.isFinite(Date.parse(body.capturedAt)) ||
        !body.completeness ||
        !["droppedEntries", "shortenedValues", "bytes"].every(
          (k) =>
            Number.isSafeInteger(body.completeness[k]) &&
            body.completeness[k] >= 0,
        ) ||
        (body.completeness.droppedPages !== undefined &&
          !(Number.isSafeInteger(body.completeness.droppedPages) && body.completeness.droppedPages >= 0)) ||
        !(trail = parseTrail(body.trail))
      )
        throw fail(
          400,
          "INVALID_REPORT",
          "The report is incomplete or exceeds the evidence limits.",
        );
    }
    const site = project.sites.find((s) => s.id === body.siteId);
    if (!site || (req.auth.widget && req.auth.widget.site !== site.id))
      throw fail(
        403,
        "SITE_DENIED",
        "This website is not configured for this project.",
      );
    let pageOrigin;
    try {
      pageOrigin = new URL(body.environment.pageUrl).origin;
    } catch {
      throw fail(400, "INVALID_REPORT", "The page URL is invalid.");
    }
    if (
      !siteAllows(site, pageOrigin) ||
      (req.auth.widget && pageOrigin !== req.auth.widget.origin)
    )
      throw fail(
        400,
        "INVALID_REPORT",
        "The page URL does not match the configured website.",
      );
    // A tab's trail comes from one origin's storage, so every entry shares the reported page's origin.
    if (trail.some((entry) => new URL(entry.url).origin !== pageOrigin))
      throw fail(400, "INVALID_REPORT", "The page trail does not match the reported website.");
    const previous = db
      .prepare(
        "SELECT * FROM reports WHERE project=? AND reporter_id=? AND reporter_kind=? AND client_id=?",
      )
      .get(
        project.id,
        req.auth.identity.id,
        req.auth.identity.kind,
        body.clientReportId,
      );
    if (previous) {
      activity(req, res);
      return res.json({ report: reportJson(previous), replayed: true });
    }
    // Checked after the replay lookup, so a report stored before reporting was turned off
    // still acknowledges its retry.
    if (site.reportingEnabled === false) throw reportingDisabled();
    if (content && site.contentEditing !== true)
      throw fail(409, "EDITING_DISABLED", "Page text editing is turned off for this website.");
    function decodePng(value) {
      if (
        typeof value !== "string" ||
        !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value)
      )
        throw fail(400, "INVALID_IMAGE", "A PNG screenshot is required.");
      const bytes = Buffer.from(value.slice(22), "base64");
      if (
        bytes.length > 20 * 1024 * 1024 ||
        bytes.length < 24 ||
        !bytes
          .subarray(0, 8)
          .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
        bytes.toString("ascii", 12, 16) !== "IHDR" ||
        !bytes.readUInt32BE(16) ||
        !bytes.readUInt32BE(20) ||
        bytes.readUInt32BE(16) > 32768 ||
        bytes.readUInt32BE(20) > 32768
      )
        throw fail(
          400,
          "INVALID_IMAGE",
          "The screenshot is invalid or larger than 20 MiB.",
        );
      return value.slice(22);
    }
    const screenshot = content ? null : decodePng(body.screenshot),
      original = !content && body.originalScreenshot
        ? decodePng(body.originalScreenshot)
        : null,
      files = parseAttachments(body.attachments);
    const id = randomUUID(),
      path = imagePath(id),
      temp = path + ".tmp";
    // Logs, annotations, and the trail are stored empty on content reports, so existing readers
    // keep working. Without captures there is no screenshot, as for inbox-created reports.
    const data = content ? {
      description: content.description,
      reporter: safeIdentity(req.auth.identity),
      siteId: body.siteId,
      capturedAt: content.capturedAt,
      environment: body.environment,
      ...content.fields,
      annotations: [],
      logs: [],
      trail: [],
      completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 0 },
      ...(content.fields.captures.length ? { original: true } : { screenshot: false, original: false }),
    } : {
      ...description,
      reporter: safeIdentity(req.auth.identity),
      siteId: body.siteId,
      capturedAt: body.capturedAt,
      environment: body.environment,
      annotations: body.annotations,
      logs: body.logs,
      trail,
      completeness: {
        droppedEntries: body.completeness.droppedEntries,
        shortenedValues: body.completeness.shortenedValues,
        ...(body.completeness.droppedPages === undefined ? {} : { droppedPages: body.completeness.droppedPages }),
        bytes: Buffer.byteLength(JSON.stringify(body.logs)),
      },
      original: !!original,
    };
    writeFileSync(temp, JSON.stringify(content ? content.images : { screenshot, original }), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, path);
    try {
      attachments.stage(files);
      store.transaction(() => {
        db.prepare(
          "INSERT INTO reports(id,project,reporter_id,reporter_kind,client_id,created,version,status,priority,data) VALUES(?,?,?,?,?,?,1,'New','Normal',?)",
        ).run(
          id,
          project.id,
          req.auth.identity.id,
          req.auth.identity.kind,
          body.clientReportId,
          clock(),
          JSON.stringify(data),
        );
        attachments.insert(id, files);
        metadataQueue.enqueue(id);
        faultlineReport.enqueue(id);
        odinSync.enqueue(id);
        confirmSubmission(id);
      });
    } catch (error) {
      unlinkSync(path);
      attachments.discard(files);
      const replay = db
        .prepare(
          "SELECT * FROM reports WHERE project=? AND reporter_id=? AND reporter_kind=? AND client_id=?",
        )
        .get(
          project.id,
          req.auth.identity.id,
          req.auth.identity.kind,
          body.clientReportId,
        );
      if (replay) {
        activity(req, res);
        return res.json({ report: reportJson(replay), replayed: true });
      }
      throw error;
    }
    activity(req, res);
    reportUpdates.run().catch(() => {});
    res.status(201).json({
      report: reportJson(
        db.prepare("SELECT * FROM reports WHERE id=?").get(id),
      ),
      replayed: false,
    });
  });
  // Dashboard-created bugs have no browser capture. Anyone who may report from the
  // website may use this; widget tokens are rejected by authenticate's token scope.
  app.post("/api/projects/:projectId/dashboard-reports", authenticate, (req, res) => {
    const project = projectAccess(req),
      body = req.body;
    let description;
    try { description = normalizeDescription(body); } catch { throw fail(400, "INVALID_REPORT", "Enter a description of up to 20,000 characters."); }
    if (!isString(body.clientReportId, 100))
      throw fail(400, "INVALID_REPORT", "The report is incomplete.");
    const find = () =>
      db
        .prepare("SELECT * FROM reports WHERE project=? AND reporter_id=? AND reporter_kind=? AND client_id=?")
        .get(project.id, req.auth.identity.id, req.auth.identity.kind, body.clientReportId);
    const previous = find();
    if (previous) {
      activity(req, res);
      return res.json({ report: reportJson(previous), replayed: true });
    }
    const files = parseAttachments(body.attachments),
      id = randomUUID(),
      data = {
        ...description,
        reporter: safeIdentity(req.auth.identity),
        source: "dashboard",
        capturedAt: iso(clock()),
        environment: null,
        annotations: [],
        logs: [],
        completeness: { droppedEntries: 0, shortenedValues: 0, bytes: 0 },
        screenshot: false,
        original: false,
      };
    try {
      attachments.stage(files);
      store.transaction(() => {
        db.prepare(
          "INSERT INTO reports(id,project,reporter_id,reporter_kind,client_id,created,version,status,priority,data) VALUES(?,?,?,?,?,?,1,'New','Normal',?)",
        ).run(id, project.id, req.auth.identity.id, req.auth.identity.kind, body.clientReportId, clock(), JSON.stringify(data));
        attachments.insert(id, files);
        metadataQueue.enqueue(id);
        faultlineReport.enqueue(id);
        odinSync.enqueue(id);
        confirmSubmission(id);
      });
    } catch (error) {
      attachments.discard(files);
      const replay = find();
      if (replay) {
        activity(req, res);
        return res.json({ report: reportJson(replay), replayed: true });
      }
      throw error;
    }
    activity(req, res);
    reportUpdates.run().catch(() => {});
    res.status(201).json({
      report: reportJson(db.prepare("SELECT * FROM reports WHERE id=?").get(id)),
      replayed: false,
    });
  });
  app.get("/api/projects/:projectId/reports/:id", authenticate, (req, res) => {
    const row = reportAccess(req);
    // Opening a report in the inbox clears its new activity for that person. An assistant reading
    // it on their behalf does not; it acknowledges what it showed them through /seen.
    const internal = projectAccess(req).role === "internal",
      newActivity = internal ? reportActivity.newActivity(row.id, req.auth.identity) : undefined;
    // HEAD runs this handler too, but shows nothing.
    if (internal && !req[MCP_AUTH] && req.method === "GET") reportActivity.markSeen(row.id, req.auth.identity);
    res.json({
      report: { ...reportJson(row, true, internal, req.auth.identity), ...(internal ? { newActivity } : {}) },
    });
  });
  // Marks a report's new activity seen through the stored time of activity that was delivered to
  // this person. Activity stored after it stays new. Sends nothing.
  app.post("/api/projects/:projectId/reports/:id/seen", authenticate, (req, res) => {
    const row = reportAccess(req, true), through = typeof req.body?.through === "string" ? Date.parse(req.body.through) : NaN;
    if (!Number.isFinite(through) || new Date(through).toISOString() !== req.body.through)
      throw fail(400, "INVALID_ACKNOWLEDGEMENT", "Use the exact newActivity.through time from the report.");
    if (!reportActivity.acknowledge(row.id, req.auth.identity, through))
      throw fail(409, "ACTIVITY_NOT_FOUND", "This report has no new activity at that time. Read the report again.");
    activity(req, res);
    res.json({ newActivity: reportActivity.newActivity(row.id, req.auth.identity) });
  });
  for (const [route, key] of [
    ["image", "screenshot"],
    ["original-image", "original"],
  ])
    app.get(
      "/api/projects/:projectId/reports/:id/" + route,
      authenticate,
      (req, res) => {
        const row = reportAccess(req);
        if (JSON.parse(row.data).screenshot === false)
          throw fail(404, "NOT_FOUND", "This report has no screenshot.");
        let asset;
        try {
          asset = JSON.parse(readFileSync(imagePath(row.id), "utf8"))[key];
        } catch {
          throw fail(
            503,
            "IMAGE_UNAVAILABLE",
            "The image is temporarily unavailable.",
          );
        }
        if (!asset) throw fail(404, "NOT_FOUND", "Image not found.");
        res.type("png").send(Buffer.from(asset, "base64"));
      },
    );
  // One side of one capture on a content report: the page before or after its edits.
  app.get("/api/projects/:projectId/reports/:id/content-images/:captureId/:side", authenticate, (req, res) => {
    const row = reportAccess(req), data = JSON.parse(row.data), { captureId, side } = req.params;
    if (data.kind !== "content" || !["before", "after"].includes(side) || !data.captures.some((capture) => capture.id === captureId))
      throw fail(404, "NOT_FOUND", "Image not found.");
    let asset;
    try {
      asset = JSON.parse(readFileSync(imagePath(row.id), "utf8")).captures[captureId][side];
    } catch {
      throw fail(503, "IMAGE_UNAVAILABLE", "The image is temporarily unavailable.");
    }
    res.type("png").send(Buffer.from(asset, "base64"));
  });
  app.get(
    "/api/projects/:projectId/reports/:id/attachments/:attachmentId",
    authenticate,
    (req, res) => {
      const row = reportAccess(req),
        file = attachments.get(row.id, req.params.attachmentId);
      if (!file) throw fail(404, "NOT_FOUND", "Attachment not found.");
      let bytes;
      try {
        bytes = attachments.read(file.id);
      } catch {
        throw fail(503, "ATTACHMENT_UNAVAILABLE", "The attachment is temporarily unavailable.");
      }
      const inline = req.query.inline === "1" && ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif"].includes(file.media_type);
      res.set({
        "Content-Type": file.media_type,
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${file.name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      res.send(bytes);
    },
  );
  app.patch(
    "/api/projects/:projectId/reports/:id",
    authenticate,
    async (req, res) => {
      const row = reportAccess(req, true),
        body = req.body;
      if (
        !Number.isInteger(body.version) ||
        (body.status !== undefined && !statuses.includes(body.status)) ||
        (body.priority !== undefined && !priorities.includes(body.priority))
      )
        throw fail(
          400,
          "INVALID_UPDATE",
          "Choose a valid status and priority.",
        );
      if (body.assigneeId !== undefined && body.assigneeId !== null) {
        let members;
        try {
          members = await adapter.getMembers(row.project, req.auth.identity);
        } catch {
          throw fail(
            503,
            "IDENTITY_UNAVAILABLE",
            "Assignees could not be verified.",
          );
        }
        if (!members.some((m) => m.id === body.assigneeId))
          throw fail(
            400,
            "INVALID_ASSIGNEE",
            "Choose an internal project member.",
          );
      }
      if (body.customerComment !== undefined && (typeof body.customerComment !== 'string' || body.customerComment.length > 20000)) throw fail(400, 'INVALID_COMMENT', 'Keep the customer-facing comment under 20,000 characters.');
      const status = body.status ?? row.status,
        closed =
          status === "Closed"
            ? row.status === "Closed"
              ? row.closed
              : clock()
            : null;
      if (row.cleanup_status === "deleting")
        throw fail(
          409,
          "CLEANUP_STARTED",
          "Deletion has started for this report. It cannot be reopened.",
        );
      store.transaction(() => {
      const updated = db
        .prepare(
          "UPDATE reports SET status=?,priority=?,assignee=?,closed=?,version=version+1,cleanup_status='pending' WHERE id=? AND version=? AND cleanup_status!='deleting'",
        )
        .run(
          status,
          body.priority ?? row.priority,
          body.assigneeId === undefined ? row.assignee : body.assigneeId,
          closed,
          row.id,
          body.version,
        );
      if (!updated.changes)
        throw fail(
          409,
          "VERSION_CONFLICT",
          "This report changed. Refresh it before saving again.",
        );
      odinSync.touch(row.id, req.auth.identity.id);
      if (status !== row.status && ['Resolved', 'Closed'].includes(status)) {
        reportUpdates.enqueue({ ...row, priority: body.priority ?? row.priority }, status, (body.customerComment || '').trim(), req.auth.identity.name,
          updateTitle(row.id, JSON.parse(row.data)));
      }
      });
      activity(req, res);
      res.json({
        report: reportJson(
          db.prepare("SELECT * FROM reports WHERE id=?").get(row.id),
          true,
          true,
          req.auth.identity,
        ),
      });
    },
  );
  // The reporter and subscribers may reopen a resolved or closed report; internal members may reopen any.
  // The reason and files are kept with the report. For a report linked to FaultLine, an internal member
  // then chooses whether its incident reopens or it goes as a new incident; reopening sends nothing.
  app.post('/api/projects/:projectId/reports/:id/reopen', authenticate, (req, res) => {
    const row = reportAccess(req), internal = projectAccess(req).role === 'internal', body = req.body;
    if (!internal && !isParticipant(row, req.auth.identity))
      throw fail(403, 'NOT_PARTICIPANT', 'Only the reporter and subscribers can reopen this report.');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (typeof body.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId) || !Number.isInteger(body.version) || !reason || reason.length > 10000)
      throw fail(400, 'INVALID_REOPEN', 'Explain what still goes wrong in up to 10,000 characters.');
    const requestId = body.requestId.toLowerCase();
    const replayed = () => {
      const existing = db.prepare('SELECT report_id FROM report_reopenings WHERE id=?').get(requestId);
      if (existing && existing.report_id !== row.id) throw fail(409, 'REOPEN_CONFLICT', 'This reopen request was already used for another report.');
      return !!existing;
    };
    const respond = () => {
      activity(req, res);
      res.json({ report: reportJson(db.prepare('SELECT * FROM reports WHERE id=?').get(row.id), true, internal, req.auth.identity) });
    };
    const check = (current) => {
      if (current.cleanup_status === 'deleting') throw fail(409, 'CLEANUP_STARTED', 'Deletion has started for this report. It cannot be reopened.');
      if (!['Resolved', 'Closed'].includes(current.status)) throw fail(409, 'NOT_REOPENABLE', 'Only resolved or closed reports can be reopened.');
      if (current.version !== body.version) throw fail(409, 'VERSION_CONFLICT', 'This report changed. Review the latest version before reopening it.');
      if (db.prepare('SELECT count(*) AS n FROM report_reopenings WHERE report_id=?').get(current.id).n >= 20)
        throw fail(409, 'REOPEN_LIMIT', 'This report has been reopened 20 times. Create a new bug instead.');
    };
    if (replayed()) return respond();
    check(row);
    const files = parseAttachments(body.attachments);
    let created = false;
    attachments.stage(files);
    try {
      store.transaction(() => {
        if (replayed()) return;
        const current = db.prepare('SELECT * FROM reports WHERE id=?').get(row.id);
        check(current);
        db.prepare('INSERT INTO report_reopenings(id,report_id,created,data) VALUES(?,?,?,?)').run(requestId, row.id, clock(),
          JSON.stringify({ reason, author: safeIdentity(req.auth.identity), previousStatus: current.status, recorded: reportActivity.nextStored(row.id) }));
        attachments.insert(row.id, files, requestId);
        db.prepare("UPDATE reports SET status='Reopened',closed=NULL,version=version+1,cleanup_status='pending' WHERE id=?").run(row.id);
        if (isParticipant(current, req.auth.identity))
          notifyAssignee(db.prepare('SELECT * FROM reports WHERE id=?').get(row.id), 'reopening', reason, safeIdentity(req.auth.identity), files.length);
        odinSync.touch(row.id, internal ? req.auth.identity.id : null);
        created = true;
      });
    } finally {
      if (!created) attachments.discard(files);
    }
    if (created) reportUpdates.run().catch(() => {});
    respond();
  });
  // The reporter or a subscriber adds details or files to the report, for example after following
  // its receipt link. Additions stay in Bug Reporter; they are not sent to FaultLine or Odin.
  app.post('/api/projects/:projectId/reports/:id/additions', authenticate, (req, res) => {
    const row = reportAccess(req), internal = projectAccess(req).role === 'internal', body = req.body || {};
    if (!isParticipant(row, req.auth.identity))
      throw fail(403, 'NOT_REPORTER', internal ? 'Only the reporter and subscribers can add information to this bug. Use an internal comment instead.' : 'Only the reporter and subscribers can add information to this bug.');
    const text = typeof body.text === 'string' ? body.text.trim() : body.text === undefined ? '' : null;
    if (typeof body.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId) || text === null || text.length > 10000)
      throw fail(400, 'INVALID_ADDITION', 'Add up to 10,000 characters of text, files, or both.');
    const files = parseAttachments(body.attachments);
    if (!text && !files.length) throw fail(400, 'INVALID_ADDITION', 'Add some text or at least one file.');
    addInformation(row, { requestId: body.requestId.toLowerCase(), text, files, author: safeIdentity(req.auth.identity) });
    activity(req, res);
    res.json({ report: reportJson(db.prepare('SELECT * FROM reports WHERE id=?').get(row.id), true, internal, req.auth.identity) });
  });
  app.post('/api/projects/:projectId/reports/:id/updates', authenticate, (req, res) => {
    const row = reportAccess(req, true), { requestId, version, comment } = req.body;
    if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId) || !Number.isInteger(version) || !isString(comment, 20000) || !comment.trim())
      throw fail(400, 'INVALID_UPDATE', 'Enter a customer-facing message of up to 20,000 characters.');
    store.transaction(() => {
      const existing = db.prepare('SELECT report_id,data FROM report_updates WHERE id=?').get(requestId);
      if (existing) {
        const saved = JSON.parse(existing.data);
        if (existing.report_id !== row.id || saved.updateType !== 'manual' || saved.comment !== comment.trim() || saved.reportVersion !== version)
          throw fail(409, 'UPDATE_CONFLICT', 'This send request was already used for a different update.');
        return;
      }
      const current = db.prepare('SELECT * FROM reports WHERE id=?').get(row.id);
      if (current.cleanup_status === 'deleting') throw fail(409, 'CLEANUP_STARTED', 'This report is being deleted.');
      if (current.version !== version) throw fail(409, 'VERSION_CONFLICT', 'The status or priority may have changed. Review the latest report before sending.');
      reportUpdates.enqueue(current, current.status, comment.trim(), req.auth.identity.name, updateTitle(row.id, JSON.parse(row.data)),
        { id: requestId, updateType: 'manual' });
    });
    activity(req, res);
    res.json({ updates: reportUpdates.read(row.id, true) });
  });
  app.post('/api/projects/:projectId/reports/:id/updates/:updateId/retry', authenticate, (req, res) => {
    const row = reportAccess(req, true);
    if (!reportUpdates.retry(row.id, req.params.updateId)) throw fail(409, 'NOT_RETRYABLE', 'Only a failed notification can be retried.');
    res.json({ updates: reportUpdates.read(row.id, true) });
  });
  // Subscribers are project collaborators who receive the team's updates to the reporter.
  app.post('/api/projects/:projectId/reports/:id/subscribers', authenticate, async (req, res) => {
    const row = reportAccess(req, true), collaboratorId = req.body?.collaboratorId;
    if (!isString(collaboratorId, 200)) throw fail(400, 'INVALID_SUBSCRIBER', 'Choose a collaborator.');
    let collaborator;
    try {
      collaborator = await adapter.getCollaborator(row.project, collaboratorId);
    } catch {
      throw fail(503, 'IDENTITY_UNAVAILABLE', 'The collaborator could not be verified.');
    }
    if (!collaborator) throw fail(400, 'INVALID_SUBSCRIBER', 'Choose a collaborator on this project.');
    const person = { kind: 'collaborator', id: collaborator.id, name: collaborator.name ?? null };
    store.transaction(() => {
      const current = db.prepare('SELECT * FROM reports WHERE id=?').get(row.id);
      if (!current || current.cleanup_status === 'deleting') throw fail(409, 'CLEANUP_STARTED', 'This report is being deleted.');
      if (audience.isReporter(current, person)) throw fail(409, 'ALREADY_REPORTER', 'This collaborator reported the bug and already receives its updates.');
      if (!audience.subscriber(row.id, person) && audience.subscribers(row.id).length >= SUBSCRIBER_LIMIT)
        throw fail(409, 'SUBSCRIBER_LIMIT', `A report can have at most ${SUBSCRIBER_LIMIT} subscribers.`);
      audience.subscribe(row.id, person, req.auth.identity.id);
    });
    activity(req, res);
    res.json({ subscribers: audience.subscribers(row.id) });
  });
  app.delete('/api/projects/:projectId/reports/:id/subscribers/:collaboratorId', authenticate, (req, res) => {
    const row = reportAccess(req, true);
    audience.unsubscribe(row.id, 'collaborator', req.params.collaboratorId);
    activity(req, res);
    res.json({ subscribers: audience.subscribers(row.id) });
  });
  app.post(
    "/api/projects/:projectId/reports/:id/comments",
    authenticate,
    (req, res) => {
      const row = reportAccess(req, true);
      if (!isString(req.body.body, 20000) || !req.body.body.trim())
        throw fail(400, "INVALID_COMMENT", "Enter a comment.");
      const comment = {
        id: randomUUID(),
        authorName: req.auth.identity.name,
        authorId: req.auth.identity.id,
        body: req.body.body,
        createdAt: iso(clock()),
      };
      db.prepare("INSERT INTO comments VALUES(?,?,?)").run(
        comment.id,
        row.id,
        JSON.stringify(comment),
      );
      odinSync.touch(row.id, req.auth.identity.id);
      activity(req, res);
      res.status(201).json({ comment });
    },
  );
  app.get(
    "/api/projects/:projectId/members",
    authenticate,
    async (req, res) => {
      const project = projectAccess(req, true);
      res.json({
        members: await adapter.getMembers(project.id, req.auth.identity),
      });
    },
  );
  app.get(
    "/api/projects/:projectId/emails",
    authenticate,
    (req, res) => {
      const project = projectAccess(req, true),
        sorts = new Set([
          "createdAt",
          "sentAt",
          "recipient",
          "subject",
          "type",
          "delivery",
        ]),
        sort = req.query.sort ?? "createdAt",
        direction = req.query.direction ?? "descending",
        search = req.query.search ?? "",
        values = (name) => {
          const value = req.query[name];
          return value === undefined
            ? []
            : [...new Set(Array.isArray(value) ? value : [value])];
        },
        types = values("type"),
        deliveries = values("delivery"),
        fromText = req.query.from,
        toText = req.query.to,
        from = fromText === undefined ? null : parseIsoTimestamp(fromText),
        to = toText === undefined ? null : parseIsoTimestamp(toText);
      if (
        typeof sort !== "string" ||
        !sorts.has(sort) ||
        typeof direction !== "string" ||
        !["asc", "desc", "ascending", "descending"].includes(direction) ||
        typeof search !== "string" ||
        search.length > 500 ||
        types.length > 10 ||
        types.some(
          (value) =>
            typeof value !== "string" ||
            !["collaborator-key", "report-update"].includes(value),
        ) ||
        deliveries.length > 10 ||
        deliveries.some(
          (value) =>
            typeof value !== "string" ||
            !["queued", "sent", "failed", "unknown"].includes(value),
        ) ||
        (fromText !== undefined && !Number.isFinite(from)) ||
        (toText !== undefined && !Number.isFinite(to)) ||
        (from !== null && to !== null && from > to) ||
        (req.query.limit !== undefined &&
          (!/^\d+$/.test(String(req.query.limit)) ||
            !Number.isSafeInteger(Number(req.query.limit)) ||
            Number(req.query.limit) < 1)) ||
        (req.query.offset !== undefined &&
          (!/^\d+$/.test(String(req.query.offset)) ||
            !Number.isSafeInteger(Number(req.query.offset))))
      )
        throw fail(400, "INVALID_FILTER", "Choose valid email log filters.");
      const limit = Math.min(100, Number(req.query.limit) || 25),
        offset = Number(req.query.offset) || 0;
      res.json(
        emailLog.list(project.id, {
          search,
          sort,
          direction,
          types,
          deliveries,
          from,
          to,
          limit,
          offset,
        }),
      );
    },
  );
  app.get(
    "/api/projects/:projectId/emails/:emailId",
    authenticate,
    (req, res) => {
      const project = projectAccess(req, true),
        email = emailLog.detail(project.id, req.params.emailId);
      if (!email) throw fail(404, "NOT_FOUND", "Email not found.");
      res.json({ email });
    },
  );
  function keyJson(row) {
    return {
      id: row.id,
      status: row.revoked
        ? "revoked"
        : row.used
          ? "redeemed"
          : row.expires <= clock()
            ? "expired"
            : row.status,
      expiresAt: iso(row.expires),
      error: row.error,
    };
  }
  async function sendKey(id, { retry = false, enqueue = true } = {}) {
    let row = db.prepare("SELECT * FROM collaborator_keys WHERE id=?").get(id);
    if (
      !row ||
      row.revoked ||
      row.used ||
      row.expires <= clock() ||
      !row.payload
    )
      return;
    try {
      const payload = store.unseal(row.payload),
        collaborator = await adapter.getCollaborator(
          row.project,
          row.collaborator,
        );
      if (!collaborator || collaborator.email !== payload.to)
        throw Object.assign(new Error("Recipient changed"), {
          deliveryFailure: true,
        });
      if (!mailer) throw new Error("Mail unavailable");
      let delivery = mailer.status ? await mailer.status(payload) : null;
      if (delivery && (delivery.status !== "failed" || !retry)) {
        saveDelivery(row, delivery);
        return;
      }
      if (!enqueue) {
        if (delivery) saveDelivery(row, delivery);
        return;
      }
      const retryVersion = delivery ? delivery.retryVersion + 1 : 0;
      db.prepare(
        "UPDATE collaborator_keys SET delivery_retry=? WHERE id=? AND revoked=0 AND used IS NULL",
      ).run(retryVersion, id);
      delivery = await mailer.send({ ...payload, retryVersion });
      saveDelivery(row, delivery ?? { status: "sent", retryVersion });
    } catch (error) {
      const deliveryStatus =
        mailer?.status && !error.deliveryFailure ? "queued" : "failed";
      store.transaction(() => {
        db.prepare(
          "UPDATE collaborator_keys SET status=?,error=? WHERE id=? AND revoked=0 AND used IS NULL",
        ).run(
          deliveryStatus,
          mailer?.status && !error.deliveryFailure
            ? "Waiting for Odin to confirm delivery. Refresh to check again."
            : "Delivery failed. Check Odin’s mail service and collaborator address before retrying.",
          id,
        );
        emailLog.setDelivery(id, deliveryStatus);
      });
    }
  }
  function saveDelivery(row, delivery) {
    if (!["queued", "sent", "failed"].includes(delivery.status))
      throw new Error("Invalid delivery status");
    store.transaction(() => {
      db.prepare(
        "UPDATE collaborator_keys SET status=?,error=?,delivery_retry=?,payload=CASE WHEN ?='sent' THEN NULL ELSE payload END WHERE id=? AND revoked=0 AND used IS NULL",
      ).run(
        delivery.status,
        delivery.error ?? null,
        delivery.retryVersion ?? row.delivery_retry,
        delivery.status,
        row.id,
      );
      emailLog.setDelivery(row.id, delivery.status);
    });
  }
  app.get(
    "/api/projects/:projectId/collaborators",
    authenticate,
    async (req, res) => {
      const project = projectAccess(req, true),
        collaborators = await adapter.getCollaborators(
          project.id,
          req.auth.identity,
        );
      if (mailer?.status) {
        for (const row of db
          .prepare(
            "SELECT id FROM collaborator_keys WHERE project=? AND status IN ('queued','failed') AND revoked=0 AND used IS NULL AND expires>?",
          )
          .all(project.id, clock()))
          await sendKey(row.id, { enqueue: false });
      }
      res.json({
        collaborators: collaborators.map((c) => {
          const row = db
            .prepare(
              "SELECT * FROM collaborator_keys WHERE project=? AND collaborator=? ORDER BY created DESC,rowid DESC LIMIT 1",
            )
            .get(project.id, c.id);
          const hasActiveAccess = Boolean(
            db
              .prepare(
                "SELECT 1 FROM sessions s JOIN collaborator_keys k ON k.id=s.key_id WHERE k.project=? AND k.collaborator=? AND k.revoked=0 AND s.revoked=0 AND s.last_activity>? LIMIT 1",
              )
              .get(project.id, c.id, clock() - SESSION_LIFETIME),
          );
          return { ...c, key: row ? keyJson(row) : null, hasActiveAccess, reportScope: audience.scope(project.id, c.id) };
        }),
      });
    },
  );
  app.post(
    "/api/projects/:projectId/collaborators/:id/keys",
    authenticate,
    async (req, res) => {
      const project = projectAccess(req, true),
        collaborator = await adapter.getCollaborator(project.id, req.params.id);
      if (!collaborator || !isString(collaborator.email, 320))
        throw fail(404, "NOT_FOUND", "Collaborator not found.");
      const raw = secret(),
        id = randomUUID(),
        expires = clock() + 7 * DAY;
      const keyEmail = collaboratorKeyEmailContent({
        stakeholderName: collaborator.name,
        applicationName: "Bug Reporter",
        reportingKey: raw,
        expiresAt: iso(expires),
        reporterUrl: origin,
        websiteUrls: project.sites.map((site) => site.origin),
      });
      const payload = {
        projectId: project.id,
        collaboratorId: collaborator.id,
        keyId: id,
        key: raw,
        expiresAt: iso(expires),
        reporterOrigin: origin,
        websiteUrls: project.sites.map(site => site.origin),
        applicationName: "Bug Reporter",
        to: collaborator.email,
        subject: keyEmail.subject,
        text: keyEmail.body,
      };
      const created = clock();
      store.transaction(() => {
        db.prepare(
          "INSERT INTO collaborator_keys(id,project,collaborator,hash,expires,status,payload,created) VALUES(?,?,?,?,?,'queued',?,?)",
        ).run(
          id,
          project.id,
          collaborator.id,
          hash(raw),
          expires,
          store.seal(payload),
          created,
        );
        emailLog.recordKey({ id, project, collaborator, payload, created });
      });
      activity(req, res);
      await sendKey(id);
      res.status(201).json({
        key: keyJson(
          db.prepare("SELECT * FROM collaborator_keys WHERE id=?").get(id),
        ),
      });
    },
  );
  function revokeCollaboratorAccess(projectId, collaboratorId) {
    db.prepare(
      "UPDATE sessions SET revoked=1 WHERE key_id IN (SELECT id FROM collaborator_keys WHERE project=? AND collaborator=?)",
    ).run(projectId, collaboratorId);
    db.prepare(
      "UPDATE collaborator_keys SET revoked=1,payload=NULL WHERE project=? AND collaborator=?",
    ).run(projectId, collaboratorId);
  }
  app.post(
    "/api/projects/:projectId/collaborators/:id/revoke-access",
    authenticate,
    async (req, res) => {
      const project = projectAccess(req, true);
      const collaborator = await adapter.getCollaborator(
        project.id,
        req.params.id,
      );
      if (!collaborator)
        throw fail(404, "NOT_FOUND", "Collaborator not found.");
      store.transaction(() =>
        revokeCollaboratorAccess(project.id, collaborator.id),
      );
      activity(req, res);
      res.json({ ok: true });
    },
  );
  // Whether a collaborator sees only the reports they made or subscribe to ("own"), or every report
  // in the project ("all"). Either way they see the public side only. Takes effect on their next request.
  app.put(
    "/api/projects/:projectId/collaborators/:id/report-access",
    authenticate,
    async (req, res) => {
      const project = projectAccess(req, true);
      if (!REPORT_SCOPES.includes(req.body?.reportScope))
        throw fail(400, "INVALID_REPORT_SCOPE", 'Choose "own" or "all".');
      let collaborator;
      try {
        collaborator = await adapter.getCollaborator(project.id, req.params.id);
      } catch {
        throw fail(503, "IDENTITY_UNAVAILABLE", "The collaborator could not be verified.");
      }
      if (!collaborator) throw fail(404, "NOT_FOUND", "Collaborator not found.");
      audience.setScope(project.id, collaborator.id, req.body.reportScope, req.auth.identity.id);
      activity(req, res);
      res.json({ reportScope: audience.scope(project.id, collaborator.id) });
    },
  );
  for (const action of ["retry", "revoke"])
    app.post(
      "/api/projects/:projectId/keys/:id/" + action,
      authenticate,
      async (req, res) => {
        const project = projectAccess(req, true),
          row = db
            .prepare("SELECT * FROM collaborator_keys WHERE id=? AND project=?")
            .get(req.params.id, project.id);
        if (!row) throw fail(404, "NOT_FOUND", "Key not found.");
        if (action === "revoke") {
          store.transaction(() => {
            if (row.used !== null) {
              revokeCollaboratorAccess(row.project, row.collaborator);
            } else {
              db.prepare(
                "UPDATE collaborator_keys SET revoked=1,payload=NULL WHERE id=?",
              ).run(row.id);
              db.prepare("UPDATE sessions SET revoked=1 WHERE key_id=?").run(
                row.id,
              );
            }
          });
        } else {
          if (row.used || row.revoked || row.expires <= clock())
            throw fail(409, "KEY_UNAVAILABLE", "Issue a new key instead.");
          if (row.status !== "failed")
            throw fail(
              409,
              "KEY_UNAVAILABLE",
              "Only failed delivery can be retried.",
            );
          store.transaction(() => {
            db.prepare(
              "UPDATE collaborator_keys SET status='queued',error=NULL WHERE id=?",
            ).run(row.id);
            emailLog.setDelivery(row.id, "queued");
          });
          await sendKey(row.id, { retry: true });
        }
        activity(req, res);
        res.json({
          key: keyJson(
            db
              .prepare("SELECT * FROM collaborator_keys WHERE id=?")
              .get(row.id),
          ),
        });
      },
    );
  function cleanupReport(id) {
    const claimed = store.transaction(() => {
      const row = db.prepare("SELECT * FROM reports WHERE id=?").get(id);
      if (
        !row ||
        row.status !== "Closed" ||
        row.closed === null ||
        row.closed + 90 * DAY > clock()
      )
        return false;
      db.prepare("UPDATE reports SET cleanup_status='deleting' WHERE id=?").run(
        id,
      );
      return true;
    });
    if (!claimed) return false;
    // The committed claim prevents reopening after deletion starts. A crash at either
    // following operation leaves a durable claim that the next sweep can finish.
    const path = imagePath(id);
    try {
      documents.removeFor(id);
      attachments.removeFor(id);
      try {
        removeFile(path);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      db.prepare(
        "DELETE FROM reports WHERE id=? AND cleanup_status='deleting'",
      ).run(id);
      return true;
    } catch {
      db.prepare(
        "UPDATE reports SET cleanup_status=? WHERE id=? AND cleanup_status='deleting'",
      ).run(existsSync(path) ? "failed" : "deleting", id);
      return false;
    }
  }
  function runRetention() {
    const eligible = db
      .prepare("SELECT id FROM reports WHERE status='Closed' AND closed<=?")
      .all(clock() - 90 * DAY);
    return eligible.map((r) => ({ id: r.id, deleted: cleanupReport(r.id) }));
  }
  app.get("/api/projects/:projectId/retention", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    res.json({
      reports: db
        .prepare(
          "SELECT id,json_extract(data,'$.description') AS description,closed,cleanup_status,version FROM reports WHERE project=? AND status='Closed' ORDER BY closed",
        )
        .all(project.id)
        .map((r) => ({
          id: r.id,
          description: r.description,
          closedAt: iso(r.closed),
          deleteAfter: iso(r.closed + 90 * DAY),
          cleanupStatus: r.cleanup_status,
          version: r.version,
        })),
    });
  });
  app.post(
    "/api/projects/:projectId/retention/:id/retry",
    authenticate,
    (req, res) => {
      const row = reportAccess(req, true);
      if (row.status !== "Closed" || row.closed + 90 * DAY > clock())
        throw fail(
          409,
          "NOT_ELIGIBLE",
          "This report is not eligible for cleanup.",
        );
      const deleted = cleanupReport(row.id);
      activity(req, res);
      res.status(deleted ? 200 : 503).json(
        deleted
          ? { deleted: true }
          : {
              error: {
                code: "CLEANUP_FAILED",
                message: "Cleanup failed. You can retry.",
              },
            },
      );
    },
  );
  app.use("/api", (_req, _res, next) =>
    next(fail(404, "NOT_FOUND", "Not found.")),
  );
  if (widgetPath) {
    app.get("/widget.js", (_req, res) => {
      res.set("Cache-Control", "public, max-age=300");
      res.sendFile(widgetPath);
    });
    // The bug editor and the content edit module load on demand from the same directory.
    for (const name of ["editor.js", "content.js"])
      app.get("/" + name, (_req, res) => {
        res.set("Cache-Control", "public, max-age=300");
        res.sendFile(join(dirname(widgetPath), name));
      });
  }
  if (frontendDirectory) {
    app.use(express.static(frontendDirectory));
    app.get("/{*path}", (_req, res) =>
      res.sendFile(join(frontendDirectory, "index.html")),
    );
  }
  app.use((error, _req, res, _next) => {
    const status = error.status || 500;
    res.status(status).json({
      error: {
        code:
          error.code || (status === 413 ? "PAYLOAD_TOO_LARGE" : "SERVER_ERROR"),
        message:
          status === 500
            ? "The request could not be completed. Try again."
            : error.message,
      },
    });
  });
  async function resumeMail() {
    await reportUpdates.run();
    for (const row of db
      .prepare(
        "SELECT id FROM collaborator_keys WHERE status='queued' AND revoked=0 AND used IS NULL AND expires>?",
      )
      .all(clock()))
      await sendKey(row.id);
  }
  return { app, store, runRetention, resumeMail, resumeFaultline: () => faultlineReport.run(), stopFaultline: () => faultlineReport.stop(), resumeMetadata: () => metadataQueue.run(), stopMetadata: () => metadataQueue.stop(), resumeOdin: () => odinSync.run(), stopOdin: () => odinSync.stop(), resumeReplies: () => replyPoller.run(), stopReplies: () => replyPoller.stop(), resumeDocuments: () => documents.run(), stopDocuments: () => documents.stop(), resumeEvents: async () => { await mcpOAuth?.sweep(); await mcpEvents.run(); }, stopEvents: () => mcpEvents.stop(), close: () => store.close() };
}
