// Listing columns derived from what a report already records: reporter additions, reopenings,
// the team's updates to the reporter, and internal comments. The only state kept here is when
// each internal member last opened a report, which decides whether its activity is new to them.
//
// A message is a reporter addition, a team update with text, or (for internal viewers) an
// internal comment. Receipts, status emails without text, and notices to the assignee are not.
// Last activity is the latest of the report's creation, its reopenings, its messages, and its
// status emails. Priority and assignee changes have no time recorded, so they do not count.
//
// New activity is reporter-side: a new report, a reporter addition, or a reopening, by someone
// other than the viewer, since the viewer last saw the report. Team updates, internal comments,
// triage edits, and automated FaultLine or Odin changes never mark a report new. A person sees a
// report by opening it in the inbox, or when an assistant acknowledges activity it showed them.
// Activity is compared by when it was stored, not when it was sent: an emailed reply keeps its
// sent time for display but may be stored after the person last looked. Stored times strictly
// increase within each report (see `nextStored`), so a stored time names one exact point in that
// report's activity: anything written after a read is stored later than everything the read saw.
const DAY = 86400000;
const TEAM_UPDATE = "json_extract(u.data,'$.updateType') IN ('manual','status')";
const UPDATE_TEXT = "trim(coalesce(json_extract(u.data,'$.comment'),''))<>''";
// Comments keep their time only as an ISO string inside their JSON.
const COMMENT_TIME = "CAST(round((julianday(json_extract(c.data,'$.createdAt'))-2440587.5)*86400000) AS INTEGER)";
const latest = (table, alias, extra = "", time = `${alias}.created`) =>
  `coalesce((SELECT max(${time}) FROM ${table} ${alias} WHERE ${alias}.report_id=reports.id${extra}),0)`;
// Additions and reopenings stored before `recorded` existed were stored at their `created` time.
const ADDITION_STORED = "coalesce(json_extract(a.data,'$.recorded'),a.created)";
const REOPENING_STORED = "coalesce(json_extract(r.data,'$.recorded'),r.created)";
const notViewer = (alias) => ` AND NOT (json_extract(${alias}.data,'$.author.kind') IS ? AND json_extract(${alias}.data,'$.author.id') IS ?)`;
const STATUS_ORDER = ["New", "Reopened", "Triaged", "In progress", "Resolved", "Closed"];
const PRIORITY_ORDER = ["Low", "Normal", "High", "Urgent"];
const rank = (column, values) => `CASE ${column} ${values.map((value, index) => `WHEN '${value}' THEN ${index}`).join(" ")} ELSE ${values.length} END`;
// Sort expressions over a listing row; see `columns`.
export const REPORT_SORTS = {
  created: "created",
  activity: "last_activity",
  messages: "message_count",
  reopens: "reopen_count",
  status: rank("status", STATUS_ORDER),
  priority: rank("priority", PRIORITY_ORDER),
};
// Over a listing row: when the viewer's newest new-activity candidate was stored, and the kind of
// that activity if they have not seen it, or NULL.
export const NEWEST = "max(attention_report,attention_addition,attention_reopening)";
export const ATTENTION = `CASE WHEN ${NEWEST}<=attention_seen THEN NULL WHEN ${NEWEST}=attention_reopening THEN 'reopening' WHEN ${NEWEST}=attention_addition THEN 'addition' ELSE 'report' END`;

