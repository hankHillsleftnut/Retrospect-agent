-- ============================================================================
-- 166: the brain's background jobs (performance audit part 1, batch P1; F335).
--
--   1. job_leases + try/renew/release_job_lease   C5 (B204): one instance runs a
--      cron tick, or one person's onboarding step, at a time. A row with an
--      expiry, not pg_try_advisory_lock: the service reaches Postgres through
--      PostgREST, where every call is its own pooled transaction, so a session
--      lock cannot be held from one call to the next.
--   2. people_with_material_since                 C2 (B201): who has new
--      material, as DISTINCT people, paged by id. The old read fetched one row
--      per item and PostgREST cut it at 1,000 rows, so people were skipped.
--   3. mark_dead_lettered_connections             C1 (B200): a dead-lettered
--      sync marks its source `error` ONCE. Before, every dead letter ever was
--      re-applied every 15 minutes, so a reconnected source went back to
--      `error` for good. Dead letters already there are stamped as handled.
--   4. spend_since                                C15: the spend guard's three
--      sums in one call instead of paging every row to the service.
--   5. onboarding_settled                         C11: the people the minute
--      tick has nothing left to do for, in one call instead of 13 per person.
--   6. material_arrivals back-off                  C10 (review of #175): a person
--      whose reading failed waits before the next try (2, 4, 8 ... 60 minutes)
--      instead of going straight back to the head of the queue every minute.
--
-- Idempotent: safe to run twice. Adds one small table, one partial index, two
-- columns on material_arrivals and functions; changes no existing column and
-- deletes nothing. The one data write stamps integration_jobs.metadata on rows
-- already dead-lettered. claim_material_arrivals and finish_material_arrival
-- (132) are replaced with the same signatures, so the previous brain runs
-- against them unchanged.
-- Files only; never applied by an agent.
--
-- Rollback (deploy the previous brain first): DROP FUNCTION try_job_lease(TEXT, TEXT, INTEGER),
-- renew_job_lease(TEXT, TEXT, INTEGER), release_job_lease(TEXT, TEXT),
-- people_with_material_since(TIMESTAMPTZ, UUID, INTEGER, TEXT, TIMESTAMPTZ), mark_dead_lettered_connections(),
-- spend_since(UUID, TIMESTAMPTZ), onboarding_settled(UUID[]); DROP TABLE job_leases;
-- DROP INDEX idx_integration_jobs_dead_unmarked; re-run 132's two functions and
-- ALTER TABLE material_arrivals DROP COLUMN failures, DROP COLUMN next_attempt_at.
-- The brain runs without any of them (each caller falls back), so the order of
-- code and SQL does not matter.
-- ============================================================================

SET lock_timeout = '3s';

-- ── 1. Leases ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS job_leases (
  job         TEXT PRIMARY KEY,
  holder      TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);

ALTER TABLE job_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON job_leases FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON job_leases TO service_role;

-- Take the lease if nobody holds it, or the holder's time ran out (it died).
-- True when taken. Never extends a live lease, the caller's own included.
CREATE OR REPLACE FUNCTION try_job_lease(p_job TEXT, p_holder TEXT, p_ttl_seconds INTEGER DEFAULT 180)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  taken INTEGER;
BEGIN
  INSERT INTO job_leases AS l (job, holder, acquired_at, expires_at)
  VALUES (p_job, p_holder, now(), now() + make_interval(secs => GREATEST(1, p_ttl_seconds)))
  ON CONFLICT (job) DO UPDATE
    SET holder = EXCLUDED.holder, acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at
    WHERE l.expires_at <= now();
  GET DIAGNOSTICS taken = ROW_COUNT;
  RETURN taken = 1;
END;
$$;

-- Still working: push the expiry out. False when the lease is no longer this holder's.
CREATE OR REPLACE FUNCTION renew_job_lease(p_job TEXT, p_holder TEXT, p_ttl_seconds INTEGER DEFAULT 180)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  kept INTEGER;
BEGIN
  UPDATE job_leases SET expires_at = now() + make_interval(secs => GREATEST(1, p_ttl_seconds))
  WHERE job = p_job AND holder = p_holder;
  GET DIAGNOSTICS kept = ROW_COUNT;
  RETURN kept = 1;
END;
$$;

-- Done: the row goes, so per-person leases do not pile up.
CREATE OR REPLACE FUNCTION release_job_lease(p_job TEXT, p_holder TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  gone INTEGER;
BEGIN
  DELETE FROM job_leases WHERE job = p_job AND holder = p_holder;
  GET DIAGNOSTICS gone = ROW_COUNT;
  RETURN gone = 1;
END;
$$;

REVOKE ALL ON FUNCTION try_job_lease(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION renew_job_lease(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION release_job_lease(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION try_job_lease(TEXT, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION renew_job_lease(TEXT, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION release_job_lease(TEXT, TEXT) TO service_role;

-- ── 2. Who has new material ─────────────────────────────────────────────────

-- DISTINCT people with raw_content created since p_since (and before p_before,
-- when given: the weekly catch-up asks who was due at the week's start), in id
-- order, after p_after (keyset paging: the caller passes the last id it got).
-- p_limit is capped at 1,000, PostgREST's own ceiling, so a page is never cut silently.
-- Drops the four-argument form if this unapplied file was replayed locally before p_before existed.
DROP FUNCTION IF EXISTS people_with_material_since(TIMESTAMPTZ, UUID, INTEGER, TEXT);

CREATE OR REPLACE FUNCTION people_with_material_since(
  p_since TIMESTAMPTZ,
  p_after UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 1000,
  p_content_type TEXT DEFAULT NULL,
  p_before TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (user_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT r.user_id
  FROM raw_content r
  WHERE r.created_at >= p_since
    AND (p_before IS NULL OR r.created_at < p_before)
    AND r.user_id IS NOT NULL
    AND (p_after IS NULL OR r.user_id > p_after)
    AND (p_content_type IS NULL OR r.content_type = p_content_type)
  ORDER BY r.user_id
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 1000), 1000));
$$;

REVOKE ALL ON FUNCTION people_with_material_since(TIMESTAMPTZ, UUID, INTEGER, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION people_with_material_since(TIMESTAMPTZ, UUID, INTEGER, TEXT, TIMESTAMPTZ) TO service_role;

-- ── 3. Dead letters mark a source once ──────────────────────────────────────

-- Every dead letter that exists today has already been applied to its source,
-- many times over. Stamp them, so the new function starts from a clean slate
-- and a source reconnected before this ran is not marked again.
UPDATE integration_jobs
SET metadata = metadata || jsonb_build_object('connection_marked_at', now(), 'connection_marked_by', 'migration_166')
WHERE status = 'dead_letter' AND NOT (metadata ? 'connection_marked_at');

-- The scheduler's read, every 15 minutes: only dead letters not yet handled.
CREATE INDEX IF NOT EXISTS idx_integration_jobs_dead_unmarked
  ON integration_jobs (connection_id)
  WHERE status = 'dead_letter' AND NOT (metadata ? 'connection_marked_at');

-- Each dead-lettered job is looked at once (it is stamped here, whatever its
-- kind). Its source becomes `error` only when the job was a read of the source
-- (a first read or a sync; not a daily check, a phone batch, an import or a
-- delete), the source has not been read successfully since the job died, and
-- the source was not stopped by the person. Returns the sources it marked.
CREATE OR REPLACE FUNCTION mark_dead_lettered_connections()
RETURNS TABLE (connection_id UUID)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH fresh AS (
    UPDATE integration_jobs j
    SET metadata = j.metadata || jsonb_build_object('connection_marked_at', now())
    WHERE j.status = 'dead_letter' AND NOT (j.metadata ? 'connection_marked_at')
    RETURNING j.connection_id, j.job_type, COALESCE(j.dead_lettered_at, j.last_error_at, j.updated_at) AS died_at
  ), broken AS (
    SELECT DISTINCT f.connection_id
    FROM fresh f
    LEFT JOIN integration_sync_states s ON s.connection_id = f.connection_id
    WHERE f.job_type IN ('initial_backfill', 'oauth_sync', 'incremental_sync')
      AND (s.last_success_at IS NULL OR s.last_success_at < f.died_at)
  )
  UPDATE integration_connections c
  SET status = 'error'
  FROM broken b
  WHERE c.id = b.connection_id AND c.status <> 'disconnected'
  RETURNING c.id;
$$;

REVOKE ALL ON FUNCTION mark_dead_lettered_connections() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION mark_dead_lettered_connections() TO service_role;

-- ── 4. Spend in a window ────────────────────────────────────────────────────

-- One row per source and kind. p_user NULL sums everyone (the staging cap).
-- A trace whose cost is missing or not a number counts as 0, as the service did.
CREATE OR REPLACE FUNCTION spend_since(p_user UUID, p_since TIMESTAMPTZ)
RETURNS TABLE (source TEXT, kind TEXT, usd NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT 'trace'::TEXT, t.kind::TEXT,
         COALESCE(SUM(CASE
           WHEN jsonb_typeof(t.cost_breakdown -> 'est_usd') = 'number' THEN (t.cost_breakdown ->> 'est_usd')::NUMERIC
           WHEN jsonb_typeof(t.cost_breakdown -> 'est_usd') = 'string'
                AND (t.cost_breakdown ->> 'est_usd') ~ '^[0-9]+(\.[0-9]+)?$' THEN (t.cost_breakdown ->> 'est_usd')::NUMERIC
           ELSE 0 END), 0)
  FROM pipeline_run_traces t
  WHERE t.started_at >= p_since AND (p_user IS NULL OR t.user_id = p_user)
  GROUP BY t.kind
  UNION ALL
  SELECT 'research'::TEXT, 'research'::TEXT, COALESCE(SUM(q.cost_usd), 0)
  FROM question_research_log q
  WHERE q.researched_at >= p_since AND (p_user IS NULL OR q.user_id = p_user)
  HAVING COUNT(*) > 0
  UNION ALL
  SELECT 'ledger'::TEXT, l.kind::TEXT, COALESCE(SUM(l.usd), 0)
  FROM spend_ledger l
  WHERE l.at >= p_since AND (p_user IS NULL OR l.user_id = p_user)
  GROUP BY l.kind;
$$;

REVOKE ALL ON FUNCTION spend_since(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION spend_since(UUID, TIMESTAMPTZ) TO service_role;

-- ── 5. People the onboarding tick is finished with ──────────────────────────

-- Of p_users, those for whom the tick can only answer "nothing to do": the
-- first pass was tried (or answers exist), AND a ready episode exists or the
-- first episode ended quiet with nothing arriving since. The same rules as
-- stageFor() in src/onboarding/pipeline.ts; anyone it is unsure of is left out
-- and stepped the long way.
CREATE OR REPLACE FUNCTION onboarding_settled(p_users UUID[])
RETURNS TABLE (user_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.id
  FROM unnest(p_users) AS u(id)
  WHERE (EXISTS (SELECT 1 FROM question_answers q WHERE q.user_id = u.id)
         OR EXISTS (SELECT 1 FROM spend_ledger l WHERE l.user_id = u.id AND l.kind = 'first_pass'))
    AND (EXISTS (SELECT 1 FROM podcast_episodes e WHERE e.user_id = u.id AND e.status = 'ready')
         OR EXISTS (
           SELECT 1 FROM spend_ledger l
           WHERE l.user_id = u.id AND l.kind = 'first_episode_try' AND l.model IN ('quiet_week', 'nothing_safe_to_say')
             AND NOT EXISTS (SELECT 1 FROM raw_content r WHERE r.user_id = u.id AND r.created_at > l.at)));
$$;

REVOKE ALL ON FUNCTION onboarding_settled(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION onboarding_settled(UUID[]) TO service_role;

-- ── 6. A failed reading waits before it is tried again ──────────────────────

ALTER TABLE material_arrivals
  ADD COLUMN IF NOT EXISTS failures INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

-- As 132, plus: someone whose last reading failed is not claimed before next_attempt_at.
CREATE OR REPLACE FUNCTION claim_material_arrivals(p_quiet INTERVAL, p_max_wait INTERVAL, p_lease INTERVAL, p_limit INTEGER DEFAULT 20)
RETURNS TABLE (user_id UUID, claimed_at TIMESTAMPTZ, arrivals INTEGER)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE material_arrivals m SET claimed_at = now()
  WHERE m.user_id IN (
    SELECT a.user_id FROM material_arrivals a
    WHERE (a.claimed_at IS NULL OR a.claimed_at < now() - p_lease)
      AND (a.next_attempt_at IS NULL OR a.next_attempt_at <= now())
      AND (a.last_arrival_at <= now() - p_quiet OR a.first_pending_at <= now() - p_max_wait)
    ORDER BY a.first_pending_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED)
  RETURNING m.user_id, m.claimed_at, m.arrivals;
$$;

-- As 132, plus: a failure sets the wait (2 minutes, doubling, at most an hour);
-- a success clears it.
CREATE OR REPLACE FUNCTION finish_material_arrival(p_user UUID, p_claimed_at TIMESTAMPTZ, p_succeeded BOOLEAN)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_succeeded THEN
    DELETE FROM material_arrivals WHERE user_id = p_user AND claimed_at = p_claimed_at AND last_arrival_at < p_claimed_at;
    IF FOUND THEN RETURN 'done'; END IF;
    UPDATE material_arrivals SET claimed_at = NULL, first_pending_at = p_claimed_at, arrivals = 0, failures = 0, next_attempt_at = NULL
      WHERE user_id = p_user AND claimed_at = p_claimed_at;
    RETURN 'more_arrived';
  END IF;
  UPDATE material_arrivals
    SET claimed_at = NULL,
        failures = failures + 1,
        next_attempt_at = now() + LEAST(INTERVAL '60 minutes', INTERVAL '1 minute' * power(2, LEAST(failures + 1, 10)))
    WHERE user_id = p_user AND claimed_at = p_claimed_at;
  RETURN 'released';
END;
$$;

REVOKE ALL ON FUNCTION claim_material_arrivals(INTERVAL, INTERVAL, INTERVAL, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION finish_material_arrival(UUID, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_material_arrivals(INTERVAL, INTERVAL, INTERVAL, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION finish_material_arrival(UUID, TIMESTAMPTZ, BOOLEAN) TO service_role;
