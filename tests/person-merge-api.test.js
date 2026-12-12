import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { json, params, TEST_PREFIX, cleanupTestRecords } from "./helpers.js";

// Merging two records of the same person (FCC057–FCC060). The record whose
// page the merge starts from is kept; everything on the other moves to it and
// the other is removed, all in one transaction, with a full copy of the
// removed record kept in the merge log.
vi.mock("@/lib/api-auth", () => ({
  requireAuth: async () => ({ session: { user: { id: "1", isAdmin: true } } }),
  requireAdmin: async () => ({ session: { user: { id: "1", isAdmin: true } } }),
}));

const merge = await import("@/app/api/people/[id]/merge/route.js");
const personRoute = await import("@/app/api/people/[id]/route.js");
const { run, get, all } = await import("@/lib/db");

const P = TEST_PREFIX;
let seq = 0;
const uniq = () => `${Date.now()}${++seq}`;

async function person(fields = {}) {
  const row = { first_name: `${P}Merge`, last_name: "Kid", ...fields };
  const keys = Object.keys(row);
  const res = await run(
    `INSERT INTO people (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    keys.map((k) => row[k])
  );
  return res.lastInsertRowid;
}

async function school(name = "School") {
  return (await run("INSERT INTO schools (name) VALUES (?)", [`${P} Merge ${name} ${uniq()}`])).lastInsertRowid;
}

async function group(name = "Group") {
  const schoolId = await school(name);
  return (
    await run("INSERT INTO groups (school_id, name, gender, year) VALUES (?, ?, 'Boys', 2032)", [
      schoolId,
      `${P} Merge ${name} ${uniq()}`,
    ])
  ).lastInsertRowid;
}

async function company(name = "Co") {
  return (await run("INSERT INTO companies (name) VALUES (?)", [`${P} Merge ${name} ${uniq()}`])).lastInsertRowid;
}

const ROLE = `${P} Merge Role`;
const testRole = async () => (await run("INSERT INTO roles (name) VALUES (?)", [ROLE])).lastInsertRowid;

const compare = (keptId, otherId) =>
  merge.GET(new Request(`http://test/api/people/${keptId}/merge?with=${otherId}`), params(keptId));

const doMerge = (keptId, body) =>
  merge.POST(json(`http://test/api/people/${keptId}/merge`, "POST", body), params(keptId));

const exists = async (id) => Boolean(await get("SELECT id FROM people WHERE id = ?", [id]));
const count = async (sql, args) => (await get(`SELECT COUNT(*)::int AS n FROM ${sql}`, args)).n;

afterAll(async () => {
  await cleanupTestRecords();
  await run("DELETE FROM roles WHERE name = ?", [ROLE]);
});

describe("comparing two records", () => {
  it("shows both side by side, what differs and what must be chosen", async () => {
    const kept = await person({ phone: "913-555-0101", email: null });
    const other = await person({ phone: "9135550199", email: `zztest.cmp${uniq()}@example.invalid` });
    const g = await group();
    await run("INSERT INTO group_students (group_id, person_id) VALUES (?, ?)", [g, other]);

    const res = await compare(kept, other);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.kept.id).toBe(kept);
    expect(body.other.id).toBe(other);
    expect(body.differing).toEqual(expect.arrayContaining(["phone", "email"]));
    expect(body.must_pick).toEqual(["phone"]);
    expect(body.other.holdings.groups).toEqual([expect.objectContaining({ id: g, role: "student" })]);
    expect(body.certification_pick).toBe(false);
  });

  it("treats the same phone written two ways as the same", async () => {
    const kept = await person({ phone: "913-555-0102" });
    const other = await person({ phone: "(913) 555-0102" });
    const body = await (await compare(kept, other)).json();
    expect(body.differing).not.toContain("phone");
  });

  it("refuses a record merged with itself, a missing record, or no record", async () => {
    const kept = await person();
    expect((await compare(kept, kept)).status).toBe(400);
    expect((await compare(kept, 999999999)).status).toBe(404);
    expect((await compare(kept, "")).status).toBe(400);
  });
});

describe("merging", () => {
  it("moves everything to the kept record, removes the other, and logs it", async () => {
    const role = await testRole();
    const kept = await person({ first_name: `${P}Maxen`, phone: "816-555-0100", city: "Olathe" });
    const other = await person({
      first_name: `${P}maxen`,
      phone: "816-555-0199",
      email: `zztest.max${uniq()}@example.invalid`,
      instagram_handle: "@maxen",
    });

    // Groups: both are students in g1; only the other is a parent in g2,
    // support leader in g1 and primary leader of g3.
    const g1 = await group("One");
    const g2 = await group("Two");
    const g3 = await group("Three");
    await run("INSERT INTO group_students (group_id, person_id) VALUES (?, ?), (?, ?)", [g1, kept, g1, other]);
    await run("INSERT INTO group_parents (group_id, person_id) VALUES (?, ?)", [g2, other]);
    await run("INSERT INTO group_leaders (group_id, person_id) VALUES (?, ?)", [g1, other]);
    await run("UPDATE groups SET primary_leader_id = ? WHERE id = ?", [other, g3]);

    // Schools, roles, companies.
    const s1 = await school("Chisholm");
    await run("INSERT INTO person_schools (person_id, school_id) VALUES (?, ?)", [other, s1]);
    await run("INSERT INTO person_roles (person_id, role_id) VALUES (?, ?), (?, ?)", [kept, role, other, role]);
    const c1 = await company("Mine");
    const c2 = await company("Theirs");
    await run("INSERT INTO person_companies (person_id, company_id, is_primary) VALUES (?, ?, 1)", [kept, c1]);
    await run("INSERT INTO person_companies (person_id, company_id, is_primary) VALUES (?, ?, 1)", [other, c2]);

    // Family: a parent linked to both (the kept link has no label), a parent
    // linked only to the other, and a link between the two records.
    const mom = await person({ first_name: `${P}Mom`, last_name: "Kid" });
    const dad = await person({ first_name: `${P}Dad`, last_name: "Kid" });
    await run("INSERT INTO family_relationships (person_id, related_person_id, relationship) VALUES (?, ?, NULL)", [mom, kept]);
    await run("INSERT INTO family_relationships (person_id, related_person_id, relationship) VALUES (?, ?, 'parent')", [other, mom]);
    await run("INSERT INTO family_relationships (person_id, related_person_id, relationship) VALUES (?, ?, 'child')", [dad, other]);
    await run("INSERT INTO family_relationships (person_id, related_person_id, relationship) VALUES (?, ?, 'sibling')", [other, kept]);

    // Waiver, note, donation, certification, check-in.
    await run("INSERT INTO waivers (person_id, status, source, signature_png) VALUES (?, 'signed', 'paper', 'data:image/png;base64,AAAA')", [other]);
    await run("INSERT INTO notes (content, entity_type, entity_id) VALUES (?, 'person', ?)", [`${P} merge note`, other]);
    await run("INSERT INTO donations (amount, date, note, person_id) VALUES (25, CURRENT_DATE, ?, ?)", [`${P} merge gift`, other]);
    await run("INSERT INTO certifications (person_id, application_received) VALUES (?, 1)", [other]);
    const reg = await run(
      "INSERT INTO event_registrations (group_id, token_salt, token_hash) VALUES (?, 'salt', ?)",
      [g1, `zztest-${uniq()}`]
    );
    await run(
      "INSERT INTO event_registration_entries (registration_id, person_id, role) VALUES (?, ?, 'student')",
      [reg.lastInsertRowid, other]
    );

    const res = await doMerge(kept, {
      other_id: other,
      choices: { first_name: "kept", phone: "other" },
    });
    expect(res.status).toBe(200);
    const result = await res.json();
    expect(result).toEqual(expect.objectContaining({ kept_id: kept, removed_id: other }));

    // The other record is gone; the kept one has the chosen and filled-in values.
    expect(await exists(other)).toBe(false);
    const k = await get("SELECT * FROM people WHERE id = ?", [kept]);
    expect(k.first_name).toBe(`${P}Maxen`);
    expect(k.phone).toBe("816-555-0199");
    expect(k.email).toMatch(/^zztest\.max/);
    expect(k.instagram_handle).toBe("@maxen");
    expect(k.city).toBe("Olathe");

    // Groups, each once.
    expect(await count("group_students WHERE group_id = ? AND person_id = ?", [g1, kept])).toBe(1);
    expect(await count("group_parents WHERE group_id = ? AND person_id = ?", [g2, kept])).toBe(1);
    expect(await count("group_leaders WHERE group_id = ? AND person_id = ?", [g1, kept])).toBe(1);
    expect((await get("SELECT primary_leader_id FROM groups WHERE id = ?", [g3])).primary_leader_id).toBe(kept);

    // School, role once, companies with only the kept record's primary.
    expect(await count("person_schools WHERE person_id = ? AND school_id = ?", [kept, s1])).toBe(1);
    expect(await count("person_roles WHERE person_id = ? AND role_id = ?", [kept, role])).toBe(1);
    const companies = await all("SELECT company_id, is_primary FROM person_companies WHERE person_id = ? ORDER BY company_id", [kept]);
    expect(companies).toEqual([
      expect.objectContaining({ company_id: c1, is_primary: 1 }),
      expect.objectContaining({ company_id: c2, is_primary: 0 }),
    ]);

    // Family: one link to mom, now labeled; dad moved; the link between the
    // two records is gone.
    const family = await (await personRoute.GET(new Request("http://test/x"), params(kept))).json();
    const byId = Object.fromEntries(family.family_members.map((f) => [f.id, f.relationship]));
    expect(byId).toEqual({ [mom]: "parent", [dad]: "parent" });
    expect(await count("family_relationships WHERE (person_id = ? AND related_person_id = ?) OR (person_id = ? AND related_person_id = ?)", [mom, kept, kept, mom])).toBe(1);

    // Waiver, note, donation, certification and check-in now belong to the kept record.
    expect(await count("waivers WHERE person_id = ?", [kept])).toBe(1);
    expect(await count("notes WHERE entity_type = 'person' AND entity_id = ?", [kept])).toBe(1);
    expect(await count("donations WHERE person_id = ?", [kept])).toBe(1);
    expect(await count("certifications WHERE person_id = ?", [kept])).toBe(1);
    expect(await count("event_registration_entries WHERE person_id = ?", [kept])).toBe(1);

    // The log holds a full copy of the removed record and the choices made.
    const log = await get("SELECT * FROM person_merges WHERE id = ?", [result.merge_id]);
    expect(log.kept_person_id).toBe(kept);
    expect(log.removed_person_id).toBe(other);
    expect(log.removed_name).toBe(`${P}maxen Kid`);
    expect(log.removed_record.person.email).toMatch(/^zztest\.max/);
    expect(log.removed_record.group_parents).toEqual([expect.objectContaining({ group_id: g2 })]);
    expect(log.removed_record.family_relationships).toHaveLength(3);
    expect(log.removed_record.waivers[0]).not.toHaveProperty("signature_png");
    expect(log.removed_record.certification).toEqual(expect.objectContaining({ application_received: 1 }));
    expect(log.kept_before.person.phone).toBe("816-555-0100");
    expect(log.choices).toEqual(expect.objectContaining({ first_name: "kept", phone: "other", email: "other" }));

    // The kept record's page lists the merge.
    expect(family.merges).toEqual([
      expect.objectContaining({ id: result.merge_id, removed_person_id: other, removed_name: `${P}maxen Kid` }),
    ]);
  });

  it("won't merge until every differing value has been chosen, and changes nothing", async () => {
    const kept = await person({ phone: "913-555-0103" });
    const other = await person({ phone: "913-555-0104" });
    const g = await group();
    await run("INSERT INTO group_students (group_id, person_id) VALUES (?, ?)", [g, other]);

    const res = await doMerge(kept, { other_id: other, choices: {} });
    expect(res.status).toBe(400);
    expect((await res.json()).field).toBe("phone");
    expect(await exists(other)).toBe(true);
    expect(await count("group_students WHERE person_id = ?", [other])).toBe(1);
    expect(await count("group_students WHERE person_id = ?", [kept])).toBe(0);
  });

  it("asks which certification to keep when both have one, and keeps the other's copy", async () => {
    const kept = await person();
    const other = await person();
    await run("INSERT INTO certifications (person_id, application_received) VALUES (?, 0)", [kept]);
    await run("INSERT INTO certifications (person_id, application_received) VALUES (?, 1)", [other]);

    expect((await (await compare(kept, other)).json()).certification_pick).toBe(true);
    const refused = await doMerge(kept, { other_id: other });
    expect(refused.status).toBe(400);
    expect((await refused.json()).field).toBe("certification");

    const res = await doMerge(kept, { other_id: other, certification: "other" });
    expect(res.status).toBe(200);
    const cert = await get("SELECT * FROM certifications WHERE person_id = ?", [kept]);
    expect(cert.application_received).toBe(1);
    const log = await get("SELECT * FROM person_merges WHERE id = ?", [(await res.json()).merge_id]);
    expect(log.kept_before.certification).toEqual(expect.objectContaining({ application_received: 0 }));
  });

  it("refuses an email that belongs to a third person", async () => {
    const email = `zztest.taken${uniq()}@example.invalid`;
    await person({ first_name: `${P}Someone`, email });
    const kept = await person();
    const other = await person({ email: email.toUpperCase() });
    const res = await doMerge(kept, { other_id: other });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("email_taken");
    expect(await exists(other)).toBe(true);
  });

  it("lets the kept record take the other's email", async () => {
    const kept = await person({ email: `zztest.a${uniq()}@example.invalid` });
    const otherEmail = `zztest.b${uniq()}@example.invalid`;
    const other = await person({ email: otherEmail });
    const res = await doMerge(kept, { other_id: other, choices: { email: "other" } });
    expect(res.status).toBe(200);
    expect((await get("SELECT email FROM people WHERE id = ?", [kept])).email).toBe(otherEmail);
  });

  it("carries earlier merges along when a kept record is itself merged", async () => {
    const a = await person();
    const b = await person();
    const c = await person();
    const first = await (await doMerge(b, { other_id: a })).json();
    const second = await (await doMerge(c, { other_id: b })).json();
    const rows = await all("SELECT id FROM person_merges WHERE kept_person_id = ? ORDER BY id", [c]);
    expect(rows.map((r) => r.id)).toEqual([first.merge_id, second.merge_id]);
  });
});

describe("when something fails partway", () => {
  beforeEach(async () => {
    await run(`CREATE OR REPLACE FUNCTION zztest_block_delete() RETURNS trigger AS $$
               BEGIN RAISE EXCEPTION 'blocked for test'; END; $$ LANGUAGE plpgsql`);
    await run("DROP TRIGGER IF EXISTS zztest_block_delete ON people");
    await run(`CREATE TRIGGER zztest_block_delete BEFORE DELETE ON people
               FOR EACH ROW WHEN (OLD.last_name = 'ZZBlockDelete') EXECUTE FUNCTION zztest_block_delete()`);
  });

  afterAll(async () => {
    await run("DROP TRIGGER IF EXISTS zztest_block_delete ON people");
    await run("DROP FUNCTION IF EXISTS zztest_block_delete()");
  });

  it("leaves both records exactly as they were", async () => {
    const kept = await person({ phone: "913-555-0105" });
    const other = await person({ last_name: "ZZBlockDelete", email: `zztest.fail${uniq()}@example.invalid` });
    const g = await group();
    await run("INSERT INTO group_students (group_id, person_id) VALUES (?, ?)", [g, other]);
    await run("INSERT INTO notes (content, entity_type, entity_id) VALUES (?, 'person', ?)", [`${P} fail note`, other]);
    const before = await get("SELECT * FROM people WHERE id = ?", [kept]);

    const res = await doMerge(kept, { other_id: other, choices: { last_name: "kept" } });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/nothing was changed/);

    expect(await exists(other)).toBe(true);
    expect(await get("SELECT * FROM people WHERE id = ?", [kept])).toEqual(before);
    expect(await count("group_students WHERE person_id = ?", [other])).toBe(1);
    expect(await count("group_students WHERE person_id = ?", [kept])).toBe(0);
    expect(await count("notes WHERE entity_type = 'person' AND entity_id = ?", [other])).toBe(1);
    expect(await count("person_merges WHERE removed_person_id = ?", [other])).toBe(0);

    // Clean up the record the trigger protected.
    await run("DROP TRIGGER IF EXISTS zztest_block_delete ON people");
  });
});
