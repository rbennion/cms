"use client";

import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/shared/search-input";
import { useToast } from "@/components/ui/use-toast";
import { cn, formatDate } from "@/lib/utils";
import { relationshipLabel } from "@/lib/family";
import { defaultChoice, isBlank } from "@/lib/person-merge";

// Merging another record of the same person into this one (FCC057–FCC060).
// Three steps: find the other record by name, choose values side by side,
// then confirm. This record stays; the other is removed once everything on
// it has moved here. Cancel or closing at any step changes nothing.

const name = (p) => `${(p?.first_name || "").trim()} ${(p?.last_name || "").trim()}`.trim();

const ROLE_LABELS = {
  primary_leader: "primary leader",
  support_leader: "support leader",
  student: "student",
  parent: "parent",
};

function FieldValue({ field, record }) {
  const value = record[field];
  if (isBlank(value)) return <span className="text-muted-foreground">—</span>;
  if (field === "stage_id") return <span>{record.stage_name || value}</span>;
  if (field === "picture_path") {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={value} alt="" className="h-10 w-10 rounded-full object-cover" />;
  }
  return <span className="break-all">{String(value).trim()}</span>;
}

function Holdings({ holdings }) {
  const lines = [
    ["Groups", holdings.groups.map((g) => `${g.name} (${ROLE_LABELS[g.role] || g.role})`)],
    [
      "Family",
      holdings.family.map((f) => {
        const label = relationshipLabel(f.relationship);
        return `${name(f)}${label ? ` (${label.toLowerCase()})` : ""}`;
      }),
    ],
    ["Schools", holdings.schools.map((s) => s.name)],
    ["Companies", holdings.companies.map((c) => c.name)],
    ["Roles", holdings.roles.map((r) => r.name)],
  ].filter(([, items]) => items.length > 0);
  const counts = [
    holdings.certification && "a certification",
    holdings.waivers && `${holdings.waivers} waiver${holdings.waivers === 1 ? "" : "s"}`,
    holdings.notes && `${holdings.notes} note${holdings.notes === 1 ? "" : "s"}`,
    holdings.donations && `${holdings.donations} donation${holdings.donations === 1 ? "" : "s"}`,
    holdings.check_ins && `${holdings.check_ins} event check-in${holdings.check_ins === 1 ? "" : "s"}`,
  ].filter(Boolean);

  if (lines.length === 0 && counts.length === 0) {
    return <p className="text-sm text-muted-foreground">Nothing else</p>;
  }
  return (
    <ul className="space-y-1 text-sm">
      {lines.map(([label, items]) => (
        <li key={label}>
          <span className="text-muted-foreground">{label}: </span>
          {items.join(", ")}
        </li>
      ))}
      {counts.length > 0 && (
        <li>
          <span className="text-muted-foreground">Also: </span>
          {counts.join(", ")}
        </li>
      )}
    </ul>
  );
}

function ChoiceCell({ field, side, checked, onChoose, children }) {
  return (
    <td className="p-2 align-top">
      <label
        className={cn(
          "flex cursor-pointer items-start gap-2 rounded-md border p-2",
          checked ? "border-primary bg-primary/5" : "border-transparent hover:bg-muted"
        )}
      >
        <input
          type="radio"
          name={`merge-${field}`}
          className="mt-1 accent-primary"
          checked={checked}
          onChange={() => onChoose(side)}
        />
        <span className="min-w-0">{children}</span>
      </label>
    </td>
  );
}

