-- 167: four read/write helpers for the brain's request paths (performance audit 16 Nov, batch P2).
--
-- 1. understanding_scores(p_user)            C7: the reply path's confidence and coverage, for ONE person.
--    The views answer_confidence (138), current_answers and domain_coverage (121) group and window over
--    everyone's answer_evidence before a user filter can apply (a filter on question_answers.user_id
--    cannot be pushed into the grouped evidence subquery). They are read on every reply. This function
--    starts from the person's own answers, so the work is the person's evidence only. Same numbers as
--    the views (tests/perf-request-paths.test.ts compares them); the views stay for every other reader.
-- 2. raw_ids_with_facts(p_user, p_ids)       C13: which of these entries already produced facts, in one
--    call instead of one LIKE query per claimed row (up to 250). Written as a byte-order range so
--    idx_assertions_user_origin_prefix (IX8 in PERF-AUDIT-1.md, text_pattern_ops) can serve it.
-- 3. raw_content_hashes(p_user, p_ids)       C14: the sha256 of each entry's text, computed where the text
--    is, instead of sending every source's full text to the brain only to hash it there.
-- 4. raw_content_set_embeddings(p_user, p_rows)  C16: one statement for a batch of embeddings instead of
--    one UPDATE per row.
--
-- Id lists are JSONB arrays (the Supabase client sends JSON; no array-literal quoting to get wrong).
--
-- Additive and idempotent: CREATE OR REPLACE only, no table, row, view or index is changed. Safe to apply
-- before or after deploying the brain: the brain falls back to the old reads while a function is missing.
-- service_role only (the brain); the functions run as the caller. NOT APPLIED: the founder applies it.
--
-- Rollback (the brain then falls back to the old reads by itself):
--   DROP FUNCTION IF EXISTS understanding_scores(UUID);
--   DROP FUNCTION IF EXISTS raw_ids_with_facts(UUID, JSONB);
--   DROP FUNCTION IF EXISTS raw_content_hashes(UUID, JSONB);
--   DROP FUNCTION IF EXISTS raw_content_set_embeddings(UUID, JSONB);

SET lock_timeout = '5s';

-- ── 1. understanding_scores ─────────────────────────────────────────────────
-- { "scores":   [{ "answer_id", "confidence", "independent_sources" }]   every answer of theirs (answer_confidence)
--   "coverage": [{ "domain_id", "label", "may_speak" }] }                every domain (domain_coverage)
CREATE OR REPLACE FUNCTION understanding_scores(p_user UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
WITH mine AS (
    SELECT a.id, a.question_id, a.status, a.user_verdict
    FROM question_answers a
    WHERE a.user_id = p_user
),
per_source AS (
    -- answer_confidence (138), for this person's answers only: one vote per independent source and stance.
    SELECT e.answer_id, e.stance, e.source_key,
           max(k.weight * power(0.5, extract(epoch FROM (NOW() - e.observed_at)) / 86400.0
                                     / COALESCE(q.half_life_days, d.half_life_days))) AS vote
    FROM mine a
    JOIN answer_evidence e ON e.answer_id = a.id
    JOIN evidence_kinds k ON k.id = e.kind_id
    JOIN canonical_questions q ON q.id = a.question_id
    JOIN question_domains d ON d.id = q.domain_id
    WHERE e.retired_at IS NULL
    GROUP BY e.answer_id, e.stance, e.source_key
),
conf AS (
    SELECT a.id AS answer_id, a.question_id, a.status, a.user_verdict,
           COALESCE(sum(ps.vote) FILTER (WHERE ps.stance = 'supports'), 0)
             / (COALESCE(sum(ps.vote), 0) + 2)                        AS confidence,
           count(*) FILTER (WHERE ps.stance = 'supports')             AS independent_sources
    FROM mine a
    LEFT JOIN per_source ps ON ps.answer_id = a.id
    GROUP BY a.id, a.question_id, a.status, a.user_verdict
),
cur AS (
    -- current_answers (121): the standing answer per question.
    SELECT DISTINCT ON (c.question_id) c.question_id, c.answer_id, c.confidence, c.user_verdict
    FROM conf c
    WHERE c.status = 'active' AND c.user_verdict IS DISTINCT FROM 'rejected'
    ORDER BY c.question_id, (c.user_verdict = 'confirmed') DESC NULLS LAST, c.confidence DESC
),
cov AS (
    -- domain_coverage (121): may we speak in this domain. No row for someone who is not in users, as in the view.
    SELECT d.id AS domain_id, d.label,
           d.always_active
             OR count(ca.answer_id) FILTER (WHERE ca.confidence >= d.confidence_floor
                                               OR ca.user_verdict = 'confirmed')::NUMERIC
                / count(q.id) >= d.speak_coverage                     AS may_speak
    FROM question_domains d
    JOIN canonical_questions q ON q.domain_id = d.id
    LEFT JOIN cur ca ON ca.question_id = q.id
    WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = p_user)
    GROUP BY d.id
)
SELECT jsonb_build_object(
    'scores', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                  'answer_id', c.answer_id, 'confidence', c.confidence, 'independent_sources', c.independent_sources))
                FROM conf c), '[]'::jsonb),
    'coverage', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                  'domain_id', v.domain_id, 'label', v.label, 'may_speak', v.may_speak))
                FROM cov v), '[]'::jsonb)
);
$$;

