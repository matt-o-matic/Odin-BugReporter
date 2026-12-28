// Internal project members set up reporting projects and manage their websites.
// Odin decides which projects exist and who belongs to them; Bug Reporter records only
// which websites may embed the reporter for each project.
export function registerProjectRoutes({ app, authenticate, projectAccess, projects, db, clock }) {
  const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
  const internalJson = (project) => ({ id: project.id, name: project.name, sites: project.sites, role: "internal" });

  app.post("/api/projects", authenticate, (req, res) => {
    const odinProjectId = req.body?.odinProjectId;
    const candidate = (req.auth.access.available || []).find(
      (item) => typeof odinProjectId === "string" && item.odinProjectId === odinProjectId,
    );
    if (!candidate)
      throw fail(
        403,
        "PROJECT_ACCESS_DENIED",
        "This Odin project is not available to set up. Ask an Odin administrator to allow it for Bug Reporter.",
      );
    if (projects.findOdin(candidate.odinTenantId, candidate.odinProjectId))
      throw fail(409, "PROJECT_EXISTS", "This Odin project is already set up.");
    res.status(201).json({ project: internalJson(projects.create(candidate, clock)) });
  });

  // The name shown in the inbox and to assistants. The project identifier and the install code
  // on websites stay the same.
  app.put("/api/projects/:projectId/name", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    if (!req.body || typeof req.body.name !== "string" || Object.keys(req.body).some((key) => key !== "name"))
      throw fail(400, "INVALID_PROJECT", "Enter a project name.");
    const updated = projects.rename(project.id, req.body.name);
    if (!updated) throw fail(404, "NOT_FOUND", "Project not found.");
    res.json({ project: internalJson(updated) });
  });

  app.put("/api/projects/:projectId/sites/:siteId", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    const body = req.body || {};
    const aliases =
      body.aliases === undefined
        ? []
        : Array.isArray(body.aliases)
          ? body.aliases.filter((value) => typeof value !== "string" || value.trim())
          : body.aliases;
    const updated = projects.saveSite(project.id, { id: req.params.siteId, origin: body.origin, aliases });
    res.json({ project: internalJson(updated) });
  });

  // Turning reporting off hides the bug icon on the website and refuses new connections and
  // reports from it. The install code, existing connections, and submitted reports are kept.
  app.put("/api/projects/:projectId/sites/:siteId/reporting", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    if (
      !req.body ||
      typeof req.body.enabled !== "boolean" ||
      Object.keys(req.body).some((key) => key !== "enabled")
    )
      throw fail(400, "INVALID_SITE", "Choose whether reporting is on for this website.");
    const updated = projects.setSiteReporting(project.id, req.params.siteId, req.body.enabled);
    if (!updated) throw fail(404, "NOT_FOUND", "Website not found.");
    res.json({ project: internalJson(updated) });
  });

  // Page text editing adds Edit page text to the website's bug icon, for marketing sites whose
  // editors send content change requests. It is off by default, so other websites are unchanged.
  app.put("/api/projects/:projectId/sites/:siteId/editing", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    if (
      !req.body ||
      typeof req.body.enabled !== "boolean" ||
      Object.keys(req.body).some((key) => key !== "enabled")
    )
      throw fail(400, "INVALID_SITE", "Choose whether page text editing is on for this website.");
    const updated = projects.setSiteEditing(project.id, req.params.siteId, req.body.enabled);
    if (!updated) throw fail(404, "NOT_FOUND", "Website not found.");
    res.json({ project: internalJson(updated) });
  });

  app.delete("/api/projects/:projectId/sites/:siteId", authenticate, (req, res) => {
    const project = projectAccess(req, true);
    if (!project.sites.some((site) => site.id === req.params.siteId))
      throw fail(404, "NOT_FOUND", "Website not found.");
    const updated = projects.removeSite(project.id, req.params.siteId);
    // Reporter connections for the removed website stop working immediately.
    db.prepare("DELETE FROM widget_tokens WHERE project=? AND site=?").run(project.id, req.params.siteId);
    res.json({ project: internalJson(updated) });
  });
}
