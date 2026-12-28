import { DatabaseSync } from "node:sqlite";
import { siteOrigins } from "./sites.js";

const IDENTIFIER = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const LOOPBACK = ["127.0.0.1", "localhost", "[::1]"];

const invalid = (message) =>
  Object.assign(new Error(message), { status: 400, code: "INVALID_SITE" });
const conflict = (message) =>
  Object.assign(new Error(message), { status: 409, code: "SITE_CONFLICT" });

export const validIdentifier = (value) =>
  typeof value === "string" && IDENTIFIER.test(value);

// An origin is scheme, host, and port only. Plain HTTP is accepted for loopback hosts so
// local fixtures keep working; every other site must use HTTPS.
export function normalizeOrigin(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw invalid("Enter a website address such as https://www.example.com.");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw invalid("Enter only the website address, without a path or query.");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.includes(url.hostname)))
    throw invalid("Websites must use HTTPS.");
  return url.origin;
}

// Turns an Odin project name into a public reporting project identifier.
export function slugify(name) {
  return (
    String(name)
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "") || "project"
  );
}

// Reporting projects and their websites. The database is the source of truth; the
// optional seed (the former projects.json) is imported once into an empty registry. A
// function seed is called only then, so a later missing or invalid file cannot block startup.
export function createProjectRegistry({ db = new DatabaseSync(":memory:"), seed } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, odin_tenant_id TEXT NOT NULL, odin_project_id TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(odin_tenant_id,odin_project_id));
    CREATE TABLE IF NOT EXISTS sites (project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, id TEXT NOT NULL, origin TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL, PRIMARY KEY(project,id));`);
  // Reporting can be turned off for a website without removing it or its install code.
  if (!db.prepare("PRAGMA table_info(sites)").all().some((column) => column.name === "reporting_enabled"))
    db.exec("ALTER TABLE sites ADD COLUMN reporting_enabled INTEGER NOT NULL DEFAULT 1");
  // Page text editing (content edit mode) is off until someone turns it on for a website.
  if (!db.prepare("PRAGMA table_info(sites)").all().some((column) => column.name === "content_editing"))
    db.exec("ALTER TABLE sites ADD COLUMN content_editing INTEGER NOT NULL DEFAULT 0");
  const transaction = (fn) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const siteRows = (projectId) =>
    db
      .prepare("SELECT id,origin,aliases,reporting_enabled,content_editing FROM sites WHERE project=? ORDER BY position,id")
      .all(projectId)
      .map((row) => {
        const aliases = JSON.parse(row.aliases);
        return {
          id: row.id,
          origin: row.origin,
          ...(aliases.length ? { aliases } : {}),
          reportingEnabled: row.reporting_enabled === 1,
          contentEditing: row.content_editing === 1,
        };
      });
  const projectJson = (row) =>
    row && {
      id: row.id,
      name: row.name,
      odinTenantId: row.odin_tenant_id,
      odinProjectId: row.odin_project_id,
      sites: siteRows(row.id),
    };
  const list = () =>
    db.prepare("SELECT * FROM projects ORDER BY name,id").all().map(projectJson);
  const get = (id) =>
    projectJson(db.prepare("SELECT * FROM projects WHERE id=?").get(id));

  function cleanSite(projectId, site) {
    if (!validIdentifier(site?.id))
      throw invalid("Site identifiers use lowercase letters, numbers, and hyphens.");
    const origin = normalizeOrigin(site.origin);
    if (site.aliases !== undefined && !Array.isArray(site.aliases))
      throw invalid("Enter each additional address on its own line.");
    const aliases = [...new Set((site.aliases || []).map(normalizeOrigin))].filter(
      (value) => value !== origin,
    );
    if (aliases.length > 10) throw invalid("A website can have at most 10 additional addresses.");
    // One address belongs to one site, so a widget request always resolves to one project.
    for (const project of list())
      for (const other of project.sites) {
        if (project.id === projectId && other.id === site.id) continue;
        const taken = [origin, ...aliases].find((value) => siteOrigins(other).includes(value));
        if (taken)
          throw conflict(
            project.id === projectId
              ? `${taken} is already used by the ${other.id} website.`
              : `${taken} is already used by another reporting project.`,
          );
      }
    return { id: site.id, origin, aliases };
  }
  function writeSite(projectId, site) {
    const position =
      db.prepare("SELECT position FROM sites WHERE project=? AND id=?").get(projectId, site.id)
        ?.position ??
      (db.prepare("SELECT MAX(position) AS value FROM sites WHERE project=?").get(projectId)
        .value ?? -1) + 1;
    db.prepare(
      "INSERT INTO sites(project,id,origin,aliases,position) VALUES(?,?,?,?,?) ON CONFLICT(project,id) DO UPDATE SET origin=excluded.origin,aliases=excluded.aliases",
    ).run(projectId, site.id, site.origin, JSON.stringify(site.aliases), position);
  }
  function insertProject({ id, name, odinTenantId, odinProjectId }, clock) {
    if (!validIdentifier(id))
      throw invalid("Project identifiers use lowercase letters, numbers, and hyphens.");
    if (typeof name !== "string" || !name.trim()) throw invalid("A project name is required.");
    if (!odinTenantId || !odinProjectId) throw invalid("An Odin project is required.");
    if (db.prepare("SELECT 1 FROM projects WHERE odin_tenant_id=? AND odin_project_id=?").get(String(odinTenantId), String(odinProjectId)))
      throw conflict("This Odin project is already set up.");
    db.prepare(
      "INSERT INTO projects(id,name,odin_tenant_id,odin_project_id,created) VALUES(?,?,?,?,?)",
    ).run(id, name.trim().slice(0, 200), String(odinTenantId), String(odinProjectId), clock());
  }

  const initial = seed && !db.prepare("SELECT 1 FROM projects LIMIT 1").get()
    ? (typeof seed === "function" ? seed() : seed)
    : null;
  if (Array.isArray(initial))
    transaction(() => {
      for (const project of initial) {
        insertProject(project, Date.now);
        for (const site of project.sites || []) writeSite(project.id, cleanSite(project.id, site));
      }
    });

  return {
    list,
    get,
    origins: () => list().flatMap((project) => project.sites.flatMap(siteOrigins)),
    findOdin: (odinTenantId, odinProjectId) =>
      list().find(
        (project) =>
          project.odinTenantId === String(odinTenantId) &&
          project.odinProjectId === String(odinProjectId),
      ),
    // Picks an unused identifier derived from the Odin project name.
    create({ name, odinTenantId, odinProjectId }, clock = Date.now) {
      return transaction(() => {
        const base = slugify(name);
        let id = base;
        for (let n = 2; get(id); n++) id = `${base}-${n}`;
        insertProject({ id, name, odinTenantId, odinProjectId }, clock);
        return get(id);
      });
    },
    // Changes the display name only. The identifier stays, since installed snippets use it.
    // Returns the project, or null when it does not exist.
    rename(projectId, name) {
      if (typeof name !== "string" || !name.trim()) throw invalid("Enter a project name.");
      if (name.trim().length > 200) throw invalid("Project names are at most 200 characters.");
      return transaction(() =>
        db.prepare("UPDATE projects SET name=? WHERE id=?").run(name.trim(), projectId).changes ? get(projectId) : null,
      );
    },
    saveSite(projectId, site) {
      return transaction(() => {
        if (!get(projectId)) throw conflict("This reporting project no longer exists.");
        writeSite(projectId, cleanSite(projectId, site));
        return get(projectId);
      });
    },
    // Returns the project, or null when the website does not exist.
    setSiteReporting(projectId, siteId, enabled) {
      return transaction(() => {
        const changed = db
          .prepare("UPDATE sites SET reporting_enabled=? WHERE project=? AND id=?")
          .run(enabled ? 1 : 0, projectId, siteId).changes;
        return changed ? get(projectId) : null;
      });
    },
    // Returns the project, or null when the website does not exist.
    setSiteEditing(projectId, siteId, enabled) {
      return transaction(() => {
        const changed = db
          .prepare("UPDATE sites SET content_editing=? WHERE project=? AND id=?")
          .run(enabled ? 1 : 0, projectId, siteId).changes;
        return changed ? get(projectId) : null;
      });
    },
    removeSite(projectId, siteId) {
      return transaction(() => {
        db.prepare("DELETE FROM sites WHERE project=? AND id=?").run(projectId, siteId);
        return get(projectId);
      });
    },
  };
}
