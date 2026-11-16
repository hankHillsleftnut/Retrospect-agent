#!/usr/bin/env tsx
/**
 * Re-file rows that an older rule called "someone else" (change 19, F101, B3).
 *
 * FOUNDER STEP. PROTECTED. Never run by an agent, never run in CI.
 * It changes whose data counts as the person's in the database it is pointed at.
 *
 *   npm run retag:trust                                   report only: what would change, as counts
 *   npm run retag:trust -- --user <id>                    report for one person
 *   npm run retag:trust -- --apply --confirm-host <host>  write; <host> must be the database's own host
 *   npm run retag:trust -- --undo <file> --confirm-host <host>   put back exactly what a run changed
 *   --scope all        also re-file stamped rows of other classes that the rules now file differently
 *                      (default: only rows filed third_party)
 *
 * Order: apply migration 162 first (the database must accept own_material),
 * deploy the brain, run the report, read it, then --apply. Every --apply
 * writes its planned change list (ids and class names, never content) to
 * scripts/outputs/ BEFORE it changes a row, so a run that stops part-way can
 * still be undone with --undo.
 *
 * Afterwards, once, so answers weigh re-filed evidence by its new class
 * (the same statement as migration 137; safe to repeat). Note: after it, a
 * draft counts as mail the person wrote, though it was never sent.
 *
 *   UPDATE answer_evidence e
 *   SET kind_id = evidence_kind_for_trust(rc.content_type, rc.authorship, rc.trust_class)
 *   FROM raw_content rc
 *   WHERE e.raw_content_id = rc.id AND rc.trust_class IS NOT NULL
 *     AND e.kind_id IS DISTINCT FROM evidence_kind_for_trust(rc.content_type, rc.authorship, rc.trust_class);
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, optBool, optStr } from './_args';
import { config } from '../src/config';
import { retagTrustClasses, undoRetag, type RetagChange, type RetagScope } from '../src/brain/trust-retag';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A flag that takes a value must have one: `--user` with nothing after it (an empty shell variable) is an error, never "everyone". */
function valueOf(args: Record<string, string | boolean>, name: string): string | undefined {
  if (!(name in args)) return undefined;
  const v = args[name];
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`--${name} needs a value; it was given without one. Nothing was read or written.`);
  return v.trim();
}

async function main() {
  const args = parseArgs();
  const host = new URL(config.supabase.url).host;
  const apply = optBool(args, 'apply');
  const undo = valueOf(args, 'undo');
  const userId = valueOf(args, 'user');
  const scope = (valueOf(args, 'scope') ?? 'third_party') as RetagScope;
  if (scope !== 'third_party' && scope !== 'all') throw new Error('--scope is third_party or all');
  if (userId !== undefined && !UUID.test(userId)) throw new Error('--user is not a person\'s id. Nothing was read or written.');

  console.log(`[retag] database host: ${host}`);
  if ((apply || undo) && optStr(args, 'confirm-host') !== host) {
    console.error(`[retag] refusing to write: pass --confirm-host ${host} to say this is the database you mean.`);
    process.exit(1);
  }

  if (undo) {
    const list = JSON.parse(readFileSync(undo, 'utf8')) as { host?: string; changes: RetagChange[] };
    // A list made against one database is never replayed on another.
    if (list.host !== host) throw new Error(`this change list was made on ${list.host ?? 'an unknown host'}, not ${host}. Nothing was written.`);
    const n = await undoRetag(list.changes);
    console.log(`[retag] undo: put back ${n} of ${list.changes.length} rows (the rest were never changed, or have changed since, and were left alone)`);
    return;
  }

  let file: string | null = null;
  const report = await retagTrustClasses({
    apply, scope, userId,
    // Saved before the first write: a run that fails part-way leaves a list --undo can use.
    beforeWrite: (planned) => {
      const dir = join(__dirname, 'outputs');
      mkdirSync(dir, { recursive: true });
      file = join(dir, `retag-trust-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
      writeFileSync(file, JSON.stringify({ host, scope, at: new Date().toISOString(), planned: true, changes: planned }, null, 1));
      console.log(`[retag] planned change list saved before writing: ${file}`);
    },
  }).catch((err) => {
    if (file) console.error(`[retag] stopped part-way. To put back what was changed: --undo ${file} --confirm-host ${host}`);
    throw err;
  });
  console.log(`[retag] scope=${report.scope}${userId ? ' one person' : ' everyone'} scanned=${report.scanned} would_change=${report.changes.length}`);
  for (const [k, n] of Object.entries(report.summary)) console.log(`[retag]   ${k}: ${n}`);
  if (!report.applied) {
    console.log('[retag] report only. Nothing was written. Add --apply --confirm-host <host> to write.');
    return;
  }
  console.log(`[retag] written=${report.written} skipped=${report.skipped} change list: ${file}`);
  console.log('[retag] now run the answer_evidence statement at the top of this file, once.');
}

main().catch((err) => {
  console.error(`[retag] failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
