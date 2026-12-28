import test from "node:test";
import assert from "node:assert/strict";
import { DAY } from "../src/app.js";
import { fixtureAdapter, fixtureProjects } from "../src/fixtures.js";
import { createProjectRegistry } from "../src/projects.js";
import { setup, payload } from "./support.js";

// A collaborator with keys for two projects keeps both in one browser, and one fresh key restores
// every project already granted to the same address. In the fixtures, Casey Lee is
// collaborator-a in Northline (project-a) and collaborator-c in Studio (project-b), with the same
// name and email, as Odin records a collaborator once per project.
const SITES = {
  "project-a": { siteId: "site-a", origin: "http://127.0.0.1:4322", collaborator: "collaborator-a" },
  "project-b": { siteId: "site-b", origin: "http://127.0.0.1:4324", collaborator: "collaborator-c" },
};

async function harness(t, options = {}) {
  const s = await setup(t, options), member = await s.login("member-a");
  // Emails a key the way a member does and returns it.
  async function issue(projectId, collaborator = SITES[projectId].collaborator) {
    const issued = await s.request(`/api/projects/${projectId}/collaborators/${collaborator}/keys`, { method: "POST", session: member });
    assert.equal(issued.status, 201, JSON.stringify(issued.data));
    return s.mail.at(-1).key;
  }
  // A browser that keeps the session cookie between requests, like the access window and inbox.
  function browser() {
    const self = {
      cookie: "",
      csrf: undefined,
      async redeem(key) {
        const result = await s.request("/api/auth/key", { method: "POST", body: { key }, headers: self.cookie ? { Cookie: self.cookie } : {} });
        const set = result.response.headers.get("set-cookie");
        if (set) self.cookie = set.split(";")[0];
        if (result.status === 200) self.csrf = (await self.session()).data.csrfToken;
        return result.status;
      },
      session: () => s.request("/api/session", { headers: { Cookie: self.cookie } }),
      async projects() {
        const current = await self.session();
        return current.status === 200 ? current.data.projects.map((p) => p.id).sort() : current.status;
      },
      get auth() { return { cookie: self.cookie, csrf: self.csrf }; },
      tokens: () => decodeURIComponent(self.cookie.split("=")[1] || "").split(".").filter(Boolean),
      // Connects the reporter on a project's website and returns the widget's request headers.
      async connect(projectId) {
        const { siteId, origin } = SITES[projectId], binding = { projectId, siteId, origin, nonce: "nonce-" + projectId };
        const authorized = await s.request("/api/widget/authorize", { method: "POST", session: self.auth, body: binding });
        if (authorized.status !== 200) return authorized.status;
        const exchanged = await s.request("/api/widget/exchange", { method: "POST", body: { ...binding, code: authorized.data.code }, headers: { Origin: origin } });
        assert.equal(exchanged.status, 200);
        assert.equal(exchanged.data.identity.id, SITES[projectId].collaborator, "the website connects with that project's own identity");
        return { Origin: origin, Authorization: "Bearer " + exchanged.data.token };
      },
    };
    return self;
  }
  const widgetLive = async (headers) => (await s.request("/api/widget/session", { headers })).status;
  const list = async (who, projectId) => (await s.request(`/api/projects/${projectId}/reports`, { session: who.auth })).status;
  return { s, member, issue, browser, widgetLive, list };
}

