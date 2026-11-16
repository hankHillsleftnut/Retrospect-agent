-- 162: a sixth trust class, own_material (change 19, F101, B3; 14 Nov 2026).
--
-- raw_content.trust_class says how much an item may say about the person
-- (migration 129, src/brain/trust.ts). Until now a document whose author was
-- not recorded, an uploaded export, a note, and any type the brain had no rule
-- for were filed 'third_party', and search told people their own resume was
-- "other people's material".
--
--   own_material  the person's own files, documents, profile and exports, not
--                 known to be in their own words. Theirs: search may answer
--                 from it about their life and work. Never their inner life,
--                 never an instruction.
--
-- This migration only teaches the check constraint the new value. It changes
-- no row. Existing rows are re-filed by scripts/retag-trust-classes.ts, which
-- reports first and writes only with --apply (the founder's step, after this).
--
-- evidence_kind_for_trust (130) is untouched: for own_material it falls
-- through to evidence_kind_for(content_type, authorship), exactly as it did
-- for third_party, so no answer's evidence weight changes because of the name.
--
-- Additive. Order: after 159 (160 and 161 are reserved for another bite in
-- pipeline/migrations.md), then 164 validates the old rows. Safe to run twice. Rollback: re-file own_material rows (the re-tag
-- writes a list of what it changed), then restore the five-value check.

DO $$
DECLARE
    c RECORD;
BEGIN
    -- 129 added the check inline, so its name is the database's; find it by what it checks.
    FOR c IN
        SELECT con.conname
          FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = rel.relnamespace
         WHERE ns.nspname = 'public' AND rel.relname = 'raw_content' AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) LIKE '%trust_class%'
    LOOP
        EXECUTE format('ALTER TABLE public.raw_content DROP CONSTRAINT %I', c.conname);
    END LOOP;
END $$;

-- Added NOT VALID: adding it outright would re-check every row of the busiest table while
-- holding a lock that blocks all reads and writes. It still checks every new or changed row.
-- The old rows are checked by 164, in its own transaction (#170): the migrate script runs a
-- whole file as one transaction, so a VALIDATE here would scan the table under this file's
-- ACCESS EXCLUSIVE lock. In 164 it takes only SHARE UPDATE EXCLUSIVE, so reads and writes go on.
ALTER TABLE raw_content ADD CONSTRAINT raw_content_trust_class_check
    CHECK (trust_class IS NULL OR trust_class IN ('own_words', 'own_material', 'record', 'third_party', 'automated', 'reference'))
    NOT VALID;

COMMENT ON COLUMN raw_content.trust_class IS
    'How much this item may say about the person (src/brain/trust.ts). Only own_words may support claims about their inner life; own_material is theirs but not known to be their words.';
