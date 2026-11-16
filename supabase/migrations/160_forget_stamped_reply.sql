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
-- (security sweep 15 Nov, P2) forget_entry also deletes the people (entities and journal
-- aliases) and the hypotheses, legacy insights and legacy patterns built only from the entry,
-- and weakens those other live rows still support (steps 2c, 7b); their ids join the swept set.
-- (review 4) forget_entry's swept set is every key its DELETEs RETURN, not a hand
-- list, and the sweeps run last (step 8): a saved link deleted with the entry now
-- takes the replies that cited it. delete_integration_connection_data (158's body)
-- gets the same sweeps. conversation_reply_save refuses any citation kind it can't check.
-- (F265) The forgotten mark is a tombstone: { at, reason, claims } where reason is one of
-- user_deleted_entry (the default), user_said_wrong, source_disconnected, account_reset
-- (forget_entry's new p_reason), and claims also carry the gist of the people and
-- hypotheses that went.
-- Order: 157, 158, 159, 160. Rollback: DROP FUNCTION forget_entry(UUID, UUID, JSONB, JSONB, TEXT),
--   re-run 159's CREATE OR REPLACE (the 4-argument form) and 158's
--   delete_integration_connection_data, then
--   DROP FUNCTION IF EXISTS conversation_reply_save(UUID, TEXT, JSONB, UUID, TIMESTAMPTZ), journal_name_key(TEXT);
--   WARNING (review 5): never roll 160 back while app migration 041 (journal threads) is live.
--   Without 160 a delete leaves Retro's thread replies that cited a fact, answer, pattern,
--   saved link or integration item (reviews 3 H2, 4 H3, 4 M5), and companion turns are saved
--   without the atomic check. Turn threads off (or roll 041 back) first.
-- Files only: never applied by an agent.
-- ============================================================================

SET lock_timeout = '3s';

-- (review 6 L19) The key a person's name is stored under as a `journal:name` alias: the same
-- rule as the writer's journalNameKey (src/brain/name-key.ts, JS trim() then lower case). JS
-- trim strips every Unicode whitespace character, so the set is spelled out here; a mismatch
-- would fail to see a live mention and delete a person someone still writes about.
CREATE OR REPLACE FUNCTION journal_name_key(p_text TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $f$
    SELECT lower(regexp_replace(p_text,
        '^[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g'))
$f$;
REVOKE ALL ON FUNCTION journal_name_key(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION journal_name_key(TEXT) TO service_role;

-- (F265) forget_entry takes the reason for the tombstone; the 4-argument form goes so a call
-- is never ambiguous. A caller that names no reason gets 'user_deleted_entry'.
DROP FUNCTION IF EXISTS forget_entry(UUID, UUID, JSONB, JSONB);
CREATE OR REPLACE FUNCTION forget_entry(p_user UUID, p_raw UUID, p_delete JSONB, p_weaken JSONB, p_reason TEXT DEFAULT 'user_deleted_entry')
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
    v_ids TEXT[];
    v_ents UUID[] := '{}'; v_orphans UUID[] := '{}';
    c_ent TEXT[] := '{}'; c_hyp TEXT[] := '{}';
    v_type TEXT;
    c_inf TEXT[] := '{}'; c_fact TEXT[] := '{}'; c_goal TEXT[] := '{}'; v_claims TEXT[] := '{}';
    n_marked INT := 0; v_u user_understanding%ROWTYPE;
BEGIN
    IF p_user IS NULL OR p_raw IS NULL THEN
        RAISE EXCEPTION 'forget_entry: p_user and p_raw are required' USING ERRCODE = '22023';
    END IF;
    -- (F265) Why it was removed: the tombstone's reason. One of four codes, never free text.
    IF p_reason IS NULL OR p_reason NOT IN ('user_deleted_entry', 'user_said_wrong', 'source_disconnected', 'account_reset') THEN
        RAISE EXCEPTION 'forget_entry: unknown reason' USING ERRCODE = '22023';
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

    -- (160, security sweep P2) The people the deleted facts named, read BEFORE the facts go:
    -- the subject or object entity of each, and a 'mentioned_person' fact's person (named by its
    -- journal:name alias, write-journal-facts.ts). Step 2c deletes those left with no support.
    SELECT COALESCE(array_agg(DISTINCT x), '{}') INTO v_ents FROM (
        SELECT a.subject_entity_id AS x FROM assertions a WHERE a.user_id = p_user AND a.id = ANY(d_facts)
        UNION SELECT a.object_entity_id FROM assertions a WHERE a.user_id = p_user AND a.id = ANY(d_facts) AND a.object_entity_id IS NOT NULL
        UNION SELECT ea.entity_id FROM assertions a
                JOIN entity_aliases ea ON ea.user_id = p_user AND ea.namespace = 'journal:name'
                                      AND ea.alias = journal_name_key(a.object_value->>'text')
               WHERE a.user_id = p_user AND a.id = ANY(d_facts) AND a.predicate = 'mentioned_person'
    ) s;

    -- Every key deleted below is collected here (RETURNING), for step 8's sweeps.
    v_gone := ARRAY[lower(p_raw::text)];

    -- 1. Weakened claims lose their edges to this entry and to the deleted
    --    claims. The excerpt lives on the edge row, so it goes with it.
    WITH d AS (DELETE FROM assertion_evidence
     WHERE user_id = p_user AND assertion_id = ANY(w_facts) AND raw_content_id = p_raw
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids; n_edges := n_edges + v_n;

    WITH d AS (DELETE FROM behavior_pattern_facts
     WHERE user_id = p_user AND pattern_id = ANY(w_patterns) AND assertion_id = ANY(d_facts)
     RETURNING pattern_id::text || ':' || assertion_id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids; n_edges := n_edges + v_n;

    UPDATE behavior_pattern_whys
       SET evidence_assertion_ids = ARRAY(SELECT x FROM unnest(evidence_assertion_ids) AS x WHERE x <> ALL(d_facts)),
           updated_at = NOW()
     WHERE user_id = p_user AND id = ANY(w_whys) AND evidence_assertion_ids && d_facts;
    GET DIAGNOSTICS v_n = ROW_COUNT; n_edges := n_edges + v_n;

    WITH d AS (DELETE FROM answer_evidence
     WHERE user_id = p_user AND answer_id = ANY(w_answers)
       AND (raw_content_id = p_raw OR assertion_id = ANY(d_facts) OR pattern_id = ANY(d_patterns))
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids; n_edges := n_edges + v_n;

    -- 2. Claims whose support ran only through this entry: deleted, not
    --    retired, with their evidence rows. Answers first (they rest on facts
    --    and patterns), then whys (on patterns), patterns, facts.
    WITH d AS (DELETE FROM answer_evidence WHERE user_id = p_user AND answer_id = ANY(d_answers)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM question_answers WHERE user_id = p_user AND id = ANY(d_answers)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_answers, v_ids FROM d;
    v_gone := v_gone || v_ids;

    WITH d AS (DELETE FROM behavior_pattern_whys
     WHERE user_id = p_user AND (id = ANY(d_whys) OR pattern_id = ANY(d_patterns))
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_whys, v_ids FROM d;
    v_gone := v_gone || v_ids;

    WITH d AS (DELETE FROM behavior_pattern_facts
     WHERE user_id = p_user AND (pattern_id = ANY(d_patterns) OR assertion_id = ANY(d_facts))
     RETURNING pattern_id::text || ':' || assertion_id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM behavior_patterns WHERE user_id = p_user AND id = ANY(d_patterns)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_patterns, v_ids FROM d;
    v_gone := v_gone || v_ids;

    WITH d AS (DELETE FROM assertion_evidence WHERE user_id = p_user AND assertion_id = ANY(d_facts)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM assertions WHERE user_id = p_user AND id = ANY(d_facts)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_facts, v_ids FROM d;
    v_gone := v_gone || v_ids;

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
            WITH d AS (DELETE FROM goals WHERE user_id = $1
               AND (origin_key = ANY(SELECT 'fact:' || f::text FROM unnest($2::uuid[]) AS f)
                    OR ($3 = 'onboarding_profile' AND origin_key LIKE 'onboarding:%'))
               RETURNING id::text AS k)
            SELECT count(*)::int, COALESCE(array_agg(k), '{}') FROM d
        $q$ INTO n_goals, v_ids USING p_user, d_facts, v_type;
        v_gone := v_gone || v_ids;
    END IF;

    -- 2c. (160, security sweep P2) People built only from this entry. An entity the deleted facts
    --     named goes with its journal aliases when nothing else supports it: no remaining fact
    --     names it (as subject or object, or as a 'mentioned_person' by its journal alias), and it
    --     has no alias from anywhere else (another namespace or an integration source item).
    --     The person's own identity entity never goes. One still supported by another live entry stays.
    v_orphans := ARRAY(
        SELECT e.id FROM entities e
         WHERE e.user_id = p_user AND e.id = ANY(v_ents) AND e.entity_type <> 'identity'
           AND NOT EXISTS (SELECT 1 FROM assertions a WHERE a.user_id = p_user AND (a.subject_entity_id = e.id OR a.object_entity_id = e.id))
           AND NOT EXISTS (SELECT 1 FROM assertions a JOIN entity_aliases ea ON ea.entity_id = e.id AND ea.namespace = 'journal:name'
                            WHERE a.user_id = p_user AND a.predicate = 'mentioned_person' AND journal_name_key(a.object_value->>'text') = ea.alias)
           AND NOT EXISTS (SELECT 1 FROM entity_aliases ea WHERE ea.entity_id = e.id AND (ea.namespace <> 'journal:name' OR ea.source_item_id IS NOT NULL)));
    SELECT COALESCE(array_agg(canonical_name ORDER BY created_at, id), '{}') INTO c_ent
      FROM entities WHERE user_id = p_user AND id = ANY(v_orphans);
    WITH d AS (DELETE FROM entity_aliases WHERE user_id = p_user AND entity_id = ANY(v_orphans)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM entities WHERE user_id = p_user AND id = ANY(v_orphans)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;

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
    , d AS (
    DELETE FROM conversation_turns t
     WHERE t.user_id = p_user
       AND (t.id IN (SELECT id FROM mine) OR t.id IN (SELECT id FROM replies WHERE id IS NOT NULL)
            -- (160) the reply stamped with this entry (BR1), wherever it sits in the order
            OR (t.role = 'companion' AND t.raw_content_id = p_raw))
     RETURNING t.id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_turns, v_ids FROM d;
    v_gone := v_gone || v_ids;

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
    WITH d AS (DELETE FROM identity_inferences WHERE user_id = p_user AND id = ANY(v_empty_inferences)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_inferences, v_ids FROM d;
    v_gone := v_gone || v_ids;

    -- 5. Actions: one proposed from this entry and not yet carried out goes
    --    (its preview is the entry's words); a done, rejected, undone or
    --    failed one keeps its ledger line (class, status, who approved, when),
    --    unlinked and with its text scrubbed: preview, params and result
    --    (ledger.ts puts the preview in result.draft) are built from the entry.
    WITH d AS (DELETE FROM actions
     WHERE user_id = p_user AND origin_raw_content_id = p_raw AND status IN ('proposed', 'approved')
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_actions, v_ids FROM d;
    v_gone := v_gone || v_ids;
    UPDATE actions
       SET origin_raw_content_id = NULL, preview = '', params = '{}'::JSONB,
           result = CASE WHEN result IS NULL THEN NULL ELSE jsonb_build_object('forgotten', TRUE) END
     WHERE user_id = p_user AND origin_raw_content_id = p_raw;

    -- 6. The reference bank rows for it; the day summaries built from it (the
    --    next run rebuilds them without the entry); the legacy pipeline's
    --    derived rows (insight_units, observations: content from the entry;
    --    pipeline_runs: an id list, the id leaves it).
    WITH d AS (DELETE FROM reference_items WHERE user_id = p_user AND raw_content_id = p_raw
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_references, v_ids FROM d;
    v_gone := v_gone || v_ids;

    WITH d AS (DELETE FROM daily_summaries WHERE user_id = p_user AND p_raw = ANY(source_ids)
     RETURNING user_id::text || ':' || day::text || ':' || domain::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_summaries, v_ids FROM d;
    v_gone := v_gone || v_ids;

    WITH d AS (DELETE FROM insight_units WHERE user_id = p_user AND raw_content_id = p_raw
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids; n_legacy := n_legacy + v_n;
    WITH d AS (DELETE FROM observations WHERE user_id = p_user AND raw_content_id = p_raw
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids; n_legacy := n_legacy + v_n;
    UPDATE pipeline_runs SET raw_content_ids = array_remove(raw_content_ids, p_raw)
     WHERE user_id = p_user AND p_raw = ANY(raw_content_ids);

    -- 6b. Ingest traces that name this entry (inputs_snapshot.raw_content_ids,
    --     ingest.ts) hold text built from it: the understanding document and
    --     the step outputs. The scope's rule: a trace with text goes. Every FK
    --     to a trace is SET NULL. A podcast trace names no entry (it holds the
    --     episode's inputs: KEPT_ON_FORGET, with the episode question).
    WITH d AS (DELETE FROM pipeline_run_traces
     WHERE user_id = p_user AND kind = 'ingest'
       AND jsonb_typeof(inputs_snapshot->'raw_content_ids') = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(inputs_snapshot->'raw_content_ids') r WHERE lower(r) = p_raw::text)
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_traces, v_ids FROM d;
    v_gone := v_gone || v_ids;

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
    WITH d AS (DELETE FROM goal_reads WHERE user_id = p_user
     RETURNING id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO n_reads, v_ids FROM d;
    v_gone := v_gone || v_ids;

    -- 7. The entry itself: its words, embedding, dedup key, everything on the
    --    row. Remaining evidence rows for it cascade (108, 121, 142).
    DELETE FROM raw_content WHERE id = p_raw AND user_id = p_user;

    -- 7b. (160, security sweep P2) What was built on the claims and rows deleted above, found by
    --     its evidence links (ids in jsonb / uuid[] columns, which no foreign key shows): a
    --     hypothesis (149, `supports`), a legacy insight (`supporting_observation_ids`) and a legacy
    --     pattern (`supporting_insight_ids`). One resting only on deleted rows goes; one that other
    --     live rows still support keeps those and loses the deleted ones. In dependency order, so a
    --     pattern sees the insights that just went.
    SELECT COALESCE(array_agg(h.question ORDER BY h.created_at, h.id), '{}') INTO c_hyp FROM hypotheses h
     WHERE h.user_id = p_user AND jsonb_typeof(h.supports) = 'array' AND jsonb_array_length(h.supports) > 0
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(h.supports) x WHERE NOT (x->>'id' IS NOT NULL AND lower(x->>'id') = ANY(v_gone)));
    WITH d AS (DELETE FROM hypotheses h
     WHERE h.user_id = p_user AND jsonb_typeof(h.supports) = 'array' AND jsonb_array_length(h.supports) > 0
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(h.supports) x WHERE NOT (x->>'id' IS NOT NULL AND lower(x->>'id') = ANY(v_gone)))
     RETURNING h.id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    UPDATE hypotheses h
       SET supports = (SELECT COALESCE(jsonb_agg(x), '[]'::JSONB) FROM jsonb_array_elements(h.supports) x WHERE NOT (x->>'id' IS NOT NULL AND lower(x->>'id') = ANY(v_gone)))
     WHERE h.user_id = p_user AND jsonb_typeof(h.supports) = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(h.supports) x WHERE x->>'id' IS NOT NULL AND lower(x->>'id') = ANY(v_gone));
    WITH d AS (DELETE FROM insights i
     WHERE i.user_id = p_user AND cardinality(i.supporting_observation_ids) > 0
       AND NOT EXISTS (SELECT 1 FROM unnest(i.supporting_observation_ids) o WHERE NOT (o IS NOT NULL AND o::text = ANY(v_gone)))
     RETURNING i.id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    UPDATE insights i
       SET supporting_observation_ids = ARRAY(SELECT o FROM unnest(i.supporting_observation_ids) o WHERE NOT (o IS NOT NULL AND o::text = ANY(v_gone)))
     WHERE i.user_id = p_user AND EXISTS (SELECT 1 FROM unnest(i.supporting_observation_ids) o WHERE o IS NOT NULL AND o::text = ANY(v_gone));
    WITH d AS (DELETE FROM patterns pt
     WHERE pt.user_id = p_user AND cardinality(pt.supporting_insight_ids) > 0
       AND NOT EXISTS (SELECT 1 FROM unnest(pt.supporting_insight_ids) o WHERE NOT (o IS NOT NULL AND o::text = ANY(v_gone)))
     RETURNING pt.id::text AS k)
    SELECT count(*)::int, COALESCE(array_agg(k), '{}') INTO v_n, v_ids FROM d;
    v_gone := v_gone || v_ids;
    UPDATE patterns pt
       SET supporting_insight_ids = ARRAY(SELECT o FROM unnest(pt.supporting_insight_ids) o WHERE NOT (o IS NOT NULL AND o::text = ANY(v_gone)))
     WHERE pt.user_id = p_user AND EXISTS (SELECT 1 FROM unnest(pt.supporting_insight_ids) o WHERE o IS NOT NULL AND o::text = ANY(v_gone));

    -- 6c. (159, BR.forget-mark; F265 tombstone) Mark, do not rewrite, the understanding
    --     document: a new version = the latest + `forgotten` (one tombstone: the
    --     one-line gist of what went, when, and why: p_reason, one of four codes), the
    --     deleted inferences out of inference_ids_at_version. No entry text beyond the
    --     gist. Run after 7b (160) so the people and hypotheses that went are in the gist.
    --     No model call. Nothing to mark or no document: nothing written.
    SELECT COALESCE(array_agg(c ORDER BY o), '{}') INTO v_claims FROM (
        SELECT left(t, 200) AS c, min(o) AS o FROM (
            SELECT btrim(x) AS t, o FROM unnest(c_inf || c_fact || c_goal || c_ent || c_hyp) WITH ORDINALITY AS u(x, o)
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
                        'reason', p_reason, 'claims', to_jsonb(v_claims)))),
                ARRAY(SELECT x FROM unnest(COALESCE(v_u.inference_ids_at_version, '{}')) AS x WHERE x <> ALL(v_empty_inferences)),
                'forget: ' || cardinality(v_claims) || ' claim(s) marked', NULL, NULL);
            n_marked := 1;
        END IF;
    END IF;

    -- 8. (160, review 4 H3) Replies that quoted anything this forget deleted.
    --    v_gone is not a hand list: it is every key every DELETE above
    --    RETURNED (the entry, the claims, their edges, the reference bank's
    --    saved links, goals, inferences, actions, summaries, traces, reads,
    --    turns), so a citation kind added later is covered the day its rows are
    --    deleted here. Run last, so every step has contributed.
    --    a) A companion turn (its `used`, written by reply.ts) can repeat their
    --       words: it goes. `used` is jsonb, so the schema sweep cannot see this
    --       edge; it is listed by hand in tests/forget-entry.test.ts.
    DELETE FROM conversation_turns t
     WHERE t.user_id = p_user AND t.role = 'companion' AND jsonb_typeof(t.used) = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.used) u WHERE lower(u->>'id') = ANY(v_gone));
    GET DIAGNOSTICS v_n = ROW_COUNT; n_turns := n_turns + v_n;
    --    b) (review 3 H2) Retro's thread replies (app 041's journal_messages): the
    --       message each one answered reads as silent. Dynamic: the table is the
    --       app's and may be absent.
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

    RETURN jsonb_build_object('already_gone', FALSE,
        'facts', n_facts, 'patterns', n_patterns, 'whys', n_whys, 'answers', n_answers,
        'turns', n_turns, 'inferences', n_inferences, 'actions', n_actions, 'references', n_references,
        'summaries', n_summaries, 'legacy', n_legacy, 'edges', n_edges, 'traces', n_traces, 'goals', n_goals, 'reads', n_reads, 'marked', n_marked);
END;
$$;

REVOKE ALL ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB, TEXT) TO service_role;

-- (review 4 M5) "The other forget": deleting an integration source's data. Re-declared
-- from 158's body (the last declaration; 108 then 158), with the same two reply sweeps
-- as forget_entry step 8, built from what its DELETEs RETURN (the source's entries, the
-- saved links on them, the facts left with no evidence, the aliases and entities, the
-- goal reads). The reference bank rows on those entries are deleted here, before the
-- entries, so their ids are known (142's cascade would remove them unseen). The
-- advisory lock stays AFTER the deletes, as 158 explains; the sweeps run after it.
CREATE OR REPLACE FUNCTION delete_integration_connection_data(p_user_id UUID, p_connection_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_gone TEXT[] := '{}';
    v_ids TEXT[];
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM integration_connections WHERE id = p_connection_id AND user_id = p_user_id
    ) THEN
        RAISE EXCEPTION 'integration connection not found';
    END IF;

    INSERT INTO integration_audit_events (user_id, connection_id, actor_type, event_type, event_data)
    VALUES (p_user_id, p_connection_id, 'worker', 'connection_data_deleted', '{}');

    -- (review 5 L16) The source's entries are locked first, in id order, before any row that
    -- hangs off them: forget_entry(E) locks E first too, so a forget of one of these items and
    -- this delete queue on E instead of each holding what the other needs.
    PERFORM 1 FROM raw_content
     WHERE user_id = p_user_id
       AND source_item_id IN (SELECT id FROM source_items WHERE connection_id = p_connection_id)
     ORDER BY id FOR UPDATE;

    WITH d AS (DELETE FROM entity_aliases
    WHERE user_id = p_user_id
      AND source_item_id IN (SELECT id FROM source_items WHERE connection_id = p_connection_id)
     RETURNING id::text AS k)
    SELECT COALESCE(array_agg(k), '{}') INTO v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM reference_items
    WHERE user_id = p_user_id
      AND raw_content_id IN (SELECT id FROM raw_content WHERE user_id = p_user_id
                              AND source_item_id IN (SELECT id FROM source_items WHERE connection_id = p_connection_id))
     RETURNING id::text AS k)
    SELECT COALESCE(array_agg(k), '{}') INTO v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM raw_content
    WHERE user_id = p_user_id
      AND source_item_id IN (SELECT id FROM source_items WHERE connection_id = p_connection_id)
     RETURNING id::text AS k)
    SELECT COALESCE(array_agg(k), '{}') INTO v_ids FROM d;
    v_gone := v_gone || v_ids;
    DELETE FROM integration_connections WHERE id = p_connection_id AND user_id = p_user_id;
    WITH d AS (DELETE FROM assertions a
    WHERE a.user_id = p_user_id
      AND a.assertion_kind <> 'user_confirmed'
      AND NOT EXISTS (
          SELECT 1 FROM assertion_evidence ae WHERE ae.assertion_id = a.id
      )
     RETURNING a.id::text AS k)
    SELECT COALESCE(array_agg(k), '{}') INTO v_ids FROM d;
    v_gone := v_gone || v_ids;
    WITH d AS (DELETE FROM entities e
    WHERE e.user_id = p_user_id
      AND e.entity_type <> 'identity'
      AND NOT EXISTS (SELECT 1 FROM entity_aliases ea WHERE ea.entity_id = e.id)
      AND NOT EXISTS (
          SELECT 1 FROM assertions a
          WHERE a.subject_entity_id = e.id OR a.object_entity_id = e.id
      )
     RETURNING e.id::text AS k)
    SELECT COALESCE(array_agg(k), '{}') INTO v_ids FROM d;
    v_gone := v_gone || v_ids;

    -- 158: a stored or in-flight read may hold this source's words. The lock comes
    -- AFTER the deletes above: forget_entry holds a raw_content row while it waits
    -- for this lock, so taking it first could deadlock on that row.
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || p_user_id::text, 0));
    INSERT INTO goal_forget_epoch (user_id, n) VALUES (p_user_id, 1)
        ON CONFLICT (user_id) DO UPDATE SET n = goal_forget_epoch.n + 1;
    WITH d AS (DELETE FROM goal_reads WHERE user_id = p_user_id RETURNING id::text AS k)
    SELECT COALESCE(array_agg(k), '{}') INTO v_ids FROM d;
    v_gone := v_gone || v_ids;

    -- (160) The same two reply sweeps as forget_entry step 8.
    DELETE FROM conversation_turns t
     WHERE t.user_id = p_user_id AND t.role = 'companion' AND jsonb_typeof(t.used) = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.used) u WHERE lower(u->>'id') = ANY(v_gone));
    IF to_regclass('public.journal_messages') IS NOT NULL THEN
        EXECUTE $q$
            WITH gone AS (
                DELETE FROM journal_messages t
                 WHERE t.user_id = $1 AND t.role = 'retro' AND jsonb_typeof(t.used) = 'array'
                   AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.used) u WHERE lower(u->>'id') = ANY($2))
                RETURNING t.reply_to
            )
            UPDATE journal_messages m SET reply_state = 'silent' FROM gone g WHERE m.id = g.reply_to
        $q$ USING p_user_id, v_gone;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION delete_integration_connection_data(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION delete_integration_connection_data(UUID, UUID) TO service_role;

-- The reply's companion turn (src/conversation/reply.ts), saved only if everything
-- it rests on still exists, atomically with forget_entry (review 3, M4).
-- Lock order matches forget_entry's (the entry row, then the advisory lock), so
-- the two never deadlock: the answered entry is share-locked first (the insert's
-- foreign key would take that lock anyway), then forget_entry's per-person lock.
-- Fail closed (review 4 H3): only kinds on the allow-list can be saved, each checked
-- against its table: entry/item/raw_content (raw_content), fact (assertions), answer
-- (question_answers), pattern (behavior_patterns), saved (reference_items). Any other
-- kind ('turn', 'said_today', or one added later) is refused: nothing saved. A new
-- kind needs a check here, in app 041's thread_reply_finish and in
-- tests/citation-kinds.test.ts (which fails until it has one).
--   { saved: true, id } | { saved: false }
CREATE OR REPLACE FUNCTION conversation_reply_save(p_user UUID, p_text TEXT, p_used JSONB, p_raw UUID, p_created_at TIMESTAMPTZ)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_used JSONB := COALESCE(p_used, '[]'::JSONB);
    v_id UUID;
BEGIN
    -- A `used` that isn't a list can't be checked: nothing saved (review 5 nit).
    IF p_user IS NULL OR p_text IS NULL OR btrim(p_text) = '' OR jsonb_typeof(v_used) <> 'array' THEN
        RETURN jsonb_build_object('saved', FALSE);
    END IF;
    IF p_raw IS NOT NULL THEN
        PERFORM 1 FROM raw_content WHERE id = p_raw AND user_id = p_user FOR KEY SHARE;
        IF NOT FOUND THEN RETURN jsonb_build_object('saved', FALSE); END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || p_user::text, 0));
    IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_used) u
         WHERE COALESCE(u->>'kind', '') NOT IN ('entry', 'item', 'raw_content', 'fact', 'answer', 'pattern', 'saved')
            OR ((u->>'kind') = 'saved'
                AND NOT EXISTS (SELECT 1 FROM reference_items ri WHERE ri.user_id = p_user AND ri.id::text = lower(u->>'id')))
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