-- ── 2. raw_ids_with_facts ───────────────────────────────────────────────────
-- A JSONB array of the ids (as text) that already have a fact whose origin key starts 'journal:<id>:'.
-- '~>=~' and '~<~' compare bytes, so the range is exactly that prefix (';' is the byte after ':').
CREATE OR REPLACE FUNCTION raw_ids_with_facts(p_user UUID, p_ids JSONB)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
SELECT COALESCE(jsonb_agg(r.id), '[]'::jsonb)
FROM (SELECT DISTINCT lower(x) AS id FROM jsonb_array_elements_text(p_ids) AS t(x)) r
WHERE EXISTS (
    SELECT 1 FROM assertions a
    WHERE a.user_id = p_user
      AND a.origin_key ~>=~ ('journal:' || r.id || ':')
      AND a.origin_key ~<~  ('journal:' || r.id || ';')
);
$$;

-- ── 3. raw_content_hashes ───────────────────────────────────────────────────
-- { "<id>": "<sha256 hex of the text, as UTF-8>" } for this person's rows among the ids. The same value
-- the brain computed from the full text (createHash('sha256').update(content ?? '')).
CREATE OR REPLACE FUNCTION raw_content_hashes(p_user UUID, p_ids JSONB)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
SELECT COALESCE(jsonb_object_agg(rc.id::text, encode(sha256(convert_to(COALESCE(rc.content, ''), 'UTF8')), 'hex')), '{}'::jsonb)
FROM raw_content rc
WHERE rc.user_id = p_user
  AND rc.id IN (SELECT x::uuid FROM jsonb_array_elements_text(p_ids) AS t(x));
$$;

-- ── 4. raw_content_set_embeddings ───────────────────────────────────────────
-- p_rows: [{ "id": "<uuid>", "embedding": [numbers] }]. Sets each of this person's rows; answers how many.
CREATE OR REPLACE FUNCTION raw_content_set_embeddings(p_user UUID, p_rows JSONB)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count INTEGER;
BEGIN
    UPDATE raw_content rc
       SET embedding = (r.value->>'embedding')::vector
      FROM jsonb_array_elements(p_rows) AS r(value)
     WHERE rc.id = (r.value->>'id')::uuid
       AND rc.user_id = p_user
       AND jsonb_typeof(r.value->'embedding') = 'array';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION understanding_scores(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION raw_ids_with_facts(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION raw_content_hashes(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION raw_content_set_embeddings(UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION understanding_scores(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION raw_ids_with_facts(UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION raw_content_hashes(UUID, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION raw_content_set_embeddings(UUID, JSONB) TO service_role;

RESET lock_timeout;
