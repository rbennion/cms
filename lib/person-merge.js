// Merging two records of the same person into one (FCC057–FCC060). The rules
// here are shared by the merge window and the server, so what staff see is
// what the merge does.
//
// The record whose page the merge starts from is kept; the other is removed
// once everything on it has moved over.

// The fields shown side by side, in order. Where the two records differ,
// staff choose which value the merged person keeps.
export const MERGE_FIELDS = [
  { key: "first_name", label: "First name" },
  { key: "middle_name", label: "Middle name" },
  { key: "last_name", label: "Last name" },
  { key: "email", label: "Email" },
  { key: "guardian_email", label: "Guardian email" },
  { key: "phone", label: "Phone" },
  { key: "title", label: "Title" },
  { key: "address", label: "Address" },
  { key: "city", label: "City" },
  { key: "state", label: "State" },
  { key: "zip", label: "Zip" },
  { key: "instagram_handle", label: "Instagram" },
  { key: "facebook_handle", label: "Facebook" },
  { key: "stage_id", label: "Engagement stage" },
  { key: "picture_path", label: "Picture" },
];

export const MERGE_FIELD_KEYS = MERGE_FIELDS.map((f) => f.key);

export function isBlank(value) {
  return value === null || value === undefined || String(value).trim() === "";
}

// Two values are the same when they read the same: phone numbers by their
// digits, emails ignoring capitals, everything else ignoring surrounding
// spaces. Names keep their capitals, so "josh" and "Josh" are a choice.
export function sameValue(key, a, b) {
  if (isBlank(a) && isBlank(b)) return true;
  if (isBlank(a) || isBlank(b)) return false;
  if (key === "phone") {
    return String(a).replace(/\D/g, "") === String(b).replace(/\D/g, "");
  }
  if (key === "email" || key === "guardian_email") {
    return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  }
  return String(a).trim() === String(b).trim();
}

// Both records have a value and the values differ: staff must pick one.
export function needsPick(key, kept, other) {
  return !isBlank(kept[key]) && !isBlank(other[key]) && !sameValue(key, kept[key], other[key]);
}

// The side a field takes when staff made no pick: the kept record's value,
// unless it is blank and the other record has one.
export function defaultChoice(key, kept, other) {
  return isBlank(kept[key]) && !isBlank(other[key]) ? "other" : "kept";
}

// Every field that differs between the two records, in display order.
export function differingFields(kept, other) {
  return MERGE_FIELD_KEYS.filter((key) => !sameValue(key, kept[key], other[key]));
}
