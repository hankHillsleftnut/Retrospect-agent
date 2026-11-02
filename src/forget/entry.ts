/**
 * Forget one entry (BR.forget, the founder's rule K7: "deleting removes
 * everything taken from it").
 *
 * Plan here, apply in the database: `planForget` walks the person's lineage
 * from the entry (retract.ts's truth maintenance, pure) and sorts every claim
 * into *delete* (its support ran only through this entry; a retired row would
 * still hold the words, so it is deleted, not retired) or *weaken* (it keeps
 * other support and loses only its edges to the entry and to the deleted
 * claims). `forget_entry` (migration 157) applies the whole plan in one
 * transaction, every statement scoped to the person, and deletes the entry
 * last; any failure rolls everything back.
 *
 * Files first: a stored file the row names (under the person's own prefix
 * only) is removed before the database runs, because the path lives on the
 * row. A storage failure answers `failedSteps: ['files']` and deletes no row,
 * so a retry finishes the job; a storage that no longer has the file answers
 * nothing and the retry carries on.
 *
 * Idempotent and no existence oracle: an id that is absent, already forgotten
 * or someone else's answers `alreadyGone: true` with zeros, and nothing changes.
 *
 * Counts only: the report and the log carry numbers, never text or ids
 * (the person's id in the log line, as delete-everything.ts does).
 */

import { supabase } from '../db/supabase';
import type { ClaimKind } from '../brain/lineage';
import { planRetraction, type Edge, type Node } from '../corrections/retract';
import { currentEdges, inactiveClaims } from '../corrections/apply';
import { ownsRowPath, MEDIA_BUCKET, type SweepBucket } from '../users/delete-everything';

/**
 * Tables that reference raw_content but are kept on forget, each with its
 * reason. tests/forget-entry.test.ts sweeps the schema: a table referencing
 * raw_content that is neither in HANDLED_ON_FORGET nor here fails the build.
 */
export const KEPT_ON_FORGET: Record<string, string> = {
  daily_briefs: 'an already-made output: a past brief that quoted the entry is not regenerated here (founder question in the PR)',
  podcast_episodes: 'an already-made output: a past episode script and audio are not regenerated here (founder question in the PR)',
  claim_rejections: "the person's own \"not right\" history: a key and a note they wrote, never the entry's words",
  spend_ledger: 'money spent, by kind and model: counts only, no content and no entry id',
  pipeline_run_traces: 'inputs_snapshot holds id lists and counts (ingest.ts, podcast.ts, cook0.ts); its outputs are the already-made episode',
  material_arrivals: 'a per-person arrival counter with no row per entry',
};

/** Tables forget_entry (migration 157) touches; the sweep test checks the function body names each. */
export const HANDLED_ON_FORGET: readonly string[] = [
  'raw_content',
  'assertions', 'assertion_evidence',
  'behavior_patterns', 'behavior_pattern_facts', 'behavior_pattern_whys',
  'question_answers', 'answer_evidence',
  'conversation_turns',
  'identity_inferences',
  'actions',
  'reference_items',
  'daily_summaries',
  'insight_units', 'observations', 'pipeline_runs',
];

export interface ClaimIds { facts: string[]; patterns: string[]; whys: string[]; answers: string[] }
export interface ForgetPlan { delete: ClaimIds; weaken: ClaimIds }

const emptyIds = (): ClaimIds => ({ facts: [], patterns: [], whys: [], answers: [] });
const BUCKET_OF: Record<ClaimKind, keyof ClaimIds> = { fact: 'facts', pattern: 'patterns', why: 'whys', answer: 'answers' };
const key = (n: Node) => `${n.kind}:${n.id}`;

/**
 * Sort the person's claims by what forgetting `rawId` does to them. Pure.
 *
 * `planRetraction` retires every claim whose live support ran only through the
 * entry. It never walks through claims already out of play (`inactive`), so a
 * retired fact whose words came only from this entry would survive, and so
 * would anything resting only on it; a second pass deletes any claim all of
 * whose edges now point at deleted things, until nothing changes.
 */
export function planForget(rawId: string, edges: Edge[], inactive: Set<string>): ForgetPlan {
  const target = { kind: 'raw_content' as unknown as ClaimKind, id: rawId };
  const plan = planRetraction(target, edges, inactive);
  const gone = new Set<string>(plan.retire.map((r) => key(r)));

  const byClaim = new Map<string, { claim: Edge['claim']; evidence: Node[] }>();
  for (const e of edges) {
    const k = key(e.claim);
    (byClaim.get(k) ?? byClaim.set(k, { claim: e.claim, evidence: [] }).get(k)!).evidence.push(e.evidence);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [k, c] of byClaim) {
      if (gone.has(k)) continue;
      if (c.evidence.every((n) => gone.has(key(n)))) { gone.add(k); changed = true; }
    }
  }

  const out: ForgetPlan = { delete: emptyIds(), weaken: emptyIds() };
  for (const [k, c] of byClaim) {
    if (gone.has(k)) out.delete[BUCKET_OF[c.claim.kind]].push(c.claim.id);
    else if (c.evidence.some((n) => gone.has(key(n)))) out.weaken[BUCKET_OF[c.claim.kind]].push(c.claim.id);
  }
  for (const side of [out.delete, out.weaken]) for (const b of Object.keys(side) as Array<keyof ClaimIds>) side[b] = [...new Set(side[b])].sort();
  return out;
}

