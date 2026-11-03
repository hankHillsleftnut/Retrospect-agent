-- ============================================================================
-- 158: goal_reads (BR.goal-read)
--
-- Goal: once a day, one strong model reads each goal's evidence and the reply
-- is kept, versioned, for the check bite (BR.goal-read.check) to vet.
--
-- Why: nothing stored a reading of "said vs did" per goal. Rows here are
-- written once and never updated or deleted by this code (the check bite fills
-- `checked`/`checked_at` later); `version` is the previous max for the goal + 1
-- so changes over time stay readable. BR.forget's ON DELETE CASCADE covers a
-- person. input_tokens/output_tokens are the whole run's (one model call reads
-- all of a person's goals), repeated on each of that run's rows.
-- Additive. Off by default: the job step is a no-op without ENABLE_GOAL_READ.
-- ============================================================================

CREATE TABLE IF NOT EXISTS goal_reads (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_id       UUID NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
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

CREATE INDEX IF NOT EXISTS idx_goal_reads_user_read_at ON goal_reads (user_id, read_at);

ALTER TABLE goal_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON goal_reads FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON goal_reads TO service_role;