for (const order of [["project-a", "project-b"], ["project-b", "project-a"]])
  test(`a second project's key adds to the first instead of replacing it (${order.join(" then ")})`, async (t) => {
    const { s, issue, browser, widgetLive, list } = await harness(t), casey = browser();
    const [first, second] = order;
    assert.equal(await casey.redeem(await issue(first)), 200);
    const firstWidget = await casey.connect(first), csrf = casey.csrf;
    assert.deepEqual(await casey.projects(), [first]);

    assert.equal(await casey.redeem(await issue(second)), 200);
    assert.deepEqual(await casey.projects(), ["project-a", "project-b"]);
    assert.equal(casey.tokens().length, 2);
    assert.equal(casey.csrf, csrf, "both sessions share the browser's CSRF token");
    assert.equal(await widgetLive(firstWidget), 200, "the first website stays connected");
    const secondWidget = await casey.connect(second);
    assert.equal(await widgetLive(secondWidget), 200);

    // Each website reports into its own project as that project's collaborator.
    for (const [projectId, headers] of [[first, firstWidget], [second, secondWidget]]) {
      const stored = await s.request(`/api/projects/${projectId}/reports`, { method: "POST", headers, body: payload("from-" + projectId, { siteId: SITES[projectId].siteId, environment: { pageUrl: SITES[projectId].origin + "/cart" } }) });
      assert.equal(stored.status, 201, JSON.stringify(stored.data));
      assert.equal(stored.data.report.reporter.id, SITES[projectId].collaborator);
    }
    const crossed = await s.request(`/api/projects/${second}/reports`, { method: "POST", headers: firstWidget, body: payload("crossed", { siteId: SITES[second].siteId, environment: { pageUrl: SITES[second].origin + "/cart" } }) });
    assert.equal(crossed.status, 403, "a website's connection cannot report into the other project");

    // Switching back and forth in the inbox, and reloading, uses the right session each time.
    for (const projectId of [first, second, first, second]) {
      assert.equal(await list(casey, projectId), 200);
      const activity = await s.request("/api/session/activity", { method: "POST", session: casey.auth, body: { projectId } });
      assert.equal(activity.status, 200);
      const created = await s.request(`/api/projects/${projectId}/dashboard-reports`, { method: "POST", session: casey.auth, body: { clientReportId: "inbox-" + projectId, description: "Inbox report" } });
      assert.ok([200, 201].includes(created.status), JSON.stringify(created.data));
      assert.equal(created.data.report.reporter.id, SITES[projectId].collaborator);
    }
    const reloaded = browser();
    reloaded.cookie = casey.cookie;
    assert.deepEqual(await reloaded.projects(), ["project-a", "project-b"]);
    assert.equal((await reloaded.session()).data.csrfToken, csrf);
  });

test("a key grants only its own project, even to the same person's record in another project", async (t) => {
  const { s, issue, browser, list } = await harness(t), casey = browser();
  const key = await issue("project-a");
  assert.equal(await casey.redeem(key), 200);
  assert.deepEqual(await casey.projects(), ["project-a"]);
  assert.equal(await list(casey, "project-b"), 403, "same name and email in Studio grants nothing");
  assert.equal(await casey.connect("project-b"), 403);
  assert.equal(await casey.redeem(key), 401, "a used key adds nothing");
  assert.equal(await casey.redeem("not-a-key"), 401);
  assert.deepEqual(await casey.projects(), ["project-a"], "failed keys leave the browser's access as it was");

  assert.equal(await casey.redeem(await issue("project-b")), 200);
  for (const projectId of ["project-c", "harbor"]) {
    assert.equal(await list(casey, projectId), 403, projectId);
    assert.equal((await s.request("/api/widget/authorize", { method: "POST", session: casey.auth, body: { projectId, siteId: "site-a", origin: "http://127.0.0.1:4322", nonce: "n" } })).status, 403);
  }
  assert.equal((await s.request("/api/projects/project-b/collaborators", { session: casey.auth })).status, 403, "collaborator sessions stay collaborators");
  assert.equal((await s.request("/api/session/activity", { method: "POST", session: { cookie: casey.cookie, csrf: "wrong" }, body: { projectId: "project-b" } })).status, 403);
});

test("revoking or expiring one project's access leaves the other project working", async (t) => {
  const { s, member, issue, browser, widgetLive, list } = await harness(t), casey = browser();
  await casey.redeem(await issue("project-a"));
  await casey.redeem(await issue("project-b"));
  const northline = await casey.connect("project-a"), studio = await casey.connect("project-b");

  const revoked = await s.request("/api/projects/project-a/collaborators/collaborator-a/revoke-access", { method: "POST", session: member });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await casey.projects(), ["project-b"]);
  assert.equal(await widgetLive(northline), 401);
  assert.equal(await list(casey, "project-a"), 403);
  assert.equal(await widgetLive(studio), 200);
  assert.equal(await list(casey, "project-b"), 200);
  const activity = await s.request("/api/session/activity", { method: "POST", session: casey.auth, body: { projectId: "project-b" } });
  assert.equal(activity.status, 200);
  assert.equal(decodeURIComponent(activity.response.headers.get("set-cookie").split(";")[0].split("=")[1]).split(".").length, 1, "the ended session drops out of the cookie");

  // Each session expires after 30 days without its own project's activity.
  const later = browser();
  await later.redeem(await issue("project-a"));
  await later.redeem(await issue("project-b"));
  s.advance(20 * DAY);
  assert.equal((await s.request("/api/session/activity", { method: "POST", session: later.auth, body: { projectId: "project-b" } })).status, 200);
  s.advance(11 * DAY);
  assert.deepEqual(await later.projects(), ["project-b"]);
  assert.equal(await list(later, "project-a"), 403);
  assert.equal(await list(later, "project-b"), 200);
  s.advance(30 * DAY);
  assert.equal(await later.projects(), 401);
});