export interface ForgetDeps {
  db: Pick<typeof supabase, 'from' | 'rpc'>;
  storage: (bucket: string) => Pick<SweepBucket, 'remove'>;
  log: (line: string) => void;
}

export const defaultForgetDeps = (): ForgetDeps => ({
  db: supabase,
  storage: (bucket) => supabase.storage.from(bucket) as unknown as SweepBucket,
  log: (line) => console.log(line),
});

export interface ForgetReport {
  forgotten: boolean;
  alreadyGone: boolean;
  deleted: { facts: number; answers: number; patterns: number; whys: number; turns: number; inferences: number; files: number };
  weakened: number;
  /** Empty when everything went; `['files']` when storage refused (nothing in the database changed). */
  failedSteps: string[];
}

const zeros = (): ForgetReport['deleted'] => ({ facts: 0, answers: 0, patterns: 0, whys: 0, turns: 0, inferences: 0, files: 0 });

/** The stored files a row names, held to the person's own folder (delete-everything.ts's rule). */
export function filePathsOf(userId: string, metadata: unknown): Array<{ bucket: string; path: string }> {
  if (!metadata || typeof metadata !== 'object') return [];
  const m = metadata as Record<string, unknown>;
  const bucket = typeof m.storage_bucket === 'string' ? m.storage_bucket : MEDIA_BUCKET;
  const out: Array<{ bucket: string; path: string }> = [];
  for (const k of ['storage_path', 'audio_path']) {
    const p = m[k];
    if (ownsRowPath(userId, bucket, p) && !out.some((o) => o.path === p)) out.push({ bucket, path: p });
  }
  return out;
}

interface Applied {
  already_gone: boolean;
  facts: number; patterns: number; whys: number; answers: number; turns: number; inferences: number;
  actions: number; references: number; summaries: number; legacy: number; edges: number;
}

export async function forgetEntry(rawUserId: string, rawId: string, deps: ForgetDeps = defaultForgetDeps()): Promise<ForgetReport> {
  // Folders are named with the lower-case id (delete-everything.ts); the database accepts either.
  const userId = rawUserId.toLowerCase();
  const gone: ForgetReport = { forgotten: true, alreadyGone: true, deleted: zeros(), weakened: 0, failedSteps: [] };

  const { data: row, error } = await deps.db.from('raw_content').select('id,metadata').eq('id', rawId).eq('user_id', userId).maybeSingle();
  if (error) throw new Error(`forgetEntry: read ${error.code ?? 'failed'}`);
  if (!row) return gone;

  // 1. Files, before the row that names them goes.
  let files = 0;
  const byBucket = new Map<string, string[]>();
  for (const f of filePathsOf(userId, (row as { metadata?: unknown }).metadata)) byBucket.set(f.bucket, [...(byBucket.get(f.bucket) ?? []), f.path]);
  for (const [bucket, paths] of byBucket) {
    const { data, error: storageError } = await deps.storage(bucket).remove(paths);
    if (storageError) {
      deps.log(`[forget-entry] user=${userId} files failed`);
      return { forgotten: false, alreadyGone: false, deleted: zeros(), weakened: 0, failedSteps: ['files'] };
    }
    files += (data ?? []).length;
  }

  // 2. Plan over the person's lineage, apply in one transaction.
  const plan = planForget(rawId, await currentEdges(userId, deps.db as typeof supabase), await inactiveClaims(userId, deps.db as typeof supabase));
  const { data, error: applyError } = await deps.db.rpc('forget_entry', { p_user: userId, p_raw: rawId, p_delete: plan.delete, p_weaken: plan.weaken });
  // No message: it can carry a row's text. The route answers 500 and nothing was written.
  if (applyError) throw new Error(`forgetEntry: ${applyError.code ?? 'failed'}`);
  const r = data as Applied;
  if (r.already_gone) return { ...gone, deleted: { ...zeros(), files } };

  const weakened = Object.values(plan.weaken).reduce((n, ids) => n + ids.length, 0);
  const deleted = { facts: r.facts, answers: r.answers, patterns: r.patterns, whys: r.whys, turns: r.turns, inferences: r.inferences, files };
  deps.log(
    `[forget-entry] user=${userId} facts=${r.facts} answers=${r.answers} patterns=${r.patterns} whys=${r.whys} turns=${r.turns}` +
    ` inferences=${r.inferences} actions=${r.actions} references=${r.references} summaries=${r.summaries} legacy=${r.legacy}` +
    ` edges=${r.edges} files=${files} weakened=${weakened}`,
  );
  return { forgotten: true, alreadyGone: false, deleted, weakened, failedSteps: [] };
}
