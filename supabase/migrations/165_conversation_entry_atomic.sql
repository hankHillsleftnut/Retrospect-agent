-- ============================================================================
-- 165: reuse an app entry and save its reply atomically with deletion.
-- Requires app 034/044 and canonical brain 160. App 044 uses the same entry_link
-- advisory key, including for legacy entries without metadata.client_entry_id.
-- Lock order: owned raw rows (id order), entry_link keys (id order), then 160's
-- forget_entry:user lock. App 044 takes raw row, entry key, optional client key.
-- Missing app tombstone schema is an explicit configuration error, never a bypass.
-- Adds nullable completion metadata to existing turns, never another copy of their text.
-- Only supplied linked client keys are marked; old unmarked recovery remains compatible.
-- Files only; never applied by an agent. No data backfill or forget redefinition.
-- Rollback: disable linked calls AND the backend completion reader first, then DROP FUNCTION
-- conversation_entry_begin(UUID, UUID, TEXT, TIMESTAMPTZ, UUID) and
-- conversation_entry_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ, UUID), then
-- ALTER TABLE conversation_turns DROP COLUMN reply_turn_id, DROP COLUMN reply_state, DROP COLUMN client_turn_id.
-- Do not roll back 160 while stamped replies or app journal threads remain live.
-- ============================================================================

SET lock_timeout = '3s';

ALTER TABLE conversation_turns
    ADD COLUMN IF NOT EXISTS client_turn_id UUID,
    ADD COLUMN IF NOT EXISTS reply_state TEXT CHECK (reply_state IN ('pending', 'complete')),
    ADD COLUMN IF NOT EXISTS reply_turn_id UUID REFERENCES conversation_turns(id) ON DELETE SET NULL;

