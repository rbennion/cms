import { NextResponse } from "next/server";
import { get, run, all } from "@/lib/db";
import { attachBgExpiry } from "@/lib/certifications-server";
import { requireAuth } from "@/lib/api-auth";
import { FAMILY_MEMBERS_SQL, linkFamily, unlinkFamily } from "@/lib/family";
import { findEmailOwner, sameEmail, emailTakenConflict } from "@/lib/people-server";
import { mergesInto } from "@/lib/person-merge-server";

export const dynamic = 'force-dynamic'

export async function GET(request, { params }) {
  try {
    const { session, error } = await requireAuth()
    if (error) return error

    const { id } = await params;

    const person = await get(
      `
      SELECT p.*, es.name as stage_name
      FROM people p
      LEFT JOIN engagement_stages es ON p.stage_id = es.id
      WHERE p.id = ?
    `,
      [id]
    );

    if (!person) {
      return NextResponse.json({ error: "Person not found" }, { status: 404 });
    }

    // Get associated companies
    const companies = await all(
      `
      SELECT c.*, pc.is_primary
      FROM companies c
      JOIN person_companies pc ON c.id = pc.company_id
      WHERE pc.person_id = ?
      ORDER BY pc.is_primary DESC, c.name
    `,
      [id]
    );

    // Get associated roles
    const roles = await all(
      `
      SELECT r.*
      FROM roles r
      JOIN person_roles pr ON r.id = pr.role_id
      WHERE pr.person_id = ?
      ORDER BY r.sort_order, r.name
    `,
      [id]
    );

    // Get associated schools
    const schools = await all(
      `
      SELECT s.*
      FROM schools s
      JOIN person_schools ps ON s.id = ps.school_id
      WHERE ps.person_id = ?
    `,
      [id]
    );

    // Get engagement stage
    let stage = null;
    if (person.stage_id) {
      stage = await get("SELECT * FROM engagement_stages WHERE id = ?", [
        person.stage_id,
      ]);
    }

    // Get certification
    const certification = await attachBgExpiry(
      await get("SELECT * FROM certifications WHERE person_id = ?", [id])
    );

    // Get group memberships across all four roles
    const groups = await all(
      `SELECT g.id, g.name, g.year, 'primary_leader' AS role
         FROM groups g WHERE g.primary_leader_id = ?
       UNION ALL
       SELECT g.id, g.name, g.year, 'support_leader'
         FROM groups g JOIN group_leaders gl ON gl.group_id = g.id WHERE gl.person_id = ?
       UNION ALL
       SELECT g.id, g.name, g.year, 'student'
         FROM groups g JOIN group_students gs ON gs.group_id = g.id WHERE gs.person_id = ?
       UNION ALL
       SELECT g.id, g.name, g.year, 'parent'
         FROM groups g JOIN group_parents gp ON gp.group_id = g.id WHERE gp.person_id = ?
       ORDER BY name, role`,
      [id, id, id, id]
    );

    // Get recent donations
    const donations = await all(
      `
      SELECT * FROM donations
      WHERE person_id = ?
      ORDER BY date DESC
      LIMIT 10
    `,
      [id]
    );

    // Get notes
    const notes = await all(
      `
      SELECT * FROM notes
      WHERE entity_type = 'person' AND entity_id = ?
      ORDER BY date DESC
    `,
      [id]
    );

    // Get family members (bidirectional relationship)
    const family_members = await all(FAMILY_MEMBERS_SQL, [id, id, id, id])

    // Other records of this person that were merged into this one
    const merges = await mergesInto(id)

    return NextResponse.json({
      ...person,
      companies,
      roles,
      stage,
      schools,
      certification,
      groups,
      donations,
      notes,
      family_members,
      merges,
    });
  } catch (error) {
    console.error("Error fetching person:", error);
    return NextResponse.json(
      { error: "Failed to fetch person" },
      { status: 500 }
    );
  }
}

