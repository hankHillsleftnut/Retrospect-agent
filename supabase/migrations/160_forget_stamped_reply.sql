-- ============================================================================
-- 160: forget_entry also deletes a companion turn stamped with the entry (app T-threads, review L10)
--
-- Re-declares forget_entry (same signature) as 159's body (the LAST declaration,
-- every step kept) plus two rules in step 3:
--   * a companion turn whose raw_content_id is the forgotten entry goes. Since
--     BR1 (app migration 041) the reply to a journal message is stamped with the
--     entry it answers. 159 deletes companions by order and by `used`; a stamped
--     companion neither rule catches would keep its text (150's FK only NULLs it).
--   * (review 3, H2) Retro's thread replies in the app's journal_messages (app
--     migration 041) that cite ANY id this forget deletes (the entry, and the
--     facts, patterns, whys and answers deleted with it) go, in this transaction,
--     and the message each answered reads as silent. The app's
--     journal_replies_forget only knows the entry id. Guarded: on a database
--     without 041 the statement is never planned.
-- And adds conversation_reply_save (review 3, M4): the reply's companion turn is
-- saved under forget_entry's own advisory lock, after checking in the same
-- transaction that everything it cites still exists. Either a forget has
-- committed (the check sees it, nothing saved) or it waits and its sweep finds
-- the saved turn by `used`.
-- No data rewritten, no model call. forget_entry's answer unchanged.
-- Order: 157, 158, 159, 160. Rollback: re-run 159's CREATE OR REPLACE, then
--   DROP FUNCTION IF EXISTS conversation_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ);
-- Files only: never applied by an agent.
-- ============================================================================

SET lock_timeout = '3s';

CREATE OR REPLACE FUNCTION forget_entry(p_user UUID, p_raw UUID, p_delete JSONB, p_weaken JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    d_facts    UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_delete->'facts',    '[]'::JSONB))::UUID);
    d_patterns UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_delete->'patterns', '[]'::JSONB))::UUID);
    d_whys     UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_delete->'whys',     '[]'::JSONB))::UUID);
    d_answers  UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_delete->'answers',  '[]'::JSONB))::UUID);
    w_facts    UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_weaken->'facts',    '[]'::JSONB))::UUID);
    w_patterns UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_weaken->'patterns', '[]'::JSONB))::UUID);
    w_whys     UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_weaken->'whys',     '[]'::JSONB))::UUID);
    w_answers  UUID[] := ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_weaken->'answers',  '[]'::JSONB))::UUID);
    v_empty_inferences UUID[];
    n_facts INT := 0; n_patterns INT := 0; n_whys INT := 0; n_answers INT := 0;
    n_turns INT := 0; n_inferences INT := 0; n_actions INT := 0; n_references INT := 0;
    n_summaries INT := 0; n_legacy INT := 0; n_edges INT := 0; n_traces INT := 0; n_goals INT := 0; n_reads INT := 0; v_n INT;
    v_gone TEXT[];
    v_type TEXT;
    c_inf TEXT[] := '{}'; c_fact TEXT[] := '{}'; c_goal TEXT[] := '{}'; v_claims TEXT[] := '{}';
    n_marked INT := 0; v_u user_understanding%ROWTYPE;