export function MergePersonDialog({ open, onOpenChange, person, onMerged }) {
  const { toast } = useToast();
  const [step, setStep] = useState("search");
  const [search, setSearch] = useState("");
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [comparison, setComparison] = useState(null);
  const [choices, setChoices] = useState({});
  const [certChoice, setCertChoice] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setStep("search");
    setSearch("");
    setResults([]);
    setComparison(null);
    setChoices({});
    setCertChoice(null);
    setError("");
    setBusy(false);
  };

  const close = (next) => {
    if (!next) reset();
    onOpenChange(next);
  };

  useEffect(() => {
    if (!open || step !== "search") return;
    const words = search.trim();
    if (!words) {
      setResults([]);
      return;
    }
    let cancelled = false;
    setSearching(true);
    fetch(`/api/people?search=${encodeURIComponent(words)}&limit=10`)
      .then((res) => (res.ok ? res.json() : { data: [] }))
      .then((data) => {
        if (!cancelled) setResults((data.data || []).filter((p) => p.id !== person.id));
      })
      .catch(() => !cancelled && setResults([]))
      .finally(() => !cancelled && setSearching(false));
    return () => {
      cancelled = true;
    };
  }, [search, open, step, person.id]);

  const choose = async (other) => {
    setError("");
    setBusy(true);
    try {
      const res = await fetch(`/api/people/${person.id}/merge?with=${other.id}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Couldn't load the two records. Please try again.");
      // Where only one record has a value, that value is chosen to start with.
      // Where both have different values, staff must choose.
      const start = {};
      for (const key of data.differing) {
        if (!data.must_pick.includes(key)) start[key] = defaultChoice(key, data.kept, data.other);
      }
      setComparison(data);
      setChoices(start);
      setCertChoice(null);
      setStep("compare");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const merge = async () => {
    setError("");
    setBusy(true);
    try {
      const res = await fetch(`/api/people/${person.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          other_id: comparison.other.id,
          choices,
          certification: comparison.certification_pick ? certChoice : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "The merge didn't go through, and nothing was changed. Please try again.");
      }
      toast({
        title: "Merged",
        description: `${name(comparison.other)} (#${comparison.other.id}) is now part of this record.`,
      });
      close(false);
      onMerged?.();
    } catch (err) {
      setError(err.message);
      setStep("compare");
      setBusy(false);
    }
  };

  const kept = comparison?.kept;
  const other = comparison?.other;
  const missing = comparison
    ? comparison.must_pick.filter((key) => !choices[key]).length +
      (comparison.certification_pick && !certChoice ? 1 : 0)
    : 0;
  const rows = comparison
    ? comparison.fields.filter((f) => !(isBlank(kept[f.key]) && isBlank(other[f.key])))
    : [];

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className={cn(
          "max-h-[90vh] overflow-y-auto",
          step === "compare" ? "max-w-4xl" : "max-w-lg"
        )}
      >
        {step === "search" && (
          <>
            <DialogHeader>
              <DialogTitle>Merge {name(person)}</DialogTitle>
              <DialogDescription>
                Find the other record of this person. Type a name, email or phone number.
              </DialogDescription>
            </DialogHeader>
            <SearchInput placeholder="Search people..." value={search} onChange={setSearch} />
            <div className="min-h-[3rem]">
              {searching && <p className="text-sm text-muted-foreground">Searching...</p>}
              {!searching && search.trim() && results.length === 0 && (
                <p className="text-sm text-muted-foreground">No one found.</p>
              )}
              <ul className="divide-y">
                {results.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => choose(p)}
                      className="w-full rounded-md px-2 py-2 text-left hover:bg-muted disabled:opacity-50"
                    >
                      <div className="font-medium">
                        {name(p)} <span className="font-normal text-muted-foreground">#{p.id}</span>
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {[p.email, p.phone, p.roles].filter(Boolean).join(" · ") || "No email or phone"}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button variant="outline" onClick={() => close(false)}>
                Cancel
              </Button>
            </DialogFooter>
          </>
        )}

        {step === "compare" && comparison && (
          <>
            <DialogHeader>
              <DialogTitle>Merge two records of {name(kept)}</DialogTitle>
              <DialogDescription>
                The record on the left stays. Everything on the record on the right moves to it, then
                the right one is removed. Where they differ, choose the value to keep.
              </DialogDescription>
            </DialogHeader>

            <table className="w-full table-fixed text-sm">
              <thead>
                <tr className="text-left">
                  <th className="w-36 p-2 font-medium text-muted-foreground"></th>
                  <th className="p-2 font-medium">
                    This record #{kept.id} <span className="font-normal text-muted-foreground">(stays)</span>
                  </th>
                  <th className="p-2 font-medium">
                    Other record #{other.id}{" "}
                    <span className="font-normal text-muted-foreground">(removed)</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ key, label }) => {
                  const differs = comparison.differing.includes(key);
                  const needed = comparison.must_pick.includes(key) && !choices[key];
                  return (
                    <tr key={key} className={cn("border-t", differs && "bg-amber-50")}>
                      <td className="p-2 align-top text-muted-foreground">
                        {label}
                        {needed && <div className="text-xs font-medium text-amber-700">Choose one</div>}
                      </td>
                      {differs ? (
                        <>
                          <ChoiceCell
                            field={key}
                            side="kept"
                            checked={choices[key] === "kept"}
                            onChoose={(side) => setChoices({ ...choices, [key]: side })}
                          >
                            <FieldValue field={key} record={kept} />
                          </ChoiceCell>
                          <ChoiceCell
                            field={key}
                            side="other"
                            checked={choices[key] === "other"}
                            onChoose={(side) => setChoices({ ...choices, [key]: side })}
                          >
                            <FieldValue field={key} record={other} />
                          </ChoiceCell>
                        </>
                      ) : (
                        <>
                          <td className="p-2 pl-4 align-top">
                            <FieldValue field={key} record={kept} />
                          </td>
                          <td className="p-2 pl-4 align-top">
                            <FieldValue field={key} record={other} />
                          </td>
                        </>
                      )}
                    </tr>
                  );
                })}
                {comparison.certification_pick && (
                  <tr className="border-t bg-amber-50">
                    <td className="p-2 align-top text-muted-foreground">
                      Certification
                      {!certChoice && <div className="text-xs font-medium text-amber-700">Choose one</div>}
                    </td>
                    {["kept", "other"].map((side) => (
                      <ChoiceCell
                        key={side}
                        field="certification"
                        side={side}
                        checked={certChoice === side}
                        onChoose={setCertChoice}
                      >
                        Certification record, last updated{" "}
                        {formatDate(comparison[side].holdings.certification.updated_at)}
                      </ChoiceCell>
                    ))}
                  </tr>
                )}
                <tr className="border-t">
                  <td className="p-2 align-top text-muted-foreground">Also on the record</td>
                  <td className="p-2 pl-4 align-top">
                    <Holdings holdings={kept.holdings} />
                  </td>
                  <td className="p-2 pl-4 align-top">
                    <Holdings holdings={other.holdings} />
                    <p className="mt-2 text-xs text-muted-foreground">All of this moves to the record on the left.</p>
                  </td>
                </tr>
              </tbody>
            </table>

            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter className="gap-2">
              <span className="mr-auto self-center text-sm text-muted-foreground">
                {missing > 0 ? `${missing} more to choose` : ""}
              </span>
              <Button variant="outline" onClick={() => { setError(""); setStep("search"); }}>
                Back
              </Button>
              <Button variant="outline" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button variant="destructive" disabled={missing > 0} onClick={() => setStep("confirm")}>
                Merge
              </Button>
            </DialogFooter>
          </>
        )}

        {step === "confirm" && comparison && (
          <>
            <DialogHeader>
              <DialogTitle>Merge these records?</DialogTitle>
              <DialogDescription>
                {name(other)} #{other.id} will be removed, and everything on it moves to {name(kept)} #
                {kept.id}. A copy of the removed record is kept in the merge history.
              </DialogDescription>
            </DialogHeader>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <DialogFooter className="gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setStep("compare")}>
                Go back
              </Button>
              <Button variant="destructive" disabled={busy} onClick={merge}>
                {busy ? "Merging..." : "Merge"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
