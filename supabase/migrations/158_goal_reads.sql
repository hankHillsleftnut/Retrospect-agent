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
  forget_seen   BIGINT NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (goal_id, version)
);

-- v1: one read series per person (NULLs are distinct in the UNIQUE above, so this enforces it).
CREATE UNIQUE INDEX IF NOT EXISTS uq_goal_reads_person_version ON goal_reads (user_id, version) WHERE goal_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_goal_reads_user_read_at ON goal_reads (user_id, read_at);

ALTER TABLE goal_reads ENABLE ROW LEVEL SECURITY;
-- service_role is in the REVOKE because Supabase's default privileges give it ALL on new tables. It inserts through the
-- guard below; the only UPDATE is the check bite's, so a stored read's words cannot be rewritten around the guard.
REVOKE ALL ON goal_reads FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON goal_reads TO service_role;
GRANT UPDATE (checked, checked_at) ON goal_reads TO service_role;

-- ----------------------------------------------------------------------------
-- The forget guard. A read takes tens of seconds (one model call) between
-- building its evidence and inserting. A forget that commits in that window
-- would otherwise be followed by an insert of the forgotten words. So:
--  * goal_forget_epoch(user_id, n): forget_entry bumps n, inside its own
--    transaction (step 6d below), for the person it forgets from;
--  * the read captures n BEFORE it builds its evidence and stores it as
--    goal_reads.forget_seen;
--  * a BEFORE INSERT trigger takes forget_entry's advisory lock (the same
--    key) and refuses the row if n has moved. Insert first: forget's 6d
--    deletes the row. Forget first: the insert sees the new n and is refused
--    (SQLSTATE GR001). The lock makes the check and the forget not interleave.
-- This also covers a read that quoted a weakened fact that still exists: it
-- is the forget itself that is detected, not a gone id.
-- 159 (BR.forget-mark) re-declares forget_entry and MUST keep the epoch bump
-- in step 6d, or the guard silently stops working (tests/goal-read.test.ts).
-- Deleting a source's data is the other forget: part 3 of this file gives
-- delete_integration_connection_data the same bump and delete.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS goal_forget_epoch (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  n       BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE goal_forget_epoch ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON goal_forget_epoch FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON goal_forget_epoch TO service_role;

CREATE OR REPLACE FUNCTION goal_reads_forget_guard() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_n BIGINT;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || NEW.user_id::text, 0));
    SELECT n INTO v_n FROM goal_forget_epoch WHERE user_id = NEW.user_id;
    IF COALESCE(v_n, 0) <> NEW.forget_seen THEN
        RAISE EXCEPTION 'goal_reads: a forget landed after the evidence was read' USING ERRCODE = 'GR001';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION goal_reads_forget_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_goal_reads_forget_guard ON goal_reads;
CREATE TRIGGER trg_goal_reads_forget_guard BEFORE INSERT ON goal_reads
  FOR EACH ROW EXECUTE FUNCTION goal_reads_forget_guard();

