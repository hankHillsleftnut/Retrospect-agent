-- 163: ingest_integration_source_item runs for service_role only (security sweep 15 Nov, V2).
--
-- The function is SECURITY DEFINER and takes a caller-supplied p_user_id (106, redefined in 109). Postgres
-- grants EXECUTE on a new function to PUBLIC, and no migration took it back, so anyone holding the Supabase
-- anon key could write source items into any account. Only the brain calls it, as service_role
-- (src/pipelines/integration-sync.ts).
--
-- Every overload is covered (106 dropped an older 18-argument one; this catches any left behind), and the
-- search_path is pinned with pg_temp last so a temporary object can't shadow a table the function reads.
--
-- Additive and idempotent: changes no row and no function body. Safe to apply before or after deploying
-- the brain. NOT APPLIED: the founder applies it (see pipeline/migrations.md), then checks in production:
--   SELECT has_function_privilege('anon', p.oid, 'EXECUTE'), has_function_privilege('authenticated', p.oid, 'EXECUTE')
--   FROM pg_proc p WHERE p.proname = 'ingest_integration_source_item';   -- both false
--
-- Rollback (only if the brain's ingest breaks, which it should not: it is service_role). The one signature
-- (109's), runnable as is; it restores the old grant to everyone, so only do it to unblock ingest:
--   GRANT EXECUTE ON FUNCTION public.ingest_integration_source_item(
--       UUID, TEXT, TEXT, UUID, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB,
--       TIMESTAMPTZ, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, JSONB
--   ) TO PUBLIC, anon, authenticated;
--   ALTER FUNCTION public.ingest_integration_source_item(
--       UUID, TEXT, TEXT, UUID, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT, JSONB,
--       TIMESTAMPTZ, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT, TEXT, JSONB
--   ) SET search_path = public;

DO $$
DECLARE
    f regprocedure;
BEGIN
    FOR f IN
        SELECT p.oid::regprocedure
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.proname = 'ingest_integration_source_item' AND n.nspname = 'public'
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
        EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', f);
    END LOOP;
END $$;
