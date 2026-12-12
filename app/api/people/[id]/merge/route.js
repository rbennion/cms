import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { checkPair, comparePeople, mergePeople, MergeError } from "@/lib/person-merge-server";

export const dynamic = "force-dynamic";

// Merging two records of the same person into this one (FCC057–FCC060).
// Admins only (Rick, 2026-12-11).

// GET ?with=<other id> — both records side by side, for staff to choose from.
export async function GET(request, { params }) {
  try {
    const { error } = await requireAdmin();
    if (error) return error;

    const { id } = await params;
    const otherId = new URL(request.url).searchParams.get("with");
    const pair = checkPair(id, otherId);
    if (pair.error) return NextResponse.json({ error: pair.error }, { status: 400 });

    const comparison = await comparePeople(pair.kept, pair.other);
    if (!comparison) {
      return NextResponse.json({ error: "One of these records no longer exists." }, { status: 404 });
    }
    return NextResponse.json(comparison);
  } catch (error) {
    console.error("Error comparing people:", error);
    return NextResponse.json({ error: "Couldn't load the two records. Please try again." }, { status: 500 });
  }
}

// POST { other_id, choices: { field: "kept" | "other" }, certification } —
// moves everything on the other record to this one, then removes the other.
export async function POST(request, { params }) {
  try {
    const { session, error } = await requireAdmin();
    if (error) return error;

    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const result = await mergePeople({
      keptId: id,
      otherId: body.other_id,
      choices: body.choices || {},
      certification: body.certification ?? null,
      userId: session.user?.id ?? null,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof MergeError) {
      return NextResponse.json(error.body, { status: error.status });
    }
    console.error("Error merging people:", error);
    return NextResponse.json(
      { error: "The merge didn't go through, and nothing was changed. Please try again." },
      { status: 500 }
    );
  }
}
