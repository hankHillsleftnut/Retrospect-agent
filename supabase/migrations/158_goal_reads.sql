-- ============================================================================
-- 158: goal_reads (BR.goal-read)
--
-- Goal: once a day, one strong model reads one PERSON's evidence (goals v1
-- re-cut) and the reply (four cited lines) is kept, versioned, for the check
-- bite (BR.goal-read.check) to vet.
--
-- Why: rows are written once and never updated or deleted by this code (the
-- check bite fills `checked`/`checked_at` later). A v1 row has NO goal_id
-- (nullable); `version` is the previous max for that person + 1, unique per
-- person while goal_id IS NULL. Per-goal reads (a non-null goal_id) come later
-- and are unique per goal. BR.forget's ON DELETE CASCADE covers a person.
-- Additive. Off by default: the job step is a no-op without ENABLE_GOAL_READ.
-- ============================================================================

CREATE TABLE IF NOT EXISTS goal_reads (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_id       UUID REFERENCES goals(id) ON DELETE CASCADE,
  version       INTEGER NOT NULL CHECK (version >= 1),
  run_key       TEXT NOT NULL,
  read_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  model         TEXT NOT NULL,
  evidence_ids  JSONB NOT NULL DEFAULT '[]',
  read          JSONB NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  checked       JSONB,
  checked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (goal_id, version)
);

-- v1: one read series per person (NULLs are distinct in the UNIQUE above, so this enforces it).
CREATE UNIQUE INDEX IF NOT EXISTS uq_goal_reads_person_version ON goal_reads (user_id, version) WHERE goal_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_goal_reads_user_read_at ON goal_reads (user_id, read_at);

ALTER TABLE goal_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON goal_reads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON goal_reads TO service_role;