-- Remove pre-completion overloads if this unapplied file is replayed in a local test database.
DROP FUNCTION IF EXISTS conversation_entry_begin(UUID, UUID, TEXT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS conversation_entry_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION conversation_entry_begin(p_user UUID, p_raw UUID, p_text TEXT, p_created_at TIMESTAMPTZ, p_client_turn_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
    v_client TEXT;
    v_deleted BOOLEAN;
    v_turn UUID;
BEGIN
    IF p_user IS NULL OR p_raw IS NULL OR p_text IS NULL OR btrim(p_text) = '' THEN
        RETURN jsonb_build_object('accepted', FALSE);
    END IF;
    SELECT metadata->>'client_entry_id' INTO v_client
      FROM raw_content WHERE id = p_raw AND user_id = p_user FOR KEY SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('accepted', FALSE); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('entry_link:' || p_user::text || ':' || p_raw::text, 0));
    IF to_regclass('public.entry_tombstones') IS NULL THEN
        RAISE EXCEPTION 'conversation entry privacy guard requires public.entry_tombstones' USING ERRCODE = '55000';
    END IF;
    EXECUTE $q$
        SELECT EXISTS (SELECT 1 FROM entry_tombstones
         WHERE user_id = $1 AND (entry_id = $2 OR ($3 IS NOT NULL AND client_entry_id = $3)))
    $q$ INTO v_deleted USING p_user, p_raw, v_client;
    IF v_deleted THEN RETURN jsonb_build_object('accepted', FALSE); END IF;
    INSERT INTO conversation_turns (user_id, role, text, raw_content_id, created_at, client_turn_id, reply_state)
    VALUES (p_user, 'person', p_text, p_raw, COALESCE(p_created_at, now()), p_client_turn_id,
            CASE WHEN p_client_turn_id IS NOT NULL THEN 'pending' END) RETURNING id INTO v_turn;
    RETURN jsonb_build_object('accepted', TRUE, 'id', v_turn);
END;
$$;

REVOKE ALL ON FUNCTION conversation_entry_begin(UUID, UUID, TEXT, TIMESTAMPTZ, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION conversation_entry_begin(UUID, UUID, TEXT, TIMESTAMPTZ, UUID) TO service_role;

CREATE OR REPLACE FUNCTION conversation_entry_reply_save(p_user UUID, p_text TEXT, p_used JSONB, p_raw UUID, p_created_at TIMESTAMPTZ, p_person UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
    v_used JSONB := COALESCE(p_used, '[]'::JSONB);
    v_ids UUID[] := '{}';
    v_clients TEXT[] := '{}';
    v_row RECORD;
    v_id UUID;
    v_deleted BOOLEAN;
    v_state TEXT;
    v_result JSONB;
BEGIN
    IF p_user IS NULL OR p_raw IS NULL OR p_text IS NULL THEN
        RETURN jsonb_build_object('saved', FALSE);
    END IF;
    -- Lock the answered entry and directly cited entries before advisory locks.
    -- Canonical 160 checks every citation kind after taking its forget-user lock;
    -- these raw entries also need app 044's tombstone guard during the pre-forget window.
    FOR v_row IN
        SELECT r.id, r.metadata->>'client_entry_id' AS client_id FROM raw_content r
         WHERE r.user_id = p_user AND (r.id = p_raw OR r.id::text IN (
             SELECT lower(u->>'id') FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_used) = 'array' THEN v_used ELSE '[]'::JSONB END) u
              WHERE u->>'kind' IN ('entry', 'item', 'raw_content')))
         ORDER BY r.id FOR KEY SHARE
    LOOP
        v_ids := array_append(v_ids, v_row.id);
        IF v_row.client_id IS NOT NULL THEN v_clients := array_append(v_clients, v_row.client_id); END IF;
    END LOOP;
    IF NOT (p_raw = ANY(v_ids)) THEN RETURN jsonb_build_object('saved', FALSE); END IF;
    FOREACH v_id IN ARRAY v_ids LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('entry_link:' || p_user::text || ':' || v_id::text, 0));
    END LOOP;
    IF to_regclass('public.entry_tombstones') IS NULL THEN
        RAISE EXCEPTION 'conversation entry privacy guard requires public.entry_tombstones' USING ERRCODE = '55000';
    END IF;
    EXECUTE $q$
        SELECT EXISTS (SELECT 1 FROM entry_tombstones
         WHERE user_id = $1 AND (entry_id = ANY($2) OR client_entry_id = ANY($3)))
    $q$ INTO v_deleted USING p_user, v_ids, v_clients;
    -- A forgotten cited reply can NULL another turn's reply_turn_id under this lock.
    -- Take it BEFORE locking/updating the person row, matching canonical160's order.
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || p_user::text, 0));
    IF p_person IS NOT NULL THEN
        SELECT reply_state INTO v_state FROM conversation_turns
         WHERE id = p_person AND user_id = p_user AND raw_content_id = p_raw AND role = 'person' FOR UPDATE;
        IF NOT FOUND THEN RETURN jsonb_build_object('saved', FALSE); END IF;
        IF v_state = 'complete' THEN
            RAISE EXCEPTION 'conversation outcome already completed' USING ERRCODE = '40001';
        END IF;
    END IF;
    IF v_deleted OR jsonb_typeof(v_used) <> 'array' THEN
        v_result := jsonb_build_object('saved', FALSE);
    ELSIF btrim(p_text) = '' THEN
        v_result := jsonb_build_object('saved', TRUE);
    ELSE
        v_result := conversation_reply_save(p_user, p_text, v_used, p_raw, p_created_at);
    END IF;
    -- A confirmed silent outcome is complete too. An exception rolls this update AND
    -- the companion insert back, leaving pending for recovery; a deleted person is never recreated.
    IF p_person IS NOT NULL THEN
        UPDATE conversation_turns
           SET reply_state = 'complete',
               reply_turn_id = CASE WHEN v_result->>'saved' = 'true' THEN (v_result->>'id')::UUID END
         WHERE id = p_person AND user_id = p_user AND raw_content_id = p_raw AND role = 'person'
           AND client_turn_id IS NOT NULL;
    END IF;
    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION conversation_entry_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION conversation_entry_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ, UUID) TO service_role;

RESET lock_timeout;
