-- 016-person-merges.sql
-- One row each time two records of the same person are merged into one
-- (FCC060). The removed record is gone from people afterwards, so this keeps a
-- full copy of it and of everything that pointed at it, plus the kept
-- record's values from before the merge. With those, a wrong merge can be
-- traced and the removed person rebuilt by hand.

CREATE TABLE IF NOT EXISTS person_merges (
  id SERIAL PRIMARY KEY,
  kept_person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
  removed_person_id INTEGER NOT NULL,
  removed_name TEXT NOT NULL,
  removed_record JSONB NOT NULL,
  kept_before JSONB NOT NULL,
  choices JSONB NOT NULL,
  merged_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  merged_by_name TEXT,
  merged_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_person_merges_kept ON person_merges(kept_person_id);
