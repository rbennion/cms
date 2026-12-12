import { get, all, transaction } from "@/lib/db";
import { FAMILY_MEMBERS_SQL, inverseRelationship } from "@/lib/family";
import { emailTakenConflict } from "@/lib/people-server";
import {
  MERGE_FIELDS,
  MERGE_FIELD_KEYS,
  isBlank,
  sameValue,
  needsPick,
  defaultChoice,
  differingFields,
} from "@/lib/person-merge";

// Merging two records of the same person (FCC057–FCC060). See lib/person-merge.js
// for the field rules. The merge itself runs as one transaction: either
// everything moves and the extra record is removed, or nothing changes.

export class MergeError extends Error {
  constructor(status, body) {
    super(body.error);
    this.status = status;
    this.body = body;
  }
}

const fullName = (p) => `${(p.first_name || "").trim()} ${(p.last_name || "").trim()}`.trim();

// Plain-number ids for the two records, or a reason they can't be merged.
export function checkPair(keptId, otherId) {
  const kept = parseInt(keptId, 10);
  const other = parseInt(otherId, 10);
  if (!Number.isInteger(kept) || !Number.isInteger(other) || kept <= 0 || other <= 0) {
    return { error: "Choose the record to merge with." };
  }
  if (kept === other) return { error: "A record can't be merged with itself." };
  return { kept, other };
}

// What a record holds besides its own fields, for the side-by-side screen.
async function holdings(id) {
  const [groups, family, schools, companies, roles, certification, counts] = await Promise.all([
    all(
      `SELECT g.id, g.name, 'primary_leader' AS role FROM groups g WHERE g.primary_leader_id = ?
       UNION ALL
       SELECT g.id, g.name, 'support_leader' FROM groups g JOIN group_leaders gl ON gl.group_id = g.id WHERE gl.person_id = ?
       UNION ALL
       SELECT g.id, g.name, 'student' FROM groups g JOIN group_students gs ON gs.group_id = g.id WHERE gs.person_id = ?
       UNION ALL
       SELECT g.id, g.name, 'parent' FROM groups g JOIN group_parents gp ON gp.group_id = g.id WHERE gp.person_id = ?
       ORDER BY name, role`,
      [id, id, id, id]
    ),
    all(FAMILY_MEMBERS_SQL, [id, id, id, id]),
    all(
      `SELECT s.id, s.name FROM schools s JOIN person_schools ps ON ps.school_id = s.id
        WHERE ps.person_id = ? ORDER BY s.name`,
      [id]
    ),
    all(
      `SELECT c.id, c.name FROM companies c JOIN person_companies pc ON pc.company_id = c.id
        WHERE pc.person_id = ? ORDER BY c.name`,
      [id]
    ),
    all(
      `SELECT r.id, r.name FROM roles r JOIN person_roles pr ON pr.role_id = r.id
        WHERE pr.person_id = ? ORDER BY r.sort_order, r.name`,
      [id]
    ),
    get("SELECT id, updated_at FROM certifications WHERE person_id = ?", [id]),
    get(
      `SELECT
         (SELECT COUNT(*) FROM waivers WHERE person_id = ?)::int AS waivers,
         (SELECT COUNT(*) FROM notes WHERE entity_type = 'person' AND entity_id = ?)::int AS notes,
         (SELECT COUNT(*) FROM donations WHERE person_id = ?)::int AS donations,
         (SELECT COUNT(*) FROM event_registration_entries WHERE person_id = ?)::int AS check_ins`,
      [id, id, id, id]
    ),
  ]);
  return {
    groups,
    family: family.map((f) => ({
      id: f.id,
      first_name: f.first_name,
      last_name: f.last_name,
      relationship: f.relationship,
    })),
    schools,
    companies,
    roles,
    certification: certification || null,
    ...counts,
  };
}

async function recordForCompare(id) {
  const person = await get(
    `SELECT p.id, ${MERGE_FIELD_KEYS.map((k) => `p.${k}`).join(", ")},
            es.name AS stage_name, p.created_at
       FROM people p
       LEFT JOIN engagement_stages es ON es.id = p.stage_id
      WHERE p.id = ?`,
    [id]
  );
  if (!person) return null;
  return { ...person, holdings: await holdings(id) };
}

// Both records side by side: their fields, what each holds, the fields that
// differ, and the ones staff must choose between.
export async function comparePeople(keptId, otherId) {
  const [kept, other] = await Promise.all([recordForCompare(keptId), recordForCompare(otherId)]);
  if (!kept || !other) return null;
  return {
    kept,
    other,
    fields: MERGE_FIELDS,
    differing: differingFields(kept, other),
    must_pick: MERGE_FIELD_KEYS.filter((key) => needsPick(key, kept, other)),
    certification_pick: Boolean(kept.holdings.certification && other.holdings.certification),
  };
}