export function plainExcerpt(markdown, length = 160) {
  return String(markdown || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/[`*_~#>|]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, length);
}

export function createReportActivity({ store, clock }) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS report_views (report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, viewer_kind TEXT NOT NULL, viewer_id TEXT NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY(report_id,viewer_kind,viewer_id));
    CREATE TABLE IF NOT EXISTS report_view_baseline (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS comments_report ON comments(report_id);
    CREATE INDEX IF NOT EXISTS report_updates_report ON report_updates(report_id,created);`);
  // Activity from the week before this feature arrived counts as new, so the first look is useful
  // without flagging every older report.
  db.prepare("INSERT OR IGNORE INTO report_view_baseline(id,since) VALUES(1,?)").run(clock() - 7 * DAY);
  const baseline = db.prepare("SELECT since FROM report_view_baseline WHERE id=1").get().since;

  // Columns for a report listing. `internal` decides whether internal comments count; `viewer`,
  // when given, supplies the times ATTENTION compares for that person.
  function columns({ internal, viewer }) {
    const lastActivity = `max(reports.created,${latest("report_additions", "a")},${latest("report_reopenings", "r")},${latest("report_updates", "u", ` AND ${TEAM_UPDATE}`)}` +
      (internal ? `,coalesce((SELECT max(${COMMENT_TIME}) FROM comments c WHERE c.report_id=reports.id),0)` : "") + ")";
    const messages = `(SELECT count(*) FROM report_additions a WHERE a.report_id=reports.id)+(SELECT count(*) FROM report_updates u WHERE u.report_id=reports.id AND ${TEAM_UPDATE} AND ${UPDATE_TEXT})` +
      (internal ? "+(SELECT count(*) FROM comments c WHERE c.report_id=reports.id)" : "");
    const reopens = "(SELECT count(*) FROM report_reopenings r WHERE r.report_id=reports.id)";
    const fields = [`${lastActivity} AS last_activity`, `${messages} AS message_count`, `${reopens} AS reopen_count`];
    if (!viewer) return { sql: [...fields, "0 AS attention_report,0 AS attention_addition,0 AS attention_reopening,0 AS attention_seen"].join(","), params: [] };
    // Reporter-side activity by someone other than the viewer, and when the viewer last looked.
    const who = [viewer.kind, viewer.id];
    fields.push("CASE WHEN reports.reporter_kind=? AND reports.reporter_id=? THEN 0 ELSE reports.created END AS attention_report",
      `${latest("report_additions", "a", notViewer("a"), ADDITION_STORED)} AS attention_addition`,
      `${latest("report_reopenings", "r", notViewer("r"), REOPENING_STORED)} AS attention_reopening`,
      "max(?,coalesce((SELECT v.seen FROM report_views v WHERE v.report_id=reports.id AND v.viewer_kind=? AND v.viewer_id=?),0)) AS attention_seen");
    return { sql: fields.join(","), params: [...who, ...who, ...who, baseline, ...who] };
  }
  // The latest message on each listed report, for its preview. Messages at the same time are
  // ordered by when they were stored.
  function latestMessage(reportId, internal) {
    const row = db.prepare(`SELECT kind,at,data FROM (
        SELECT 'addition' AS kind,a.created AS at,a.rowid AS seq,a.data FROM report_additions a WHERE a.report_id=?
        UNION ALL SELECT 'update',u.created,u.rowid,u.data FROM report_updates u WHERE u.report_id=? AND ${TEAM_UPDATE} AND ${UPDATE_TEXT}
        ${internal ? `UNION ALL SELECT 'comment',${COMMENT_TIME},c.rowid,c.data FROM comments c WHERE c.report_id=?` : ""}
      ) ORDER BY at DESC,seq DESC LIMIT 1`).get(...(internal ? [reportId, reportId, reportId] : [reportId, reportId]));
    if (!row) return null;
    const data = JSON.parse(row.data);
    const author = row.kind === "addition" ? data.author?.name : data.authorName;
    const text = row.kind === "addition" ? data.text : row.kind === "update" ? data.comment : data.body;
    return { kind: row.kind, authorName: author || null, excerpt: plainExcerpt(text) || (row.kind === "addition" ? "Added files" : ""), createdAt: new Date(row.at).toISOString() };
  }
  // Seen markers only move forward.
  function see(reportId, viewer, through) {
    db.prepare("INSERT INTO report_views(report_id,viewer_kind,viewer_id,seen) VALUES(?,?,?,?) ON CONFLICT(report_id,viewer_kind,viewer_id) DO UPDATE SET seen=max(seen,excluded.seen)")
      .run(reportId, viewer.kind, viewer.id, through);
  }
  // The stored time for activity being added to a report, in the same transaction as the insert:
  // now, or just after the report's latest stored activity if that is not earlier.
  function nextStored(reportId) {
    const latestStored = db.prepare(`SELECT max(reports.created,${latest("report_additions", "a", "", ADDITION_STORED)},${latest("report_reopenings", "r", "", REOPENING_STORED)}) AS at FROM reports WHERE id=?`).get(reportId).at;
    return Math.max(clock(), latestStored + 1);
  }
  function current(reportId, viewer) {
    const cols = columns({ internal: true, viewer });
    return db.prepare(`SELECT ${ATTENTION} AS kind,${NEWEST} AS at FROM (SELECT ${cols.sql} FROM reports WHERE id=?)`).get(...cols.params, reportId);
  }
  // Opening a report in the inbox shows everything stored on it so far.
  const markSeen = (reportId, viewer) => see(reportId, viewer, current(reportId, viewer)?.at ?? 0);
  // One report's new activity for the viewer: its kind and the stored time to acknowledge it
  // through, or null.
  function newActivity(reportId, viewer) {
    const row = current(reportId, viewer);
    return row?.kind ? { kind: row.kind, through: new Date(row.at).toISOString() } : null;
  }
  // Marks a report's new activity seen up to `through`, the stored time of activity an assistant
  // delivered to the viewer. It must be the time of actual new-activity candidate on this report,
  // so nothing can be cleared past what exists; anything stored after it stays new.
  function acknowledge(reportId, viewer, through) {
    const who = [viewer.kind, viewer.id];
    const matches = db.prepare(`SELECT
        (SELECT count(*) FROM reports WHERE id=? AND created=? AND NOT (reporter_kind=? AND reporter_id=?))
        +(SELECT count(*) FROM report_additions a WHERE a.report_id=? AND ${ADDITION_STORED}=?${notViewer("a")})
        +(SELECT count(*) FROM report_reopenings r WHERE r.report_id=? AND ${REOPENING_STORED}=?${notViewer("r")}) AS n`)
      .get(reportId, through, ...who, reportId, through, ...who, reportId, through, ...who).n;
    if (!matches) return false;
    see(reportId, viewer, through);
    return true;
  }
  return { columns, latestMessage, nextStored, markSeen, newActivity, acknowledge };
}
