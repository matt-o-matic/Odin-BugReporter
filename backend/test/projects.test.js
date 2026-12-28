import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createProjectRegistry, normalizeOrigin, slugify } from "../src/projects.js";

const seed = [
  {
    id: "storefront",
    name: "Storefront",
    odinTenantId: "tenant",
    odinProjectId: "odin-1",
    sites: [{ id: "production", origin: "https://portal.example.com", aliases: ["https://old.example.com"] }],
  },
];

test("the projects file seeds an empty registry once and the database wins afterward", () => {
  const db = new DatabaseSync(":memory:");
  const first = createProjectRegistry({ db, seed });
  assert.deepEqual(first.get("storefront").sites, seed[0].sites.map((site) => ({ ...site, reportingEnabled: true, contentEditing: false })));
  first.saveSite("storefront", { id: "staging", origin: "https://staging.example.com" });
  const again = createProjectRegistry({ db, seed: [{ ...seed[0], id: "ignored", odinProjectId: "odin-2", sites: [] }] });
  assert.deepEqual(again.list().map((p) => p.id), ["storefront"]);
  assert.deepEqual(again.get("storefront").sites.map((s) => s.id), ["production", "staging"]);
  assert.deepEqual(again.origins(), ["https://portal.example.com", "https://old.example.com", "https://staging.example.com"]);
});

test("website addresses are normalized origins and HTTPS outside loopback", () => {
  assert.equal(normalizeOrigin(" https://Example.com/ "), "https://example.com");
  assert.equal(normalizeOrigin("http://127.0.0.1:4322"), "http://127.0.0.1:4322");
  for (const value of ["http://example.com", "https://example.com/app", "https://example.com?x=1", "https://user:pw@example.com", "not a url"])
    assert.throws(() => normalizeOrigin(value), { status: 400 });
});

test("one address belongs to one website across every project", () => {
  const projects = createProjectRegistry({ seed });
  const other = projects.create({ name: "Second Site", odinTenantId: "tenant", odinProjectId: "odin-2" });
  assert.equal(other.id, "second-site");
  assert.throws(() => projects.saveSite(other.id, { id: "production", origin: "https://old.example.com" }), { status: 409, message: /another reporting project/ });
  assert.throws(() => projects.saveSite("storefront", { id: "staging", origin: "https://portal.example.com" }), { status: 409, message: /production website/ });
  assert.throws(() => projects.saveSite(other.id, { id: "Bad Id", origin: "https://new.example.com" }), { status: 400 });
  const saved = projects.saveSite(other.id, { id: "production", origin: "https://new.example.com", aliases: ["https://new.example.com", "https://www.new.example.com"] });
  assert.deepEqual(saved.sites, [{ id: "production", origin: "https://new.example.com", aliases: ["https://www.new.example.com"], reportingEnabled: true, contentEditing: false }]);
  // Editing a site may keep its own addresses.
  projects.saveSite("storefront", { id: "production", origin: "https://portal.example.com" });
  assert.deepEqual(projects.get("storefront").sites, [{ id: "production", origin: "https://portal.example.com", reportingEnabled: true, contentEditing: false }]);
  assert.deepEqual(projects.removeSite(other.id, "production").sites, []);
});

test("project identifiers come from the Odin name and never collide", () => {
  const projects = createProjectRegistry({ seed });
  assert.equal(slugify("  Ünïcode & Co. — Portal "), "unicode-co-portal");
  assert.equal(projects.create({ name: "Storefront", odinTenantId: "tenant", odinProjectId: "odin-3" }).id, "storefront-2");
  assert.throws(() => projects.create({ name: "Again", odinTenantId: "tenant", odinProjectId: "odin-1" }), { status: 409 });
});

test("renaming a project changes its name only, so installed snippets keep working", () => {
  const projects = createProjectRegistry({ seed });
  assert.deepEqual(projects.rename("storefront", "  Storefront Express  "), { ...projects.get("storefront"), name: "Storefront Express" });
  assert.equal(projects.get("storefront").sites[0].id, "production");
  assert.equal(projects.findOdin("tenant", "odin-1").id, "storefront");
  assert.equal(projects.rename("missing", "Anything"), null);
  for (const name of ["", "   ", 5, "x".repeat(201)])
    assert.throws(() => projects.rename("storefront", name), { status: 400 });
  assert.equal(projects.get("storefront").name, "Storefront Express");
});

test("a seed function runs only for an empty registry, so a broken file cannot block later starts", () => {
  const db = new DatabaseSync(":memory:");
  let calls = 0;
  createProjectRegistry({ db, seed: () => (calls++, seed) });
  const again = createProjectRegistry({ db, seed: () => { throw new Error("projects file is gone"); } });
  assert.equal(calls, 1);
  assert.deepEqual(again.list().map((p) => p.id), ["storefront"]);
});