// A full copy of a record and every row that points at it, taken inside the
// merge before anything moves. Waivers leave out the drawn signature image;
// the waiver rows themselves move to the kept record and keep it.
async function copyOfRecord(tx, id) {
  const rows = (sql) => tx.all(sql, [id]);
  const waivers = await rows("SELECT * FROM waivers WHERE person_id = ?");
  return {
    person: await tx.get("SELECT * FROM people WHERE id = ?", [id]),
    person_roles: await rows("SELECT * FROM person_roles WHERE person_id = ?"),
    person_type_assignments: await rows("SELECT * FROM person_type_assignments WHERE person_id = ?"),
    person_companies: await rows("SELECT * FROM person_companies WHERE person_id = ?"),
    person_schools: await rows("SELECT * FROM person_schools WHERE person_id = ?"),
    group_students: await rows("SELECT * FROM group_students WHERE person_id = ?"),
    group_parents: await rows("SELECT * FROM group_parents WHERE person_id = ?"),
    group_leaders: await rows("SELECT * FROM group_leaders WHERE person_id = ?"),
    primary_leader_of: await rows("SELECT id, name FROM groups WHERE primary_leader_id = ?"),
    family_relationships: await tx.all(
      "SELECT * FROM family_relationships WHERE person_id = ? OR related_person_id = ?",
      [id, id]
    ),
    certification: await tx.get("SELECT * FROM certifications WHERE person_id = ?", [id]),
    waivers: waivers.map(({ signature_png, ...rest }) => rest),
    notes: await rows("SELECT * FROM notes WHERE entity_type = 'person' AND entity_id = ?"),
    donations: await rows("SELECT * FROM donations WHERE person_id = ?"),
    event_registration_entries: await rows("SELECT * FROM event_registration_entries WHERE person_id = ?"),
    earlier_merges: await rows("SELECT id FROM person_merges WHERE kept_person_id = ?"),
  };
}

// Join tables where a person appears at most once per `column`. The kept
// record gets each of the other's rows it doesn't already have; the other's
// rows go when its record is removed.
const SIMPLE_LINKS = [
  ["person_roles", "role_id"],
  ["person_type_assignments", "type_id"],
  ["person_schools", "school_id"],
  ["group_students", "group_id"],
  ["group_parents", "group_id"],
  ["group_leaders", "group_id"],
];

async function copyLinks(tx, keptId, otherId) {
  for (const [table, column] of SIMPLE_LINKS) {
    await tx.run(
      `INSERT INTO ${table} (person_id, ${column})
       SELECT ?, o.${column} FROM ${table} o
        WHERE o.person_id = ?
          AND NOT EXISTS (SELECT 1 FROM ${table} k WHERE k.person_id = ? AND k.${column} = o.${column})`,
      [keptId, otherId, keptId]
    );
  }

  // Companies: the kept record keeps its own primary company, if it has one.
  const keptHasPrimary = await tx.get(
    "SELECT 1 AS x FROM person_companies WHERE person_id = ? AND is_primary::text IN ('1', 'true')",
    [keptId]
  );
  await tx.run(
    `INSERT INTO person_companies (person_id, company_id${keptHasPrimary ? "" : ", is_primary"})
     SELECT ?, o.company_id${keptHasPrimary ? "" : ", o.is_primary"} FROM person_companies o
      WHERE o.person_id = ?
        AND NOT EXISTS (SELECT 1 FROM person_companies k WHERE k.person_id = ? AND k.company_id = o.company_id)`,
    [keptId, otherId, keptId]
  );

  await tx.run("UPDATE groups SET primary_leader_id = ? WHERE primary_leader_id = ?", [keptId, otherId]);
}

// Family links point at the kept record instead. A link between the two
// records themselves is dropped. When both already link to the same person,
// the kept record's link stays, taking the other's label only if it had none.
async function moveFamily(tx, keptId, otherId) {
  const links = await tx.all(
    "SELECT * FROM family_relationships WHERE person_id = ? OR related_person_id = ?",
    [otherId, otherId]
  );
  for (const link of links) {
    const fromOther = link.person_id === otherId;
    const third = fromOther ? link.related_person_id : link.person_id;
    if (third === keptId) continue;

    const existing = await tx.get(
      `SELECT * FROM family_relationships
        WHERE (person_id = ? AND related_person_id = ?) OR (person_id = ? AND related_person_id = ?)`,
      [keptId, third, third, keptId]
    );
    if (!existing) {
      await tx.run(
        `UPDATE family_relationships SET ${fromOther ? "person_id" : "related_person_id"} = ? WHERE id = ?`,
        [keptId, link.id]
      );
      continue;
    }
    if (existing.relationship || !link.relationship) continue;
    // What the third person is to the merged person, then written the way
    // round the kept record's link is stored.
    const thirdIs = fromOther ? link.relationship : inverseRelationship(link.relationship);
    const label = existing.person_id === keptId ? thirdIs : inverseRelationship(thirdIs);
    await tx.run("UPDATE family_relationships SET relationship = ? WHERE id = ?", [label, existing.id]);
  }
}