test("a browser signed in before this change keeps its session and adds the next key; a new key for the same project replaces it", async (t) => {
  const { s, issue, browser, list } = await harness(t), casey = browser();
  // Earlier releases set a cookie holding one token, which is what a first key still produces.
  await casey.redeem(await issue("project-a"));
  assert.equal(casey.tokens().length, 1);
  const legacy = casey.cookie;
  assert.equal(await casey.redeem(await issue("project-b")), 200);
  assert.deepEqual(await casey.projects(), ["project-a", "project-b"]);
  const before = casey.tokens();

  // Reconnecting with a fresh key for a project already held swaps that project's session only.
  assert.equal(await casey.redeem(await issue("project-a")), 200);
  const after = casey.tokens();
  assert.equal(after.length, 2);
  assert.ok(after.includes(before[1]), "Studio's session is kept");
  assert.ok(!after.includes(before[0]), "Northline's earlier session leaves the cookie");
  assert.equal(await list(casey, "project-a"), 200);
  assert.equal(await list(casey, "project-b"), 200);
  assert.equal((await s.request("/api/session", { headers: { Cookie: legacy } })).status, 200, "the earlier session itself is not revoked");
});

test("signing out ends every project's session, and an Odin sign-in is never merged with key access", async (t) => {
  const { s, issue, browser, widgetLive } = await harness(t), casey = browser();
  await casey.redeem(await issue("project-a"));
  await casey.redeem(await issue("project-b"));
  const northline = await casey.connect("project-a"), studio = await casey.connect("project-b");
  assert.equal((await s.request("/api/logout", { method: "POST", headers: { Cookie: casey.cookie } })).status, 403);
  assert.equal((await s.request("/api/logout", { method: "POST", session: casey.auth })).status, 200);
  assert.equal(await casey.projects(), 401);
  assert.equal(await widgetLive(northline), 401);
  assert.equal(await widgetLive(studio), 401);

  // A key redeemed in a browser signed in with Odin replaces that sign-in, as before. Signing out
  // left Casey's Northline grant in place, so the Studio key brings Northline back as a collaborator.
  const member = await s.login("member-b"), shared = browser();
  shared.cookie = member.cookie;
  assert.equal(await shared.redeem(await issue("project-b")), 200);
  assert.equal(shared.tokens().length, 2);
  const current = (await shared.session()).data;
  assert.equal(current.identity.kind, "collaborator");
  assert.deepEqual(current.projects.map((p) => [p.id, p.role]).sort(), [["project-a", "collaborator"], ["project-b", "collaborator"]], "member-b's internal Northline role is not merged in");
});

// Collaborator records and their access, read the way a project member sees them.
async function records(s, member, projectId) {
  return (await s.request(`/api/projects/${projectId}/collaborators`, { session: member })).data.collaborators;
}

test("one fresh key restores every project already granted to the same address after signing out", async (t) => {
  const { s, member, issue, browser, widgetLive } = await harness(t), first = browser();
  await first.redeem(await issue("project-a"));
  await first.redeem(await issue("project-b"));
  assert.equal((await s.request("/api/logout", { method: "POST", session: first.auth })).status, 200);
  assert.equal(await first.projects(), 401, "signing out ends the sessions");
  for (const projectId of ["project-a", "project-b"]) {
    const casey = (await records(s, member, projectId)).find((item) => item.id === SITES[projectId].collaborator);
    assert.equal(casey.hasActiveAccess, false);
    assert.equal(casey.key.status, "redeemed", "signing out leaves the grant");
  }

  for (const [fresh, other] of [["project-a", "project-b"], ["project-b", "project-a"]]) {
    const sent = s.mail.length, casey = browser();
    assert.equal(await casey.redeem(await issue(fresh)), 200);
    assert.equal(s.mail.length, sent + 1, "restoring sends no other email");
    assert.deepEqual(await casey.projects(), ["project-a", "project-b"], `a ${fresh} key restores ${other}`);
    assert.equal(casey.tokens().length, 2);
    const widgets = { "project-a": await casey.connect("project-a"), "project-b": await casey.connect("project-b") };
    for (const projectId of ["project-a", "project-b"]) {
      assert.equal(await widgetLive(widgets[projectId]), 200);
      const stored = await s.request(`/api/projects/${projectId}/reports`, { method: "POST", headers: widgets[projectId], body: payload(`${fresh}-${projectId}`, { siteId: SITES[projectId].siteId, environment: { pageUrl: SITES[projectId].origin + "/cart" } }) });
      assert.equal(stored.status, 201);
      assert.equal(stored.data.report.reporter.id, SITES[projectId].collaborator, "each project keeps its own collaborator identity");
      assert.equal((await records(s, member, projectId)).find((item) => item.id === SITES[projectId].collaborator).hasActiveAccess, true);
    }
    assert.equal((await s.request("/api/logout", { method: "POST", session: casey.auth })).status, 200);
  }
});