BEGIN
    IF p_user IS NULL OR p_raw IS NULL THEN
        RAISE EXCEPTION 'forget_entry: p_user and p_raw are required' USING ERRCODE = '22023';
    END IF;

    -- This person's row, locked for the rest of the transaction. Absent, already
    -- forgotten or someone else's: the same answer, and nothing changes.
    SELECT content_type INTO v_type FROM raw_content WHERE id = p_raw AND user_id = p_user FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('already_gone', TRUE,
            'facts', 0, 'patterns', 0, 'whys', 0, 'answers', 0, 'turns', 0, 'inferences', 0,
            'actions', 0, 'references', 0, 'summaries', 0, 'legacy', 0, 'edges', 0, 'traces', 0, 'goals', 0, 'reads', 0, 'marked', 0);
    END IF;

    -- 0. The plan was made outside this transaction. One forget at a time per
    --    person, and a plan that no longer matches the rows is refused with
    --    40001 (everything rolls back; the caller re-plans). Stale means: an
    --    edge from this entry, or from a claim being deleted, leads to a claim
    --    the plan does not name (it would keep its words with no evidence), or
    --    a claim the plan only weakens would be left with no evidence at all.
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || p_user::text, 0));
    IF EXISTS (SELECT 1 FROM assertion_evidence
                WHERE user_id = p_user AND raw_content_id = p_raw
                  AND assertion_id <> ALL(d_facts || w_facts))
       OR EXISTS (SELECT 1 FROM behavior_pattern_facts
                WHERE user_id = p_user AND assertion_id = ANY(d_facts)
                  AND pattern_id <> ALL(d_patterns || w_patterns))
       OR EXISTS (SELECT 1 FROM behavior_pattern_whys
                WHERE user_id = p_user AND (pattern_id = ANY(d_patterns) OR evidence_assertion_ids && d_facts)
                  AND id <> ALL(d_whys || w_whys))
       OR EXISTS (SELECT 1 FROM answer_evidence
                WHERE user_id = p_user AND retired_at IS NULL
                  AND (raw_content_id = p_raw OR assertion_id = ANY(d_facts) OR pattern_id = ANY(d_patterns))
                  AND answer_id <> ALL(d_answers || w_answers))
       OR EXISTS (SELECT 1 FROM unnest(w_facts) AS f(id)
                WHERE NOT EXISTS (SELECT 1 FROM assertion_evidence ae
                                   WHERE ae.user_id = p_user AND ae.assertion_id = f.id
                                     AND ae.raw_content_id IS DISTINCT FROM p_raw))
       OR EXISTS (SELECT 1 FROM unnest(w_patterns) AS p(id)
                WHERE NOT EXISTS (SELECT 1 FROM behavior_pattern_facts bf
                                   WHERE bf.user_id = p_user AND bf.pattern_id = p.id
                                     AND bf.assertion_id <> ALL(d_facts)))
       OR EXISTS (SELECT 1 FROM unnest(w_answers) AS a(id)
                WHERE NOT EXISTS (SELECT 1 FROM answer_evidence ae
                                   WHERE ae.user_id = p_user AND ae.answer_id = a.id AND ae.retired_at IS NULL
                                     AND ae.raw_content_id IS DISTINCT FROM p_raw
                                     AND (ae.assertion_id IS NULL OR ae.assertion_id <> ALL(d_facts))
                                     AND (ae.pattern_id IS NULL OR ae.pattern_id <> ALL(d_patterns)))) THEN
        RAISE EXCEPTION 'forget_entry: plan is stale' USING ERRCODE = '40001';
    END IF;

    -- Claims for the mark (159, BR.forget-mark), read BEFORE any delete below:
    -- the one-line words of each fact step 2 will delete.
    SELECT COALESCE(array_agg(COALESCE(NULLIF(object_value->>'raw', ''), NULLIF(object_value->>'normalized', ''), NULLIF(object_value->>'text', '')) ORDER BY created_at, id), '{}')
      INTO c_fact FROM assertions WHERE user_id = p_user AND id = ANY(d_facts);

    -- 1. Weakened claims lose their edges to this entry and to the deleted
    --    claims. The excerpt lives on the edge row, so it goes with it.
    DELETE FROM assertion_evidence
     WHERE user_id = p_user AND assertion_id = ANY(w_facts) AND raw_content_id = p_raw;
    GET DIAGNOSTICS v_n = ROW_COUNT; n_edges := n_edges + v_n;

    DELETE FROM behavior_pattern_facts
     WHERE user_id = p_user AND pattern_id = ANY(w_patterns) AND assertion_id = ANY(d_facts);
    GET DIAGNOSTICS v_n = ROW_COUNT; n_edges := n_edges + v_n;

    UPDATE behavior_pattern_whys
       SET evidence_assertion_ids = ARRAY(SELECT x FROM unnest(evidence_assertion_ids) AS x WHERE x <> ALL(d_facts)),
           updated_at = NOW()
     WHERE user_id = p_user AND id = ANY(w_whys) AND evidence_assertion_ids && d_facts;
    GET DIAGNOSTICS v_n = ROW_COUNT; n_edges := n_edges + v_n;

    DELETE FROM answer_evidence
     WHERE user_id = p_user AND answer_id = ANY(w_answers)
       AND (raw_content_id = p_raw OR assertion_id = ANY(d_facts) OR pattern_id = ANY(d_patterns));
    GET DIAGNOSTICS v_n = ROW_COUNT; n_edges := n_edges + v_n;

    -- 2. Claims whose support ran only through this entry: deleted, not
    --    retired, with their evidence rows. Answers first (they rest on facts
    --    and patterns), then whys (on patterns), patterns, facts.
    DELETE FROM answer_evidence WHERE user_id = p_user AND answer_id = ANY(d_answers);
    DELETE FROM question_answers WHERE user_id = p_user AND id = ANY(d_answers);
    GET DIAGNOSTICS n_answers = ROW_COUNT;

    DELETE FROM behavior_pattern_whys
     WHERE user_id = p_user AND (id = ANY(d_whys) OR pattern_id = ANY(d_patterns));
    GET DIAGNOSTICS n_whys = ROW_COUNT;

    DELETE FROM behavior_pattern_facts
     WHERE user_id = p_user AND (pattern_id = ANY(d_patterns) OR assertion_id = ANY(d_facts));
    DELETE FROM behavior_patterns WHERE user_id = p_user AND id = ANY(d_patterns);
    GET DIAGNOSTICS n_patterns = ROW_COUNT;

    DELETE FROM assertion_evidence WHERE user_id = p_user AND assertion_id = ANY(d_facts);
    DELETE FROM assertions WHERE user_id = p_user AND id = ANY(d_facts);
    GET DIAGNOSTICS n_facts = ROW_COUNT;

    -- 2b. Goals the bridge made from the person's own words (156, BR.goals-bridge):
    --     origin_key 'fact:<assertion id>' from a deleted fact, or
    --     'onboarding:<sha1 of the title>' from the onboarding answers when the
    --     forgotten row is the onboarding profile. The words live in the title
    --     and its embedding, so the row goes (observations and insights on it
    --     cascade; a goal_candidates row accepted as it is unlinked first: its
    --     FK has no action). Guarded: until 156 is applied no goal carries an
    --     origin, and the statement must not even be planned.
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'goals' AND column_name = 'origin_key') THEN
        EXECUTE $q$
            UPDATE goal_candidates SET accepted_as_goal_id = NULL
             WHERE user_id = $1 AND accepted_as_goal_id IN (
                SELECT id FROM goals WHERE user_id = $1
                   AND (origin_key = ANY(SELECT 'fact:' || f::text FROM unnest($2::uuid[]) AS f)
                        OR ($3 = 'onboarding_profile' AND origin_key LIKE 'onboarding:%')))
        $q$ USING p_user, d_facts, v_type;
        EXECUTE $q$
            SELECT COALESCE(array_agg(title ORDER BY created_at, id), '{}') FROM goals WHERE user_id = $1
               AND (origin_key = ANY(SELECT 'fact:' || f::text FROM unnest($2::uuid[]) AS f)
                    OR ($3 = 'onboarding_profile' AND origin_key LIKE 'onboarding:%'))
        $q$ INTO c_goal USING p_user, d_facts, v_type;
        EXECUTE $q$
            DELETE FROM goals WHERE user_id = $1
               AND (origin_key = ANY(SELECT 'fact:' || f::text FROM unnest($2::uuid[]) AS f)
                    OR ($3 = 'onboarding_profile' AND origin_key LIKE 'onboarding:%'))
        $q$ USING p_user, d_facts, v_type;
        GET DIAGNOSTICS n_goals = ROW_COUNT;
    END IF;

    -- 3. The words: the person's turn(s) for this entry, the companion
    --    reply that answered each (the next companion row before the next
    --    person row), and (160) any companion turn stamped with this entry.
    --    150 would only SET NULL and keep the text.
    WITH mine AS (
        SELECT id, created_at FROM conversation_turns
         WHERE user_id = p_user AND role = 'person' AND raw_content_id = p_raw
    ), replies AS (
        SELECT (
            SELECT c.id FROM conversation_turns c
             WHERE c.user_id = p_user AND c.role = 'companion'
               AND (c.created_at, c.id) > (m.created_at, m.id)
               AND NOT EXISTS (
                   SELECT 1 FROM conversation_turns q
                    WHERE q.user_id = p_user AND q.role = 'person'
                      AND (q.created_at, q.id) > (m.created_at, m.id)
                      AND (q.created_at, q.id) < (c.created_at, c.id))
             ORDER BY c.created_at, c.id
             LIMIT 1
        ) AS id
        FROM mine m
    )
    DELETE FROM conversation_turns t
     WHERE t.user_id = p_user
       AND (t.id IN (SELECT id FROM mine) OR t.id IN (SELECT id FROM replies WHERE id IS NOT NULL)
            -- (160) the reply stamped with this entry (BR1), wherever it sits in the order
            OR (t.role = 'companion' AND t.raw_content_id = p_raw));
    GET DIAGNOSTICS n_turns = ROW_COUNT;

    -- A later companion reply that drew on the entry or on a claim deleted
    -- above (its `used` list, written by reply.ts) can repeat their words: it
    -- goes too. `used` is jsonb, so the schema sweep cannot see this edge; it
    -- is listed by hand in tests/forget-entry.test.ts.
    v_gone := ARRAY[p_raw::text] || d_facts::text[] || d_patterns::text[] || d_whys::text[] || d_answers::text[];
    DELETE FROM conversation_turns t
     WHERE t.user_id = p_user AND t.role = 'companion' AND jsonb_typeof(t.used) = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.used) u WHERE lower(u->>'id') = ANY(v_gone));
    GET DIAGNOSTICS v_n = ROW_COUNT; n_turns := n_turns + v_n;

    -- (160, review 3 H2) Retro's thread replies (app 041's journal_messages) that
    -- cite anything this forget deletes: a fact learned from the entry can be
    -- repeated in a reply as surely as the entry's words. The message each one
    -- answered reads as silent. Dynamic: the table is the app's and may be absent.
    IF to_regclass('public.journal_messages') IS NOT NULL THEN
        EXECUTE $q$
            WITH gone AS (
                DELETE FROM journal_messages t
                 WHERE t.user_id = $1 AND t.role = 'retro' AND jsonb_typeof(t.used) = 'array'
                   AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.used) u WHERE lower(u->>'id') = ANY($2))
                RETURNING t.reply_to
            )
            UPDATE journal_messages m SET reply_state = 'silent' FROM gone g WHERE m.id = g.reply_to
        $q$ USING p_user, v_gone;
    END IF;

    -- 4. Identity inferences: the entry leaves their support array; one left
    --    with no support at all goes (102's array has no key to cascade).
    WITH touched AS (
        UPDATE identity_inferences
           SET supporting_raw_content_ids = array_remove(supporting_raw_content_ids, p_raw),
               updated_at = NOW()
         WHERE user_id = p_user AND p_raw = ANY(supporting_raw_content_ids)
        RETURNING id, supporting_raw_content_ids
    )
    SELECT ARRAY(SELECT id FROM touched WHERE cardinality(supporting_raw_content_ids) = 0) INTO v_empty_inferences;
    SELECT COALESCE(array_agg(content ORDER BY created_at, id), '{}') INTO c_inf
      FROM identity_inferences WHERE user_id = p_user AND id = ANY(v_empty_inferences);
    DELETE FROM identity_inferences WHERE user_id = p_user AND id = ANY(v_empty_inferences);
    GET DIAGNOSTICS n_inferences = ROW_COUNT;

    -- 5. Actions: one proposed from this entry and not yet carried out goes
    --    (its preview is the entry's words); a done, rejected, undone or
    --    failed one keeps its ledger line (class, status, who approved, when),
    --    unlinked and with its text scrubbed: preview, params and result
    --    (ledger.ts puts the preview in result.draft) are built from the entry.
    DELETE FROM actions
     WHERE user_id = p_user AND origin_raw_content_id = p_raw AND status IN ('proposed', 'approved');
    GET DIAGNOSTICS n_actions = ROW_COUNT;
    UPDATE actions
       SET origin_raw_content_id = NULL, preview = '', params = '{}'::JSONB,
           result = CASE WHEN result IS NULL THEN NULL ELSE jsonb_build_object('forgotten', TRUE) END
     WHERE user_id = p_user AND origin_raw_content_id = p_raw;

    -- 6. The reference bank rows for it; the day summaries built from it (the
    --    next run rebuilds them without the entry); the legacy pipeline's
    --    derived rows (insight_units, observations: content from the entry;
    --    pipeline_runs: an id list, the id leaves it).
    DELETE FROM reference_items WHERE user_id = p_user AND raw_content_id = p_raw;
    GET DIAGNOSTICS n_references = ROW_COUNT;

    DELETE FROM daily_summaries WHERE user_id = p_user AND p_raw = ANY(source_ids);
    GET DIAGNOSTICS n_summaries = ROW_COUNT;

    DELETE FROM insight_units WHERE user_id = p_user AND raw_content_id = p_raw;
    GET DIAGNOSTICS v_n = ROW_COUNT; n_legacy := n_legacy + v_n;
    DELETE FROM observations WHERE user_id = p_user AND raw_content_id = p_raw;
    GET DIAGNOSTICS v_n = ROW_COUNT; n_legacy := n_legacy + v_n;
    UPDATE pipeline_runs SET raw_content_ids = array_remove(raw_content_ids, p_raw)
     WHERE user_id = p_user AND p_raw = ANY(raw_content_ids);

    -- 6b. Ingest traces that name this entry (inputs_snapshot.raw_content_ids,
    --     ingest.ts) hold text built from it: the understanding document and
    --     the step outputs. The scope's rule: a trace with text goes. Every FK
    --     to a trace is SET NULL. A podcast trace names no entry (it holds the
    --     episode's inputs: KEPT_ON_FORGET, with the episode question).
    DELETE FROM pipeline_run_traces
     WHERE user_id = p_user AND kind = 'ingest'
       AND jsonb_typeof(inputs_snapshot->'raw_content_ids') = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(inputs_snapshot->'raw_content_ids') r WHERE lower(r) = p_raw::text);
    GET DIAGNOSTICS n_traces = ROW_COUNT;

    -- 6d. (158, BR.goal-read) The goal read (goal_reads) is prose a strong model
    --     wrote from the person's evidence; it can repeat the entry's words in
    --     any line, and `evidence_ids` / `cites` do not reliably say whether it
    --     did (a cite can be trimmed or missing, a quote can come from a fact
    --     that stays weakened). So a forget of an entry that existed deletes ALL
    --     of the person's reads, checked or not, in this transaction: more, not
    --     less. The next daily read rebuilds one from what is left. Only a
    --     forget that finds the entry reaches here; an absent id returned above.
    --     It also bumps the person's forget epoch, so a read already in flight
    --     (evidence read before this commit) is refused at insert by the guard.
    INSERT INTO goal_forget_epoch (user_id, n) VALUES (p_user, 1)
        ON CONFLICT (user_id) DO UPDATE SET n = goal_forget_epoch.n + 1;
    DELETE FROM goal_reads WHERE user_id = p_user;
    GET DIAGNOSTICS n_reads = ROW_COUNT;

    -- 6c. (159, BR.forget-mark) Mark, do not rewrite, the understanding document:
    --     a new version = the latest + `forgotten` (one mark naming the deleted
    --     claims), the deleted inferences out of inference_ids_at_version. No
    --     model call. Nothing to mark or no document: nothing written.
    SELECT COALESCE(array_agg(c ORDER BY o), '{}') INTO v_claims FROM (
        SELECT left(t, 200) AS c, min(o) AS o FROM (
            SELECT btrim(x) AS t, o FROM unnest(c_inf || c_fact || c_goal) WITH ORDINALITY AS u(x, o)
        ) s WHERE t <> '' GROUP BY left(t, 200)
    ) d;
    v_claims := v_claims[1:50];
    IF cardinality(v_claims) > 0 THEN
        SELECT * INTO v_u FROM user_understanding WHERE user_id = p_user ORDER BY version DESC LIMIT 1;
        IF FOUND THEN
            INSERT INTO user_understanding (user_id, version, document, inference_ids_at_version, generation_notes, source_ingestion_run_id, model)
            VALUES (p_user, v_u.version + 1,
                v_u.document || jsonb_build_object('forgotten', COALESCE(v_u.document->'forgotten', '[]'::JSONB) ||
                    jsonb_build_array(jsonb_build_object('at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                        'reason', 'the person deleted this; don''t use it or bring it up', 'claims', to_jsonb(v_claims)))),
                ARRAY(SELECT x FROM unnest(COALESCE(v_u.inference_ids_at_version, '{}')) AS x WHERE x <> ALL(v_empty_inferences)),
                'forget: ' || cardinality(v_claims) || ' claim(s) marked', NULL, NULL);
            n_marked := 1;
        END IF;
    END IF;

    -- 7. The entry itself: its words, embedding, dedup key, everything on the
    --    row. Remaining evidence rows for it cascade (108, 121, 142).
    DELETE FROM raw_content WHERE id = p_raw AND user_id = p_user;

    RETURN jsonb_build_object('already_gone', FALSE,
        'facts', n_facts, 'patterns', n_patterns, 'whys', n_whys, 'answers', n_answers,
        'turns', n_turns, 'inferences', n_inferences, 'actions', n_actions, 'references', n_references,
        'summaries', n_summaries, 'legacy', n_legacy, 'edges', n_edges, 'traces', n_traces, 'goals', n_goals, 'reads', n_reads, 'marked', n_marked);
END;
$$;

REVOKE ALL ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) TO service_role;

-- The reply's companion turn (src/conversation/reply.ts), saved only if everything
-- it rests on still exists, atomically with forget_entry (review 3, M4).
-- Lock order matches forget_entry's (the entry row, then the advisory lock), so
-- the two never deadlock: the answered entry is share-locked first (the insert's
-- foreign key would take that lock anyway), then forget_entry's per-person lock.
-- Cited kinds checked: entry/item/raw_content (raw_content), fact (assertions),
-- answer (question_answers), pattern (behavior_patterns). A 'turn'/'said_today'
-- citation (an id no forget matches) is refused. Anything else is not checked.
--   { saved: true, id } | { saved: false }
CREATE OR REPLACE FUNCTION conversation_reply_save(p_user UUID, p_text TEXT, p_used JSONB, p_raw UUID, p_created_at TIMESTAMPTZ)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_used JSONB := CASE WHEN jsonb_typeof(p_used) = 'array' THEN p_used ELSE '[]'::JSONB END;
    v_id UUID;
BEGIN
    IF p_user IS NULL OR p_text IS NULL OR btrim(p_text) = '' THEN
        RETURN jsonb_build_object('saved', FALSE);
    END IF;
    IF p_raw IS NOT NULL THEN
        PERFORM 1 FROM raw_content WHERE id = p_raw AND user_id = p_user FOR KEY SHARE;
        IF NOT FOUND THEN RETURN jsonb_build_object('saved', FALSE); END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || p_user::text, 0));
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_used) u
         WHERE (u->>'kind') IN ('turn', 'said_today')
            OR ((u->>'kind') IN ('entry', 'item', 'raw_content')
                AND NOT EXISTS (SELECT 1 FROM raw_content r WHERE r.user_id = p_user AND r.id::text = lower(u->>'id')))
            OR ((u->>'kind') = 'fact'
                AND NOT EXISTS (SELECT 1 FROM assertions a WHERE a.user_id = p_user AND a.id::text = lower(u->>'id')))
            OR ((u->>'kind') = 'answer'
                AND NOT EXISTS (SELECT 1 FROM question_answers a WHERE a.user_id = p_user AND a.id::text = lower(u->>'id')))
            OR ((u->>'kind') = 'pattern'
                AND NOT EXISTS (SELECT 1 FROM behavior_patterns b WHERE b.user_id = p_user AND b.id::text = lower(u->>'id')))
    ) THEN
        RETURN jsonb_build_object('saved', FALSE);
    END IF;
    INSERT INTO conversation_turns (user_id, role, text, used, raw_content_id, created_at)
    VALUES (p_user, 'companion', p_text, v_used, p_raw, COALESCE(p_created_at, now()))
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('saved', TRUE, 'id', v_id);
END;
$$;

REVOKE ALL ON FUNCTION conversation_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION conversation_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ) TO service_role;

RESET lock_timeout;
