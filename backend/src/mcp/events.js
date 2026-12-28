import { createHash, randomBytes } from "node:crypto";
import { validate } from "./schema.js";
import { callbackProblem, decodeSecret, postCallback, signedHeaders } from "./callback.js";

// MCP Events: signed webhook notices about real report activity. Database triggers record
// each event in the same transaction as the report change, so every path that creates or
// changes a report (widget, inbox, assistant, FaultLine, Odin synchronization) is covered
// exactly once. Payloads carry identifiers and workflow fields only: no descriptions,
// reporter details, logs, or files. Delivery reads reports; it never changes them or sends mail.
const STATUSES = ["New", "Reopened", "Triaged", "In progress", "Resolved", "Closed"];
const DAY = 86400000;
const DEFAULT_TTL = DAY, MIN_TTL = 5 * 60000, MAX_TTL = 7 * DAY, MAX_ATTEMPTS = 12;
const filter = (extra = {}) => ({
  type: "object",
  additionalProperties: false,
  required: ["projectId"],
  properties: {
    projectId: { type: "string", minLength: 1, maxLength: 64, description: "Reporting project to watch. You must be an internal member." },
    siteId: { type: "string", minLength: 1, maxLength: 64, description: "Optional website within the project. Omit to watch every website and inbox-created reports." },
    ...extra,
  },
});
const common = {
  projectId: { type: "string" },
  siteId: { type: ["string", "null"], description: "Website the report came from; null for reports created in the inbox." },
  reportId: { type: "string" },
  reportUrl: { type: "string", description: "Inbox link. Opening it requires Bug Reporter sign-in." },
};
const payload = (properties, required) => ({
  type: "object",
  additionalProperties: false,
  required: ["projectId", "siteId", "reportId", "reportUrl", ...required],
  properties: { ...common, ...properties },
});
export const EVENTS = [
  {
    name: "report.created",
    description: "A bug report was submitted to the project, from a website or created in the inbox.",
    inputSchema: filter(),
    payloadSchema: payload({
      source: { type: "string", enum: ["website", "inbox"] },
      status: { type: "string", enum: STATUSES },
      priority: { type: "string", enum: ["Low", "Normal", "High", "Urgent"] },
    }, ["source", "status", "priority"]),
  },
  {
    name: "report.status_changed",
    description: "A report's status changed, whether in the inbox, through an assistant, by FaultLine, or from Odin.",
    inputSchema: filter({
      statuses: { type: "array", minItems: 1, maxItems: 6, items: { type: "string", enum: STATUSES }, description: "Optional. Deliver only changes to these statuses." },
    }),
    payloadSchema: payload({
      previousStatus: { type: "string", enum: STATUSES },
      status: { type: "string", enum: STATUSES },
      reportVersion: { type: "integer" },
      changedByThisConnection: { type: "boolean", description: "True when this assistant connection made the change, so it can avoid reacting to its own edits." },
    }, ["previousStatus", "status", "reportVersion", "changedByThisConnection"]),
  },
  {
    name: "report.contributor_replied",
    description: "A collaborator who reported a bug or subscribes to it added information or files to the report, or reopened it with an explanation after it was resolved or closed. Read the report for the content.",
    inputSchema: filter(),
    payloadSchema: payload({
      replyId: { type: "string" },
      replyType: { type: "string", enum: ["information_added", "reopened"] },
    }, ["replyId", "replyType"]),
  },
].map((event) => ({ ...event, delivery: ["webhook"] }));
const byName = new Map(EVENTS.map((event) => [event.name, event]));
const canonical = (value) =>
  Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",")}}`
      : JSON.stringify(value);
const rpcError = (code, message) => Object.assign(new Error(message), { rpc: code });

export function createMcpEvents({ store, clock, origin, accessFor, liveGrant, callbackHosts = [], allowLoopbackCallbacks = false, post = postCallback }) {
  const { db } = store;
  const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  const link = (id, project) => `'${origin.replace(/'/g, "''")}/?projectId=' || ${project} || '&reportId=' || ${id}`;
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, project TEXT NOT NULL, site TEXT, report_id TEXT NOT NULL, occurred TEXT NOT NULL, data TEXT NOT NULL, fanned INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS mcp_events_fan ON mcp_events(fanned);
    CREATE TABLE IF NOT EXISTS mcp_subscriptions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, grant_id TEXT NOT NULL, name TEXT NOT NULL, arguments TEXT NOT NULL, project TEXT NOT NULL, site TEXT, url TEXT NOT NULL, secret TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, after_event INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_deliveries (subscription_id TEXT NOT NULL REFERENCES mcp_subscriptions(id) ON DELETE CASCADE, event_id TEXT NOT NULL REFERENCES mcp_events(id) ON DELETE CASCADE, attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(subscription_id,event_id));
    CREATE TABLE IF NOT EXISTS mcp_writes (grant_id TEXT NOT NULL, report_id TEXT NOT NULL, version INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(report_id,version));
    DROP TRIGGER IF EXISTS mcp_report_created; DROP TRIGGER IF EXISTS mcp_report_status; DROP TRIGGER IF EXISTS mcp_report_reply; DROP TRIGGER IF EXISTS mcp_report_addition;
    CREATE TRIGGER mcp_report_created AFTER INSERT ON reports BEGIN
      INSERT OR IGNORE INTO mcp_events(id,key,name,project,site,report_id,occurred,data) VALUES(
        'evt_' || lower(hex(randomblob(16))), 'report.created:' || NEW.id, 'report.created', NEW.project, json_extract(NEW.data,'$.siteId'), NEW.id,
        strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created / 1000.0, 'unixepoch'),
        json_object('projectId', NEW.project, 'siteId', json_extract(NEW.data,'$.siteId'), 'reportId', NEW.id, 'reportUrl', ${link("NEW.id", "NEW.project")},
          'source', CASE WHEN json_extract(NEW.data,'$.source') = 'dashboard' THEN 'inbox' ELSE 'website' END, 'status', NEW.status, 'priority', NEW.priority));
    END;
    CREATE TRIGGER mcp_report_status AFTER UPDATE OF status ON reports WHEN OLD.status IS NOT NEW.status BEGIN
      INSERT OR IGNORE INTO mcp_events(id,key,name,project,site,report_id,occurred,data) VALUES(
        'evt_' || lower(hex(randomblob(16))), 'report.status_changed:' || NEW.id || ':' || NEW.version, 'report.status_changed', NEW.project, json_extract(NEW.data,'$.siteId'), NEW.id, ${now},
        json_object('projectId', NEW.project, 'siteId', json_extract(NEW.data,'$.siteId'), 'reportId', NEW.id, 'reportUrl', ${link("NEW.id", "NEW.project")},
          'previousStatus', OLD.status, 'status', NEW.status, 'reportVersion', NEW.version));
    END;
    CREATE TRIGGER mcp_report_reply AFTER INSERT ON report_reopenings
      WHEN json_extract(NEW.data,'$.author.kind') = 'collaborator' BEGIN
      INSERT OR IGNORE INTO mcp_events(id,key,name,project,site,report_id,occurred,data)
        SELECT 'evt_' || lower(hex(randomblob(16))), 'report.contributor_replied:' || NEW.id, 'report.contributor_replied', r.project, json_extract(r.data,'$.siteId'), r.id,
          strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created / 1000.0, 'unixepoch'),
          json_object('projectId', r.project, 'siteId', json_extract(r.data,'$.siteId'), 'reportId', r.id, 'reportUrl', ${link("r.id", "r.project")}, 'replyId', NEW.id, 'replyType', 'reopened')
        FROM reports r WHERE r.id = NEW.report_id;
    END;
    CREATE TRIGGER mcp_report_addition AFTER INSERT ON report_additions
      WHEN json_extract(NEW.data,'$.author.kind') = 'collaborator' BEGIN
      INSERT OR IGNORE INTO mcp_events(id,key,name,project,site,report_id,occurred,data)
        SELECT 'evt_' || lower(hex(randomblob(16))), 'report.contributor_replied:' || NEW.id, 'report.contributor_replied', r.project, json_extract(r.data,'$.siteId'), r.id,
          strftime('%Y-%m-%dT%H:%M:%fZ', NEW.created / 1000.0, 'unixepoch'),
          json_object('projectId', r.project, 'siteId', json_extract(r.data,'$.siteId'), 'reportId', r.id, 'reportUrl', ${link("r.id", "r.project")}, 'replyId', NEW.id, 'replyType', 'information_added')
        FROM reports r WHERE r.id = NEW.report_id;
    END;`);

  function parse(params, owner) {
    const definition = byName.get(params?.name);
    if (!definition) throw rpcError(-32602, "Unknown event name.");
    const args = params.arguments ?? {};
    const problem = validate(definition.inputSchema, args, "arguments");
    if (problem) throw rpcError(-32602, problem);
    const delivery = params.delivery;
    if (!delivery || delivery.mode !== "webhook" || typeof delivery.url !== "string") throw rpcError(-32602, "Webhook delivery is required.");
    const urlProblem = callbackProblem(delivery.url, { hosts: callbackHosts, allowLoopback: allowLoopbackCallbacks });
    if (urlProblem) {
      // The host alone shows operators which callback to approve; paths can carry identifiers.
      let host = "invalid";
      try { host = new URL(delivery.url).host; } catch { /* Logged as invalid. */ }
      console.warn(`Event subscription refused for callback host ${host}: ${urlProblem}`);
      throw rpcError(-32602, urlProblem);
    }
    const id = "sub_" + createHash("sha256").update([owner, delivery.url, definition.name, canonical(args)].join("\n")).digest("hex").slice(0, 40);
    return { definition, args, delivery, id };
  }
  async function projectAccess(connection, projectId, siteId) {
    const row = db.prepare("SELECT * FROM sessions WHERE hash=?").get(connection.sessionHash);
    const access = await accessFor(store.unseal(row.identity), { row });
    const project = access.projects.find((item) => item.id === projectId && item.role === "internal");
    if (!project || (siteId && !project.sites.some((site) => site.id === siteId))) throw rpcError(-32001, "You do not have access to this project or website.");
    return project;
  }
  // The receiver proves it controls the callback by echoing a single-use challenge.
  async function verifyCallback(id, url, key) {
    const challenge = randomBytes(24).toString("base64url"), body = JSON.stringify({ type: "verification", challenge });
    let result;
    try {
      result = await post(url, { body, headers: signedHeaders(key, { id: "msg_" + randomBytes(16).toString("hex"), subscriptionId: id, body, now: clock() }), allowLoopback: allowLoopbackCallbacks });
    } catch {
      throw rpcError(-32002, "The callback could not be reached for verification.");
    }
    let echoed;
    try {
      echoed = JSON.parse(result.text).challenge;
    } catch {
      /* Reported below. */
    }
    if (result.status < 200 || result.status >= 300 || echoed !== challenge) throw rpcError(-32002, "The callback did not confirm the verification challenge.");
  }

  async function subscribe(params, connection) {
    const { definition, args, delivery, id } = parse(params, connection.owner);
    const key = decodeSecret(delivery.secret);
    if (!key) throw rpcError(-32602, "The signing secret must be whsec_ followed by 24 to 64 base64-encoded bytes.");
    if (params.ttlMs !== undefined && params.ttlMs !== null && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs <= 0)) throw rpcError(-32602, "ttlMs must be a positive integer.");
    await projectAccess(connection, args.projectId, args.siteId);
    const existing = db.prepare("SELECT * FROM mcp_subscriptions WHERE id=?").get(id);
    // Refreshing with the same callback and secret skips a second verification.
    if (!existing || existing.url !== delivery.url || store.unseal(existing.secret) !== key.toString("base64"))
      await verifyCallback(id, delivery.url, key);
    const expires = clock() + Math.max(MIN_TTL, Math.min(MAX_TTL, params.ttlMs ?? DEFAULT_TTL));
    store.transaction(() => {
      if (existing)
        db.prepare("UPDATE mcp_subscriptions SET grant_id=?,secret=?,expires=? WHERE id=?").run(connection.grantId, store.seal(key.toString("base64")), expires, id);
      else
        db.prepare("INSERT INTO mcp_subscriptions(id,owner,grant_id,name,arguments,project,site,url,secret,created,expires,after_event) VALUES(?,?,?,?,?,?,?,?,?,?,?,coalesce((SELECT seq FROM sqlite_sequence WHERE name='mcp_events'),0))").run(
          id, connection.owner, connection.grantId, definition.name, canonical(args), args.projectId, args.siteId ?? null, delivery.url, store.seal(key.toString("base64")), clock(), expires);
    });
    return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: params.cursor !== undefined && params.cursor !== null };
  }
  function unsubscribe(params, connection) {
    const { id } = parse(params, connection.owner);
    db.prepare("DELETE FROM mcp_subscriptions WHERE id=? AND owner=?").run(id, connection.owner);
    return {};
  }

  // Matches new events to subscriptions that existed when the event happened. The sequence
  // never reuses numbers, so purging old events cannot hide new ones.
  function fanOut() {
    const events = db.prepare("SELECT * FROM mcp_events WHERE fanned=0 ORDER BY seq LIMIT 500").all();
    for (const event of events)
      store.transaction(() => {
        for (const subscription of db.prepare("SELECT id,arguments FROM mcp_subscriptions WHERE name=? AND project=? AND (site IS NULL OR site IS ?) AND after_event<? AND expires>?").all(event.name, event.project, event.site, event.seq, clock())) {
          const statuses = JSON.parse(subscription.arguments).statuses;
          if (statuses && !statuses.includes(JSON.parse(event.data).status)) continue;
          db.prepare("INSERT OR IGNORE INTO mcp_deliveries(subscription_id,event_id) VALUES(?,?)").run(subscription.id, event.id);
        }
        db.prepare("UPDATE mcp_events SET fanned=1 WHERE id=?").run(event.id);
      });
  }

  let running, stopped = false;
  async function deliver() {
    const due = db.prepare("SELECT d.*,e.name,e.occurred,e.data,e.report_id FROM mcp_deliveries d JOIN mcp_events e ON e.id=d.event_id WHERE d.next_attempt<=? ORDER BY e.seq LIMIT 100").all(clock());
    const checked = new Map();
    for (const item of due) {
      if (stopped) break;
      const subscription = db.prepare("SELECT * FROM mcp_subscriptions WHERE id=?").get(item.subscription_id);
      if (!subscription) continue;
      if (subscription.expires <= clock()) {
        db.prepare("DELETE FROM mcp_subscriptions WHERE id=?").run(subscription.id);
        continue;
      }
      // Access is rechecked before delivery. Revoked access ends the subscription; an Odin
      // outage postpones delivery.
      if (!checked.has(subscription.id)) {
        let state = "ok";
        const grant = liveGrant(subscription.grant_id);
        if (!grant) state = "revoked";
        else
          try {
            await projectAccess({ sessionHash: grant.session_hash }, subscription.project, subscription.site);
          } catch (error) {
            state = error.rpc === -32001 || error.status === 401 || error.status === 403 ? "revoked" : "unavailable";
          }
        checked.set(subscription.id, state);
      }
      const state = checked.get(subscription.id);
      if (state === "revoked") {
        db.prepare("DELETE FROM mcp_subscriptions WHERE id=?").run(subscription.id);
        continue;
      }
      if (state === "unavailable") {
        db.prepare("UPDATE mcp_deliveries SET next_attempt=? WHERE subscription_id=? AND event_id=?").run(clock() + 60000, item.subscription_id, item.event_id);
        continue;
      }
      const data = JSON.parse(item.data);
      if (item.name === "report.status_changed")
        data.changedByThisConnection = Boolean(db.prepare("SELECT 1 FROM mcp_writes WHERE report_id=? AND version=? AND grant_id=?").get(item.report_id, data.reportVersion, subscription.grant_id));
      const body = JSON.stringify({ eventId: item.event_id, name: item.name, timestamp: item.occurred, data, cursor: null });
      const key = Buffer.from(store.unseal(subscription.secret), "base64");
      let status = 0, transient = true;
      try {
        // The event ID stays the same across retries; each attempt is signed afresh.
        status = (await post(subscription.url, { body, headers: signedHeaders(key, { id: item.event_id, subscriptionId: subscription.id, body, now: clock() }), allowLoopback: allowLoopbackCallbacks })).status;
      } catch (error) {
        // A destination that resolves to a private address is never retried.
        transient = error.code !== "EPRIVATE";
      }
      // Network failures, timeouts, 408, 429, and 5xx retry. Redirects are not followed, and
      // other 4xx responses, including 413, drop the event. 410 ends the subscription.
      const retry = status === 0 ? transient : status === 408 || status === 429 || status >= 500;
      if (status >= 200 && status < 300) db.prepare("DELETE FROM mcp_deliveries WHERE subscription_id=? AND event_id=?").run(item.subscription_id, item.event_id);
      else if (status === 410) db.prepare("DELETE FROM mcp_subscriptions WHERE id=?").run(subscription.id);
      else if (!retry || item.attempts + 1 >= MAX_ATTEMPTS) db.prepare("DELETE FROM mcp_deliveries WHERE subscription_id=? AND event_id=?").run(item.subscription_id, item.event_id);
      else
        db.prepare("UPDATE mcp_deliveries SET attempts=attempts+1,next_attempt=? WHERE subscription_id=? AND event_id=?").run(
          clock() + Math.min(3600000, 30000 * 2 ** item.attempts), item.subscription_id, item.event_id);
    }
  }
  function purge() {
    db.prepare("DELETE FROM mcp_subscriptions WHERE expires<=?").run(clock());
    db.prepare("DELETE FROM mcp_events WHERE fanned=1 AND occurred<? AND id NOT IN (SELECT event_id FROM mcp_deliveries)").run(new Date(clock() - 7 * DAY).toISOString());
    db.prepare("DELETE FROM mcp_writes WHERE created<?").run(clock() - 7 * DAY);
  }
  async function work() {
    fanOut();
    await deliver();
    purge();
  }
  return {
    list: () => ({ events: EVENTS }),
    subscribe,
    unsubscribe,
    // Remembers which report versions a connection produced, for changedByThisConnection.
    recordWrite(grantId, reportId, version) {
      if (typeof reportId === "string" && Number.isInteger(version))
        db.prepare("INSERT OR IGNORE INTO mcp_writes(grant_id,report_id,version,created) VALUES(?,?,?,?)").run(grantId, reportId, version, clock());
    },
    revokeGrant(grantId) {
      db.prepare("DELETE FROM mcp_subscriptions WHERE grant_id=?").run(grantId);
    },
    run() {
      if (stopped) return Promise.resolve();
      return (running ||= work().finally(() => { running = undefined; }));
    },
    async stop() {
      stopped = true;
      await running;
    },
  };
}