test("linking needs the same address, the same tenant, a redeemed grant that was not revoked, and a current Odin record", async (t) => {
  // Elsewhere is a project in another Odin tenant where Casey is also a collaborator at the same address.
  const elsewhere = { id: "project-x", name: "Elsewhere", odinTenantId: "other-tenant", odinProjectId: "x-project", sites: [{ id: "site-x", origin: "http://127.0.0.1:4325" }] };
  const adapter = fixtureAdapter({ projects: createProjectRegistry({ seed: [...fixtureProjects, elsewhere] }) });
  adapter.memberships.get("member-a").push("x-project");
  adapter.memberships.set("collaborator-x", ["x-project"]);
  adapter.people.set("collaborator-x", { id: "collaborator-x", kind: "collaborator", name: "Casey Lee", projectId: "project-x" });
  // Odin's current email for a record, which a test can change.
  const emails = new Map(), base = adapter.getCollaborator;
  adapter.getCollaborator = async (projectId, id) => {
    const person = id === "collaborator-x" ? (projectId === "project-x" ? { id, name: "Casey Lee", email: "casey@example.test" } : null) : await base(projectId, id);
    return person && emails.has(`${projectId}/${id}`) ? { ...person, email: emails.get(`${projectId}/${id}`) } : person;
  };
  const { s, member, issue, browser, widgetLive, list } = await harness(t, { adapter });
  const fresh = async (projectId, collaborator) => { const b = browser(); assert.equal(await b.redeem(await issue(projectId, collaborator)), 200); return b; };

  // Studio's only grant went to an older address, so it does not link even after Odin changes back.
  emails.set("project-b/collaborator-c", "casey.old@example.test");
  await fresh("project-b");
  emails.delete("project-b/collaborator-c");
  assert.deepEqual(await (await fresh("project-a")).projects(), ["project-a"], "a grant sent to another address does not link");

  // A key that was sent but never redeemed is not a grant.
  await issue("project-b");
  assert.deepEqual(await (await fresh("project-a")).projects(), ["project-a"], "an unredeemed key does not link");

  // Grants at this address in the same tenant link; the other tenant's grant does not.
  await fresh("project-b");
  await fresh("project-x", "collaborator-x");
  const casey = await fresh("project-a");
  assert.deepEqual(await casey.projects(), ["project-a", "project-b"]);
  assert.equal(await list(casey, "project-x"), 403, "another tenant's grant never links");
  assert.deepEqual(await (await fresh("project-x", "collaborator-x")).projects(), ["project-x"], "and links nothing back");

  // Another person's key in the same project does not reach Casey's grants.
  assert.deepEqual(await (await fresh("project-a", "collaborator-b")).projects(), ["project-a"]);

  // When Odin's record no longer matches the address, the grant does not link.
  emails.set("project-b/collaborator-c", "someone.else@example.test");
  assert.deepEqual(await (await fresh("project-a")).projects(), ["project-a"], "a changed Studio address does not link");
  emails.delete("project-b/collaborator-c");
  const key = await issue("project-a");
  emails.set("project-a/collaborator-a", "new.address@example.test");
  const moved = browser();
  assert.equal(await moved.redeem(key), 200, "a key still opens its own project");
  assert.deepEqual(await moved.projects(), ["project-a"], "but links nothing when its record's address changed after sending");
  emails.delete("project-a/collaborator-a");

  // Revoking Studio access ends the linked session at once, and later keys no longer bring it back.
  const studio = await casey.connect("project-b"), northline = await casey.connect("project-a");
  assert.equal((await s.request("/api/projects/project-b/collaborators/collaborator-c/revoke-access", { method: "POST", session: member })).status, 200);
  assert.equal(await widgetLive(studio), 401);
  assert.equal(await list(casey, "project-b"), 403);
  assert.equal(await widgetLive(northline), 200);
  assert.deepEqual(await casey.projects(), ["project-a"]);
  assert.deepEqual(await (await fresh("project-a")).projects(), ["project-a"], "a revoked grant does not link");
});
