// Who besides internal members sees a report, and who hears about it.
//
// A collaborator sees the reports they made and the ones they subscribe to. An internal member can
// let a collaborator see every report in the project instead. Seeing a report shows its public
// side only: description, evidence, files, and public comments, never internal comments.
//
// Subscribers are collaborators an internal member adds to a report. Each team update to the
// reporter also goes to them as its own email, and they can add information, reopen the report,
// and reply by email the way its reporter can.
export const REPORT_SCOPES = ["own", "all"];
export const SUBSCRIBER_LIMIT = 25;

export function createReportAudience({ store, clock }) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS collaborator_settings (project TEXT NOT NULL, collaborator TEXT NOT NULL, report_scope TEXT NOT NULL, updated INTEGER NOT NULL, updated_by TEXT, PRIMARY KEY(project,collaborator));
    CREATE TABLE IF NOT EXISTS report_subscribers (report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE, kind TEXT NOT NULL, subscriber_id TEXT NOT NULL, name TEXT, added_by TEXT, created INTEGER NOT NULL, PRIMARY KEY(report_id,kind,subscriber_id));
    CREATE INDEX IF NOT EXISTS report_subscribers_person ON report_subscribers(kind,subscriber_id);`);

  const scope = (projectId, collaboratorId) =>
    db.prepare("SELECT report_scope FROM collaborator_settings WHERE project=? AND collaborator=?").get(projectId, collaboratorId)?.report_scope ?? "own";
  function setScope(projectId, collaboratorId, value, updatedBy) {
    db.prepare("INSERT INTO collaborator_settings(project,collaborator,report_scope,updated,updated_by) VALUES(?,?,?,?,?) ON CONFLICT(project,collaborator) DO UPDATE SET report_scope=excluded.report_scope,updated=excluded.updated,updated_by=excluded.updated_by")
      .run(projectId, collaboratorId, value, clock(), updatedBy);
  }
  // A collaborator who may see every report in the project, not only their own.
  const seesAll = (projectId, identity) => identity?.kind === "collaborator" && scope(projectId, identity.id) === "all";

  const subscribers = (reportId) =>
    db.prepare("SELECT kind,subscriber_id AS id,name FROM report_subscribers WHERE report_id=? ORDER BY created,rowid").all(reportId).map((row) => ({ ...row }));
  const subscriber = (reportId, identity) =>
    identity ? db.prepare("SELECT kind,subscriber_id AS id,name FROM report_subscribers WHERE report_id=? AND kind=? AND subscriber_id=?").get(reportId, identity.kind, identity.id) ?? null : null;
  // Returns false when the person already subscribes.
  function subscribe(reportId, person, addedBy) {
    return db.prepare("INSERT OR IGNORE INTO report_subscribers(report_id,kind,subscriber_id,name,added_by,created) VALUES(?,?,?,?,?,?)")
      .run(reportId, person.kind, person.id, person.name ?? null, addedBy, clock()).changes > 0;
  }
  const unsubscribe = (reportId, kind, id) =>
    db.prepare("DELETE FROM report_subscribers WHERE report_id=? AND kind=? AND subscriber_id=?").run(reportId, kind, id).changes > 0;

  const isReporter = (row, identity) =>
    !!identity && row.reporter_id === identity.id && row.reporter_kind === identity.kind;
  // The reporter and subscribers take part in a report: they hear the team's updates and can respond.
  const isParticipant = (row, identity) => isReporter(row, identity) || !!subscriber(row.id, identity);
  const canSee = (row, project, identity) =>
    project.role === "internal" || isParticipant(row, identity) || seesAll(project.id, identity);
  // The listing condition for a project member who is not internal, or null when they see everything.
  function listClause(project, identity) {
    if (project.role === "internal" || seesAll(project.id, identity)) return null;
    return {
      sql: "((reporter_id=? AND reporter_kind=?) OR id IN (SELECT report_id FROM report_subscribers WHERE kind=? AND subscriber_id=?))",
      params: [identity.id, identity.kind, identity.kind, identity.id],
    };
  }

  return { scope, setScope, seesAll, subscribers, subscriber, subscribe, unsubscribe, isReporter, isParticipant, canSee, listClause };
}
