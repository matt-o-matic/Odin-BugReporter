import { createProjectRegistry } from "./projects.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NORTHLINE = "22222222-2222-4222-8222-222222222222",
  STUDIO = "33333333-3333-4333-8333-333333333333",
  HARBOR = "44444444-4444-4444-8444-444444444444";

// Reporting projects present when a fixture database is first created.
export const fixtureProjects = [
  {
    id: "project-a",
    name: "Northline",
    odinTenantId: TENANT,
    odinProjectId: NORTHLINE,
    sites: [
      { id: "site-a", origin: "http://127.0.0.1:4322", aliases: ["http://localhost:4322"] },
      { id: "site-framework", origin: "http://localhost:4323" },
    ],
  },
  {
    id: "project-b",
    name: "Studio",
    odinTenantId: TENANT,
    odinProjectId: STUDIO,
    sites: [{ id: "site-b", origin: "http://127.0.0.1:4324" }],
  },
];

export function fixtureAdapter({
  projects = createProjectRegistry({ seed: fixtureProjects }),
} = {}) {
  const people = new Map([
    ["member-a", { id: "member-a", kind: "internal", name: "Alex Morgan" }],
    ["member-b", { id: "member-b", kind: "internal", name: "Sam Rivera" }],
    [
      "collaborator-a",
      {
        id: "collaborator-a",
        kind: "collaborator",
        name: "Casey Lee",
        projectId: "project-a",
      },
    ],
    [
      "collaborator-b",
      {
        id: "collaborator-b",
        kind: "collaborator",
        name: "Jordan Park",
        projectId: "project-a",
      },
    ],
    // Odin records a collaborator once per project, so the same person has a different ID in Studio.
    [
      "collaborator-c",
      {
        id: "collaborator-c",
        kind: "collaborator",
        name: "Casey Lee",
        projectId: "project-b",
      },
    ],
    ["outsider", { id: "outsider", kind: "internal", name: "Unassigned user" }],
  ]);
  // Odin projects allowlisted for the fixture OAuth application. Harbor starts unmapped
  // so the "Add project" flow has something to set up.
  const odinProjects = [
    { id: NORTHLINE, name: "Northline" },
    { id: STUDIO, name: "Studio" },
    { id: HARBOR, name: "Harbor" },
  ];
  // Odin project assignments, keyed by person.
  const memberships = new Map([
    ["member-a", [NORTHLINE, STUDIO, HARBOR]],
    ["member-b", [NORTHLINE]],
    ["collaborator-a", [NORTHLINE]],
    ["collaborator-b", [NORTHLINE]],
    ["collaborator-c", [STUDIO]],
    ["outsider", []],
  ]);
  const odinId = (projectId) => projects.get(projectId)?.odinProjectId;
  const member = (personId, projectId) =>
    memberships.get(personId)?.includes(odinId(projectId)) === true;
  const collaborators = [
    { id: "collaborator-a", name: "Casey Lee", email: "casey@example.test" },
    { id: "collaborator-b", name: "Jordan Park", email: "jordan@example.test" },
    { id: "collaborator-c", name: "Casey Lee", email: "casey@example.test" },
  ];
  // In-memory stand-in for Odin's ticket bridge, used by tests and local fixtures.
  const ticketState = new Map();
  const ticketJson = (ticket) => ({ ticketId: ticket.id, version: ticket.version, status: ticket.status, priority: ticket.priority, assigneeId: ticket.assigneeId, title: ticket.title, comments: ticket.comments.length });
  const tickets = {
    state: ticketState,
    calls: [],
    url: () => "http://127.0.0.1:4330/app/projects/project/tickets",
    async put(projectId, id, body) {
      tickets.calls.push(["put", id, body]);
      let ticket = ticketState.get(id);
      if (!ticket) {
        ticket = { id, projectId, version: 1, status: body.fields.status ?? "New", priority: body.fields.priority ?? "Normal", assigneeId: body.fields.assigneeId ?? null, title: body.title, description: body.description, comments: [], files: [] };
        ticketState.set(id, ticket);
      } else {
        let changed = false;
        let blocked = false;
        for (const [field, key] of [["status", "status"], ["priority", "priority"], ["assigneeId", "assigneeId"], ["title", "title"]]) {
          if (body.fields[field] === undefined || ticket[key] === body.fields[field]) continue;
          // Tests list statuses that Odin's workflow cannot reach.
          if (field === "status" && tickets.unreachable?.includes(body.fields.status)) { blocked = true; continue; }
          ticket[key] = body.fields[field]; changed = true;
        }
        if (changed) ticket.version++;
        return { ...ticketJson(ticket), ...(blocked ? { statusBlocked: true } : {}) };
      }
      return ticketJson(ticket);
    },
    async list(projectId, ids) { return ids.filter((id) => ticketState.has(id)).map((id) => ticketJson(ticketState.get(id))); },
    async comments(projectId, id) { return ticketState.get(id).comments.map((item) => ({ ...item })); },
    async comment(projectId, id, { authorId, body }) {
      tickets.calls.push(["comment", id, body]);
      const comment = { id: "odin-comment-" + (ticketState.get(id).comments.length + 1), authorId, authorName: people.get(authorId)?.name || "", body: body.trim(), createdAt: new Date().toISOString() };
      ticketState.get(id).comments.push(comment);
      return { id: comment.id };
    },
    async file(projectId, id, file) {
      tickets.calls.push(["file", id, file.name]);
      const files = ticketState.get(id).files;
      if (!files.some((item) => item.name === file.name)) files.push(file);
      return { id: file.name };
    },
  };
  // In-memory stand-in for the email replies Odin holds for Bug Reporter.
  const replies = {
    pending: [],
    outcomes: new Map(),
    calls: [],
    receive(projectId, reply) { replies.pending.push({ projectId, reply }); },
    async list(projectId, limit = 10) {
      replies.calls.push(["list", projectId]);
      return replies.pending
        .filter((item) => item.projectId === projectId && !replies.outcomes.has(item.reply.id))
        .slice(0, limit)
        .map((item) => structuredClone(item.reply));
    },
    async settle(projectId, id, outcome) {
      replies.calls.push(["settle", id, outcome]);
      const saved = replies.outcomes.get(id);
      if (saved && JSON.stringify(saved) !== JSON.stringify(outcome)) throw Object.assign(new Error("Outcome conflict."), { status: 409 });
      if (!replies.pending.some((item) => item.projectId === projectId && item.reply.id === id)) throw Object.assign(new Error("Reply not found."), { status: 404 });
      replies.outcomes.set(id, outcome);
      return { ok: true };
    },
  };
  return {
    tickets,
    replies,
    projectReference(id) {
      const project = projects.get(id);
      return project && { odinTenantId: project.odinTenantId, odinProjectId: project.odinProjectId };
    },
    people,
    memberships,
    projects,
    async getAccess(identity) {
      const person = people.get(identity.id);
      if (!person) throw new Error("Unknown fixture identity");
      const assigned = memberships.get(identity.id) || [];
      return {
        identity: person,
        // Like Odin, a collaborator identity covers only the project its key was for.
        projects: projects
          .list()
          .filter((p) => assigned.includes(p.odinProjectId) && (person.kind !== "collaborator" || p.id === identity.projectId))
          .map((p) => ({ id: p.id, name: p.name, sites: p.sites, role: person.kind })),
        available:
          person.kind === "internal"
            ? odinProjects
                .filter((o) => assigned.includes(o.id) && !projects.findOdin(TENANT, o.id))
                .map((o) => ({ odinProjectId: o.id, odinTenantId: TENANT, name: o.name }))
            : [],
      };
    },
    async getMembers(projectId) {
      return [...people.values()].filter(
        (p) => p.kind === "internal" && member(p.id, projectId),
      );
    },
    async getCollaborators(projectId) {
      return collaborators.filter((p) => member(p.id, projectId));
    },
    async getCollaborator(projectId, id) {
      return collaborators.find((p) => p.id === id && member(id, projectId)) || null;
    },
  };
}