-- ============================================================================
-- 158 (part 2): forget_entry also removes the person's goal reads
--
-- Re-declares 157's forget_entry (same signature, so the TypeScript call and
-- 157's tests are unchanged): 157's body plus step 6d, DELETE FROM goal_reads
-- for the person, and a `reads` count in the answer. Without it a forgotten
-- entry's words live on in goal_reads.read (prose) and evidence_ids.
--
-- ORDER (pipeline/migrations.md): 157, then 158 (this), then 159
-- (BR.forget-mark), which re-declares forget_entry again and MUST be copied
-- from this file's function, not from 157, or it silently drops step 6d.
-- tests/forget-entry.test.ts (goal_reads) fails if it does.
-- Whole-person delete needs nothing here: goal_reads and goal_forget_epoch cascade from users.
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
    n_summaries INT := 0; n_legacy INT := 0; n_edges INT := 0; n_traces INT := 0; n_goals INT := 0; n_reads INT := 0; v_n INT;
    v_gone TEXT[];
    v_type TEXT;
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
            'actions', 0, 'references', 0, 'summaries', 0, 'legacy', 0, 'edges', 0, 'traces', 0, 'goals', 0, 'reads', 0);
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
            DELETE FROM goals WHERE user_id = $1
               AND (origin_key = ANY(SELECT 'fact:' || f::text FROM unnest($2::uuid[]) AS f)
                    OR ($3 = 'onboarding_profile' AND origin_key LIKE 'onboarding:%'))
        $q$ USING p_user, d_facts, v_type;
        GET DIAGNOSTICS n_goals = ROW_COUNT;
    END IF;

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

    -- A later companion reply that drew on the entry or on a claim deleted
    -- above (its `used` list, written by reply.ts) can repeat their words: it
    -- goes too. `used` is jsonb, so the schema sweep cannot see this edge; it
    -- is listed by hand in tests/forget-entry.test.ts.
    v_gone := ARRAY[p_raw::text] || d_facts::text[] || d_patterns::text[] || d_whys::text[] || d_answers::text[];
    DELETE FROM conversation_turns t
     WHERE t.user_id = p_user AND t.role = 'companion' AND jsonb_typeof(t.used) = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.used) u WHERE lower(u->>'id') = ANY(v_gone));
    GET DIAGNOSTICS v_n = ROW_COUNT; n_turns := n_turns + v_n;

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

    -- 7. The entry itself: its words, embedding, dedup key, everything on the
    --    row. Remaining evidence rows for it cascade (108, 121, 142).
    DELETE FROM raw_content WHERE id = p_raw AND user_id = p_user;

    RETURN jsonb_build_object('already_gone', FALSE,
        'facts', n_facts, 'patterns', n_patterns, 'whys', n_whys, 'answers', n_answers,
        'turns', n_turns, 'inferences', n_inferences, 'actions', n_actions, 'references', n_references,
        'summaries', n_summaries, 'legacy', n_legacy, 'edges', n_edges, 'traces', n_traces, 'goals', n_goals, 'reads', n_reads);
END;
$$;

REVOKE ALL ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) TO service_role;

COMMENT ON FUNCTION forget_entry(UUID, UUID, JSONB, JSONB) IS
    'Forget one raw_content row and every claim that rested only on it, in one transaction. Planned by src/forget/entry.ts. Counts only. 158 adds the goal_reads step.';

-- ============================================================================
-- 158 (part 3): deleting a source's data also removes the person's goal reads
--
-- Re-declares 108's delete_integration_connection_data (no later migration
-- touches it): 108's body plus the last three statements. Same reasons as
-- forget_entry's step 6d: all the person's reads go, and the epoch moves so a
-- read in flight is refused. Without it the source's words outlive the source.
-- ============================================================================

CREATE OR REPLACE FUNCTION delete_integration_connection_data(p_user_id UUID, p_connection_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM integration_connections WHERE id = p_connection_id AND user_id = p_user_id
    ) THEN
        RAISE EXCEPTION 'integration connection not found';
    END IF;

    INSERT INTO integration_audit_events (user_id, connection_id, actor_type, event_type, event_data)
    VALUES (p_user_id, p_connection_id, 'worker', 'connection_data_deleted', '{}');

    DELETE FROM entity_aliases
    WHERE user_id = p_user_id
      AND source_item_id IN (SELECT id FROM source_items WHERE connection_id = p_connection_id);
    DELETE FROM raw_content
    WHERE user_id = p_user_id
      AND source_item_id IN (SELECT id FROM source_items WHERE connection_id = p_connection_id);
    DELETE FROM integration_connections WHERE id = p_connection_id AND user_id = p_user_id;
    DELETE FROM assertions a
    WHERE a.user_id = p_user_id
      AND a.assertion_kind <> 'user_confirmed'
      AND NOT EXISTS (
          SELECT 1 FROM assertion_evidence ae WHERE ae.assertion_id = a.id
      );
    DELETE FROM entities e
    WHERE e.user_id = p_user_id
      AND e.entity_type <> 'identity'
      AND NOT EXISTS (SELECT 1 FROM entity_aliases ea WHERE ea.entity_id = e.id)
      AND NOT EXISTS (
          SELECT 1 FROM assertions a
          WHERE a.subject_entity_id = e.id OR a.object_entity_id = e.id
      );

    -- 158: a stored or in-flight read may hold this source's words. The lock comes
    -- AFTER the deletes above: forget_entry holds a raw_content row while it waits
    -- for this lock, so taking it first could deadlock on that row.
    PERFORM pg_advisory_xact_lock(hashtextextended('forget_entry:' || p_user_id::text, 0));
    INSERT INTO goal_forget_epoch (user_id, n) VALUES (p_user_id, 1)
        ON CONFLICT (user_id) DO UPDATE SET n = goal_forget_epoch.n + 1;
    DELETE FROM goal_reads WHERE user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION delete_integration_connection_data(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION delete_integration_connection_data(UUID, UUID) TO service_role;
