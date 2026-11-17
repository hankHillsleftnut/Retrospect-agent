-- ============================================================================
-- 168: goal_suggestions (SHA-108; F391, "Suggest, you confirm")
--
-- Goal: what a connector brought in (Gmail, Google Docs, Calendar, any other
-- record) may only PROPOSE a goal, marked as a guess with its source. Nothing
-- counts as the person's goal without their yes.
--
-- Why a table of its own and not a new goals.status: every reader of `goals`
-- (the goal read, the episode, the planner, the app's goal list) treats a row
-- there as a goal the person has. A suggestion kept in its own table cannot be
-- mistaken for one by any of them, today or later.
--
-- Rows are written by the brain's goals bridge (src/goals/bridge.ts, Feed B):
-- one per stated_goal fact that was not said or typed to Retrospect, keyed
-- 'fact:<assertion id>' (the same key a goal made from that fact carries), so
-- a re-run never suggests the same thing twice. The app shows status
-- 'suggested' rows as guesses ("a guess from your email"); the person's yes
-- sets status 'accepted' (the bridge then makes the goal row and fills
-- goal_id), their no sets 'dismissed' (never suggested again). The bridge sets
-- 'withdrawn' when the fact behind an open suggestion is gone or superseded.
--
-- Forget: the row carries words from the person's mail or documents, so it
-- goes when the fact (assertion_id) goes, and with the person (both cascade).
-- When the item it was read from (source_raw_content_id) goes, an open,
-- dismissed or withdrawn suggestion goes with it; an ACCEPTED one keeps the
-- person's yes and loses only the link to the item (review L1: the fact may
-- still rest on another item, and a lost yes would set the goal aside and ask
-- again). The foreign key nulls the link and a trigger deletes every row that
-- is not accepted.
--
-- Status changes are guarded in the database (review L3): only
-- suggested -> accepted | dismissed | withdrawn, always with decided_at.
--
-- Additive and idempotent: one new table, four indexes, two triggers on it;
-- changes no existing
-- table, column or row. The brain runs without it (the bridge then makes no
-- suggestions and still keeps connector facts out of `goals`), so the order of
-- code and SQL does not matter.
-- Files only; never applied by an agent.
--
-- Rollback: DROP TABLE goal_suggestions; DROP FUNCTION goal_suggestions_drop_unaccepted(), goal_suggestions_guard_status();
-- ============================================================================

CREATE TABLE IF NOT EXISTS goal_suggestions (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id               UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title                 TEXT NOT NULL,
  -- Always true. Carried on the row so anything that reads it, joined or exported, still says "a guess".
  suggested             BOOLEAN NOT NULL DEFAULT true CHECK (suggested),
  -- Where the guess came from: the content type of the item (gmail, google_docs, google_calendar, ...).
  source                TEXT NOT NULL,
  -- The words shown beside it: "a guess from your email".
  source_label          TEXT NOT NULL,
  -- 'fact:<assertion id>'. Unique per person.
  origin_key            TEXT NOT NULL,
  assertion_id          UUID REFERENCES assertions(id) ON DELETE CASCADE,
  source_raw_content_id UUID REFERENCES raw_content(id) ON DELETE SET NULL,
  status                TEXT NOT NULL DEFAULT 'suggested'
                        CHECK (status IN ('suggested', 'accepted', 'dismissed', 'withdrawn')),
  -- When the person said yes or no (or the bridge withdrew it).
  decided_at            TIMESTAMPTZ,
  -- The goal row made after a yes.
  goal_id               UUID REFERENCES goals(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, origin_key)
);

CREATE INDEX IF NOT EXISTS idx_goal_suggestions_user_status ON goal_suggestions (user_id, status);
CREATE INDEX IF NOT EXISTS idx_goal_suggestions_assertion ON goal_suggestions (assertion_id);
-- Every raw_content delete (forget_entry, a whole mailbox on disconnect) and every goal delete looks up its
-- rows here through these two foreign keys (review L2).
CREATE INDEX IF NOT EXISTS idx_goal_suggestions_source ON goal_suggestions (source_raw_content_id);
CREATE INDEX IF NOT EXISTS idx_goal_suggestions_goal ON goal_suggestions (goal_id);

-- The item a suggestion was read from was forgotten: only an accepted row stays (its yes, without the link).
CREATE OR REPLACE FUNCTION goal_suggestions_drop_unaccepted() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.source_raw_content_id IS NULL AND OLD.source_raw_content_id IS NOT NULL AND NEW.status <> 'accepted' THEN
    DELETE FROM goal_suggestions WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS goal_suggestions_drop_unaccepted ON goal_suggestions;
CREATE TRIGGER goal_suggestions_drop_unaccepted AFTER UPDATE OF source_raw_content_id ON goal_suggestions
  FOR EACH ROW EXECUTE FUNCTION goal_suggestions_drop_unaccepted();

-- A decision is made once, from an open suggestion, and says when.
CREATE OR REPLACE FUNCTION goal_suggestions_guard_status() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF OLD.status <> 'suggested' OR NEW.status NOT IN ('accepted', 'dismissed', 'withdrawn') THEN
    RAISE EXCEPTION 'goal_suggestions: % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF NEW.decided_at IS NULL THEN
    RAISE EXCEPTION 'goal_suggestions: a decision needs decided_at' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS goal_suggestions_guard_status ON goal_suggestions;
CREATE TRIGGER goal_suggestions_guard_status BEFORE UPDATE ON goal_suggestions
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION goal_suggestions_guard_status();

COMMENT ON TABLE goal_suggestions IS
  'Goals a connector proposed (F391). A guess with its source; never a goal until status = accepted. Written by src/goals/bridge.ts.';

ALTER TABLE goal_suggestions ENABLE ROW LEVEL SECURITY;
-- Only the services reach it (the brain writes, the app's API reads and records the yes or no). No policy for
-- anon or authenticated: a client never reads or writes a suggestion directly. Rows are never deleted by a
-- service: they go only by the cascades and the trigger above.
REVOKE ALL ON goal_suggestions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON goal_suggestions TO service_role;
GRANT UPDATE (status, decided_at, goal_id) ON goal_suggestions TO service_role;
