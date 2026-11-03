-- 156: goals appear by themselves (BR.goals-bridge). A goal the brain made
-- from the person's own words carries where it came from:
--   'onboarding:<sha1 of the lowercased title>'  from their onboarding answers
--   'fact:<assertion id>'                        from a stated_goal fact
-- Unique per person, so a re-run never inserts the same goal twice. Additive:
-- legacy rows (the backend's createGoal) keep NULL and are not indexed.
ALTER TABLE goals ADD COLUMN IF NOT EXISTS origin_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_goals_user_origin_key
  ON goals(user_id, origin_key) WHERE origin_key IS NOT NULL;
