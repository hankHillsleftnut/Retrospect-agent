-- 164: check the old rows against 162's trust_class constraint (#170, CodeRabbit; 15 Nov 2026).
--
-- 162 adds raw_content_trust_class_check NOT VALID. The migrate script
-- (src/db/migrate.ts) runs each file in one transaction, so validating in 162
-- would scan raw_content while 162's ALTER TABLE still holds ACCESS EXCLUSIVE,
-- blocking every read and write. On its own here, VALIDATE CONSTRAINT takes
-- only SHARE UPDATE EXCLUSIVE: reads and writes go on during the scan.
--
-- Nothing else goes in this file: any other DDL on raw_content in the same
-- transaction would take the heavy lock back.
--
-- Additive: changes no row, only marks the constraint as checked. Every
-- existing value is already one of the six (129 allowed five of them; 162
-- adds own_material), so it cannot fail on data. Order: after 162. If 162 is
-- not applied yet it does nothing. Safe to run twice (validating a validated
-- constraint is a no-op). Rollback: none needed; dropping 162's constraint
-- removes it.

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM pg_constraint con
          JOIN pg_class rel ON rel.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = rel.relnamespace
         WHERE ns.nspname = 'public' AND rel.relname = 'raw_content'
           AND con.conname = 'raw_content_trust_class_check' AND NOT con.convalidated
    ) THEN
        ALTER TABLE public.raw_content VALIDATE CONSTRAINT raw_content_trust_class_check;
    END IF;
END $$;
