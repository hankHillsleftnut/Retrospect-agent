-- ============================================================================
-- 157: forget one entry, and everything learned only from it (BR.forget, K7)
--
-- Goal: "deleting removes everything taken from it". Deleting the raw_content
-- row alone is a half-delete: the evidence rows cascade, but the claims built
-- from the entry keep their words (assertions, behavior_patterns,
-- behavior_pattern_whys), the person's conversation turn keeps its text
-- (150: SET NULL), identity_inferences keep the id in an un-keyed array (102),
-- and an action proposed from the entry keeps its preview (151: SET NULL).
--
-- Pattern of 152: TypeScript plans (src/forget/entry.ts, over the lineage in
-- claim_edges), one function applies, in one transaction. Every statement is
-- scoped to p_user, so a plan naming another person's rows changes nothing.
-- A raw id that is not this person's (absent, already forgotten, someone
-- else's) returns already_gone and touches nothing: idempotent, and no
-- existence oracle across people.
--
-- p_delete / p_weaken: { facts: [uuid], patterns: [uuid], whys: [uuid], answers: [uuid] }
--   delete  claims whose support ran only through this entry: the rows go,
--           with their evidence (a retired row would still hold the words)
--   weaken  claims with other support: they lose only their edges to this
--           entry and to the deleted claims (excerpts go with the edge rows);
--           nothing raises their confidence
--
-- Kept, by rule (src/forget/entry.ts KEPT_ON_FORGET): past briefs and
-- episodes (already-made outputs), claim_rejections (the person's own "not
-- right" history), spend_ledger and pipeline_run_traces (counts and ids only).
--
-- SECURITY DEFINER, search_path pinned, executable by service_role only.
-- Additive: no table changes.
-- ============================================================================

CREATE OR REPLACE FUNCTION forget_entry(p_user UUID, p_raw UUID, p_delete JSONB, p_weaken JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
    n_summaries INT := 0; n_legacy INT := 0; n_edges INT := 0; v_n INT;
BEGIN
    IF p_user IS NULL OR p_raw IS NULL THEN
        RAISE EXCEPTION 'forget_entry: p_user and p_raw are required' USING ERRCODE = '22023';
    END IF;

    -- This person's row, locked for the rest of the transaction. Absent, already
    -- forgotten or someone else's: the same answer, and nothing changes.
    PERFORM 1 FROM raw_content WHERE id = p_raw AND user_id = p_user FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('already_gone', TRUE,
            'facts', 0, 'patterns', 0, 'whys', 0, 'answers', 0, 'turns', 0, 'inferences', 0,
            'actions', 0, 'references', 0, 'summaries', 0, 'legacy', 0, 'edges', 0);
    END IF;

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

    -- 3. The words: the person's turn(s) for this entry, and the companion
    --    reply that answered each (the next companion row before the next
    --    person row). 150 would only SET NULL and keep the text.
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
       AND (t.id IN (SELECT id FROM mine) OR t.id IN (SELECT id FROM replies WHERE id IS NOT NULL));
    GET DIAGNOSTICS n_turns = ROW_COUNT;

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
    DELETE FROM identity_inferences WHERE user_id = p_user AND id = ANY(v_empty_inferences);
    GET DIAGNOSTICS n_inferences = ROW_COUNT;

    -- 5. Actions: one proposed from this entry and not yet carried out goes
    --    (its preview is the entry's words); a done, rejected, undone or
    --    failed one keeps its ledger line, unlinked (151's statuses).
    DELETE FROM actions
     WHERE user_id = p_user AND origin_raw_content_id = p_raw AND status IN ('proposed', 'approved');
    GET DIAGNOSTICS n_actions = ROW_COUNT;
    UPDATE actions SET origin_raw_content_id = NULL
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

    -- 7. The entry itself: its words, embedding, dedup key, everything on the
    --    row. Remaining evidence rows for it cascade (108, 121, 142).
    DELETE FROM raw_content WHERE id = p_raw AND user_id = p_user;

    RETURN jsonb_build_object('already_gone', FALSE,
        'facts', n_facts, 'patterns', n_patterns, 'whys', n_whys, 'answers', n_answers,
        'turns', n_turns, 'inferences', n_inferences, 'actions', n_actions, 'references', n_references,
        'summaries', n_summaries, 'legacy', n_legacy, 'edges', n_edges);
END;
$$;

REVOKE ALL ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) TO service_role;

COMMENT ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) IS
    'Forget one raw_content row and every claim that rested only on it, in one transaction. Planned by src/forget/entry.ts. Counts only.';