export async function PUT(request, { params }) {
  try {
    const { session, error } = await requireAuth()
    if (error) return error

    const { id } = await params;
    const body = await request.json();
    const {
      first_name,
      middle_name,
      last_name,
      email,
      guardian_email,
      phone,
      title,
      address,
      city,
      state,
      zip,
      instagram_handle,
      facebook_handle,
      stage_id,
      company_ids,
      role_ids,
      school_ids,
      family_member_ids,
    } = body;

    const existing = await get("SELECT * FROM people WHERE id = ?", [id]);
    if (!existing) {
      return NextResponse.json({ error: "Person not found" }, { status: 404 });
    }

    // Only validate name fields if they are being updated
    const hasPersonFields =
      first_name !== undefined ||
      last_name !== undefined ||
      middle_name !== undefined ||
      email !== undefined ||
      guardian_email !== undefined ||
      phone !== undefined ||
      title !== undefined ||
      address !== undefined ||
      city !== undefined ||
      state !== undefined ||
      zip !== undefined ||
      instagram_handle !== undefined ||
      facebook_handle !== undefined ||
      stage_id !== undefined;

    if (hasPersonFields) {
      // Use existing values as defaults for partial updates
      const updatedFirstName =
        first_name !== undefined ? first_name : existing.first_name;
      const updatedLastName =
        last_name !== undefined ? last_name : existing.last_name;

      if (!updatedFirstName?.trim() || !updatedLastName?.trim()) {
        return NextResponse.json(
          { error: "First and last name are required" },
          { status: 400 }
        );
      }

      // Only a changed email is checked, so records that already share an
      // email from before this rule can still be edited.
      if (email !== undefined && !sameEmail(email, existing.email)) {
        const owner = await findEmailOwner(email, id);
        if (owner) {
          return NextResponse.json(emailTakenConflict(owner), { status: 409 });
        }
      }

      await run(
        `UPDATE people SET
          first_name = ?, middle_name = ?, last_name = ?, email = ?, guardian_email = ?, phone = ?,
          title = ?, address = ?, city = ?, state = ?, zip = ?,
          instagram_handle = ?, facebook_handle = ?,
          stage_id = ?,
          updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [
          updatedFirstName,
          middle_name !== undefined
            ? middle_name || null
            : existing.middle_name,
          updatedLastName,
          email !== undefined ? email || null : existing.email,
          guardian_email !== undefined ? guardian_email || null : existing.guardian_email,
          phone !== undefined ? phone || null : existing.phone,
          title !== undefined ? title || null : existing.title,
          address !== undefined ? address || null : existing.address,
          city !== undefined ? city || null : existing.city,
          state !== undefined ? state || null : existing.state,
          zip !== undefined ? zip || null : existing.zip,
          instagram_handle !== undefined ? instagram_handle || null : existing.instagram_handle,
          facebook_handle !== undefined ? facebook_handle || null : existing.facebook_handle,
          stage_id !== undefined ? stage_id || null : existing.stage_id,
          id,
        ]
      );
    }

    // Update company associations
    if (company_ids !== undefined) {
      await run("DELETE FROM person_companies WHERE person_id = ?", [id]);
      if (company_ids.length > 0) {
        for (let i = 0; i < company_ids.length; i++) {
          await run(
            "INSERT INTO person_companies (person_id, company_id, is_primary) VALUES (?, ?, ?)",
            [id, company_ids[i], i === 0 ? 1 : 0]
          );
        }
      }
    }

    // Update role associations
    if (role_ids !== undefined) {
      await run("DELETE FROM person_roles WHERE person_id = ?", [id]);
      if (role_ids.length > 0) {
        for (const roleId of role_ids) {
          await run(
            "INSERT INTO person_roles (person_id, role_id) VALUES (?, ?)",
            [id, roleId]
          );
        }
      }
    }

    // Update school associations
    if (school_ids !== undefined) {
      await run("DELETE FROM person_schools WHERE person_id = ?", [id]);
      if (school_ids.length > 0) {
        for (const schoolId of school_ids) {
          await run(
            "INSERT INTO person_schools (person_id, school_id) VALUES (?, ?)",
            [id, schoolId]
          );
        }
      }
    }

    // Update family relationships
    if (family_member_ids !== undefined) {
      // Keep links that are still listed (and their labels), drop the rest,
      // add any new ones unlabeled. Labeled links are made via /family.
      const wanted = new Set(family_member_ids.map((m) => parseInt(m, 10)).filter((m) => m !== parseInt(id, 10)));
      const current = await all(FAMILY_MEMBERS_SQL, [id, id, id, id]);
      for (const member of current) {
        if (!wanted.has(member.id)) await unlinkFamily(run, id, member.id);
      }
      for (const memberId of wanted) {
        if (!current.some((m) => m.id === memberId)) await linkFamily(run, get, id, memberId, null);
      }
    }

    const person = await get("SELECT * FROM people WHERE id = ?", [id]);

    return NextResponse.json(person);
  } catch (error) {
    console.error("Error updating person:", error);
    return NextResponse.json(
      { error: "Failed to update person" },
      { status: 500 }
    );
  }
}

export async function DELETE(request, { params }) {
  try {
    const { session, error } = await requireAuth()
    if (error) return error

    const { id } = await params;

    const existing = await get("SELECT * FROM people WHERE id = ?", [id]);
    if (!existing) {
      return NextResponse.json({ error: "Person not found" }, { status: 404 });
    }

    // Notes hang off a record by type and id rather than by a database
    // relationship, so nothing removes them automatically. Deleting both in one
    // statement keeps a person's notes from outliving the person — they can
    // hold personal detail, including about minors.
    await run(
      `WITH removed AS (
         DELETE FROM people WHERE id = ? RETURNING id
       )
       DELETE FROM notes
       WHERE entity_type = 'person' AND entity_id IN (SELECT id FROM removed)`,
      [id]
    );

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting person:", error);
    return NextResponse.json(
      { error: "Failed to delete person" },
      { status: 500 }
    );
  }
}