// Merges `otherId` into `keptId`. `choices` maps a field key to "kept" or
// "other"; every field in must_pick needs one. `certification` is "kept" or
// "other" when both records have a certification. Returns the ids and the
// merge log entry, or throws a MergeError.
export async function mergePeople({ keptId, otherId, choices = {}, certification = null, userId = null }) {
  const pair = checkPair(keptId, otherId);
  if (pair.error) throw new MergeError(400, { error: pair.error });

  return transaction(async (tx) => {
    const locked = await tx.all("SELECT * FROM people WHERE id IN (?, ?) ORDER BY id FOR UPDATE", [
      pair.kept,
      pair.other,
    ]);
    const kept = locked.find((p) => p.id === pair.kept);
    const other = locked.find((p) => p.id === pair.other);
    if (!kept || !other) throw new MergeError(404, { error: "One of these records no longer exists." });

    // The value each field ends up with.
    const picks = {};
    const updates = {};
    for (const { key, label } of MERGE_FIELDS) {
      const choice = choices?.[key];
      if (choice !== undefined && choice !== "kept" && choice !== "other") {
        throw new MergeError(400, { error: `Choose which ${label.toLowerCase()} to keep.` });
      }
      if (needsPick(key, kept, other) && !choice) {
        throw new MergeError(400, { error: `Choose which ${label.toLowerCase()} to keep.`, field: key });
      }
      picks[key] = choice || defaultChoice(key, kept, other);
      if (picks[key] === "other" && !sameValue(key, kept[key], other[key])) {
        updates[key] = isBlank(other[key]) ? null : other[key];
      }
    }

    // One email per person still holds after the merge.
    const email = "email" in updates ? updates.email : kept.email;
    if (!isBlank(email)) {
      const owner = await tx.get(
        `SELECT id, first_name, last_name FROM people
          WHERE LOWER(TRIM(email)) = ? AND id NOT IN (?, ?) ORDER BY id LIMIT 1`,
        [String(email).trim().toLowerCase(), pair.kept, pair.other]
      );
      if (owner) throw new MergeError(409, emailTakenConflict(owner));
    }

    const removedRecord = await copyOfRecord(tx, pair.other);
    const keptBefore = {
      person: Object.fromEntries(MERGE_FIELD_KEYS.map((key) => [key, kept[key]])),
      certification: null,
    };

    // Certification: one per person.
    const otherCert = removedRecord.certification;
    if (otherCert) {
      const keptCert = await tx.get("SELECT * FROM certifications WHERE person_id = ?", [pair.kept]);
      if (!keptCert) {
        await tx.run("UPDATE certifications SET person_id = ? WHERE id = ?", [pair.kept, otherCert.id]);
      } else {
        if (certification !== "kept" && certification !== "other") {
          throw new MergeError(400, { error: "Choose which certification to keep.", field: "certification" });
        }
        picks.certification = certification;
        if (certification === "other") {
          keptBefore.certification = keptCert;
          await tx.run("DELETE FROM certifications WHERE id = ?", [keptCert.id]);
          await tx.run("UPDATE certifications SET person_id = ? WHERE id = ?", [pair.kept, otherCert.id]);
        }
      }
    }

    await copyLinks(tx, pair.kept, pair.other);
    await moveFamily(tx, pair.kept, pair.other);
    for (const table of ["waivers", "donations", "event_registration_entries"]) {
      await tx.run(`UPDATE ${table} SET person_id = ? WHERE person_id = ?`, [pair.kept, pair.other]);
    }
    await tx.run(
      "UPDATE notes SET entity_id = ? WHERE entity_type = 'person' AND entity_id = ?",
      [pair.kept, pair.other]
    );
    await tx.run("UPDATE person_merges SET kept_person_id = ? WHERE kept_person_id = ?", [
      pair.kept,
      pair.other,
    ]);

    const keys = Object.keys(updates);
    await tx.run(
      `UPDATE people SET ${keys.map((k) => `${k} = ?, `).join("")}updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [...keys.map((k) => updates[k]), pair.kept]
    );

    const user = await tx.get("SELECT id, name FROM users WHERE id = ?", [parseInt(userId, 10) || 0]);
    const log = await tx.run(
      `INSERT INTO person_merges
         (kept_person_id, removed_person_id, removed_name, removed_record, kept_before, choices, merged_by, merged_by_name)
       VALUES (?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?)`,
      [
        pair.kept,
        pair.other,
        fullName(other),
        JSON.stringify(removedRecord),
        JSON.stringify(keptBefore),
        JSON.stringify(picks),
        user?.id ?? null,
        user?.name ?? null,
      ]
    );

    await tx.run("DELETE FROM people WHERE id = ?", [pair.other]);

    return { kept_id: pair.kept, removed_id: pair.other, merge_id: log.lastInsertRowid };
  });
}

// The merges that ended in this record, newest first, for its page.
export async function mergesInto(personId) {
  return all(
    `SELECT id, removed_person_id, removed_name, merged_by_name, merged_at
       FROM person_merges WHERE kept_person_id = ? ORDER BY merged_at DESC, id DESC`,
    [personId]
  );
}
