/**
 * Forget one entry (BR.forget, the founder's rule K7: "deleting removes
 * everything taken from it").
 *
 * Plan here, apply in the database: `planForget` walks the person's lineage
 * from the entry (retract.ts's truth maintenance, pure) and sorts every claim
 * into *delete* (its support ran only through this entry; a retired row would
 * still hold the words, so it is deleted, not retired) or *weaken* (it keeps
 * other support and loses only its edges to the entry and to the deleted
 * claims). `forget_entry` (migration 157, re-declared by 158) applies the whole plan in one
 * transaction, every statement scoped to the person, and deletes the entry
 * last; any failure rolls everything back. The plan is read outside that
 * transaction, so the function takes a per-person lock and refuses (40001) a
 * plan the rows no longer match; `forgetEntry` re-plans once.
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
  material_arrivals: 'a per-person arrival counter with no row per entry',
  // Prose the scope's rule does not cover (no raw_content column, so the sweep cannot see them). user_understanding is marked (BR.forget-mark); goal_candidates is a founder question in the PR.
  user_understanding: "marked, not deleted: a new version carries `forgotten` (BR.forget-mark), a tombstone with the deleted claims' one-line gist, when and why (F265 reason code), kept on purpose (founder, 2 Nov; F265 15 Nov: a signal of what was removed) so readers can skip them and the brain sees them read-only",
  goal_candidates: "a title, description and reasoning written by the ingest agent from observations; names no entry (supporting_observation_ids point at the legacy observations rows, which go; one accepted as a goal that goes is unlinked). Not covered by the scope's rule: founder question in the PR",
};

/**
 * Tables forget_entry (migration 157, re-declared by 158) touches; the sweep test checks the function body names each.
 * pipeline_run_traces: only the ingest traces naming the entry (inputs_snapshot.raw_content_ids) go,
 * because they hold prose (the understanding document); a podcast trace names no entry and holds the
 * episode's inputs, so it stays with the episode (the founder question in the PR).
 */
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
  'pipeline_run_traces',
  'goals',
  // 158: the goal read is prose a model wrote from the person's evidence; its evidence_ids cannot prove the
  // entry's words are absent, so every read of the person goes (migration 158's step 6d). No raw_content column.
  'goal_reads',
  // 160 (security sweep P2): the people a deleted fact named, when nothing else supports them (step 2c),
  // and what rests on deleted rows through an evidence link: hypotheses, legacy insights and patterns (step 7b).
  'entities', 'entity_aliases',
  'hypotheses', 'insights', 'patterns',
];

/**
 * Tables that reference raw_content and go with it by themselves: every foreign key they hold to raw_content
 * (and to a claim table) is ON DELETE CASCADE, so forget_entry's own deletes remove their rows and the
 * function need not name them. tests/forget-entry.test.ts checks the cascade is really there.
 */
export const GONE_BY_CASCADE: Record<string, string> = {
  goal_suggestions: "168 (SHA-108): a goal a connector suggested, with words from the person's mail or documents. It goes when its fact goes (assertion_id, cascade). When the item it was read from goes, the link is nulled and a trigger deletes the row unless the person accepted it: an accepted yes keeps no words beyond the goal's own title, and losing it would ask them again (review L1)",
};

/**
 * The tables whose rows are things retro learned (claims and what is built from them). The schema sweep
 * follows their links, not only foreign keys to raw_content (security sweep P2): a table one of these
 * references, or one that keeps a non-cascading reference to one of them, is derived and must be
 * handled, kept by rule, or listed in LINKED_NOT_DERIVED.
 */
export const CLAIM_TABLES: readonly string[] = [
  'assertions', 'behavior_patterns', 'behavior_pattern_whys', 'question_answers', 'identity_inferences',
  'hypotheses', 'insights', 'patterns', 'entities',
];

/** Linked to a claim table but not built from anyone's words (or gone with its own source), each with its reason. */
export const LINKED_NOT_DERIVED: Record<string, string> = {
  users: 'the account itself: deleted only by account deletion',
  canonical_questions: 'the fixed question bank, the same for everyone; no person\'s words',
  evidence_kinds: 'a lookup of evidence kinds; no person\'s words',
  source_items: 'an integration source item: deleted with its source (delete_integration_connection_data), never from a journal entry',
  analysis_units: 'integration analysis units: deleted with their source item; a journal entry has none',
  question_research_log: "a research run's outcome and cost: the answer link is SET NULL, and `detail` holds an error message or the dropped claims' handles and reasons, never the entry's words",
};

/**
 * References the schema sweep cannot see (jsonb, uuid[] or an un-keyed id), each handled by hand in
 * forget_entry: `conversation_turns.used` (a reply's cited claims and sources), `daily_summaries.source_ids`,
 * `identity_inferences.supporting_raw_content_ids`, `pipeline_runs.raw_content_ids`,
 * `pipeline_run_traces.inputs_snapshot.raw_content_ids`, `goals.origin_key` (156: 'fact:<assertion id>', or
 * 'onboarding:<sha1 of the title>' from the onboarding profile row). Legacy `graph_edges.to_id` may hold a dangling
 * raw id (polymorphic, no FK): nothing reads it for the entry's words.
 */
export const SWEPT_BY_HAND: readonly string[] = [
  'conversation_turns.used', 'daily_summaries.source_ids', 'identity_inferences.supporting_raw_content_ids',
  'pipeline_runs.raw_content_ids', 'pipeline_run_traces.inputs_snapshot', 'goals.origin_key',
  'hypotheses.supports', 'insights.supporting_observation_ids', 'patterns.supporting_insight_ids',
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
  deleted: { facts: number; answers: number; patterns: number; whys: number; turns: number; inferences: number; goals: number; files: number };
  weakened: number;
  /** Empty when everything went; `['files']` when storage refused (nothing in the database changed). */
  failedSteps: string[];
}

const zeros = (): ForgetReport['deleted'] => ({ facts: 0, answers: 0, patterns: 0, whys: 0, turns: 0, inferences: 0, goals: 0, files: 0 });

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
  actions: number; references: number; summaries: number; legacy: number; edges: number; traces: number; goals: number; reads?: number; marked?: number;
}

/** forget_entry's answer when the plan no longer matches the rows (serialization_failure): re-plan and call again. */
const STALE_PLAN = '40001';

/** Why something was removed: the tombstone's reason (F265). Codes only, never free text. */
export const FORGET_REASONS = ['user_deleted_entry', 'user_said_wrong', 'source_disconnected', 'account_reset'] as const;
export type ForgetReason = (typeof FORGET_REASONS)[number];

export async function forgetEntry(rawUserId: string, rawRawId: string, deps: ForgetDeps = defaultForgetDeps(), reason: ForgetReason = 'user_deleted_entry'): Promise<ForgetReport> {
  // Folders are named with the lower-case id (delete-everything.ts); the database accepts either.
  // The lineage's ids are lower-case too, and planForget matches them by exact string: an upper-case
  // entry id (Swift's uuidString) would plan nothing while the database still deleted the row.
  const userId = rawUserId.toLowerCase();
  const rawId = rawRawId.toLowerCase();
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

  // 2. Plan over the person's lineage, apply in one transaction. The plan is read outside that
  //    transaction: when the rows moved meanwhile (a claim written from the entry, another entry
  //    forgotten), forget_entry refuses it with 40001 and nothing is written; re-plan once.
  let plan!: ForgetPlan;
  let r!: Applied;
  for (let attempt = 0; ; attempt++) {
    plan = planForget(rawId, await currentEdges(userId, deps.db as typeof supabase), await inactiveClaims(userId, deps.db as typeof supabase));
    const { data, error: applyError } = await deps.db.rpc('forget_entry', { p_user: userId, p_raw: rawId, p_delete: plan.delete, p_weaken: plan.weaken, p_reason: reason });
    if (applyError?.code === STALE_PLAN && attempt === 0) { deps.log(`[forget-entry] user=${userId} plan stale, re-planning`); continue; }
    // No message: it can carry a row's text. The route answers 500 and nothing was written.
    if (applyError) throw new Error(`forgetEntry: ${applyError.code ?? 'failed'}`);
    r = data as Applied;
    break;
  }
  if (r.already_gone) return { ...gone, deleted: { ...zeros(), files } };

  const weakened = Object.values(plan.weaken).reduce((n, ids) => n + ids.length, 0);
  const deleted = { facts: r.facts, answers: r.answers, patterns: r.patterns, whys: r.whys, turns: r.turns, inferences: r.inferences, goals: r.goals, files };
  deps.log(
    `[forget-entry] user=${userId} facts=${r.facts} answers=${r.answers} patterns=${r.patterns} whys=${r.whys} turns=${r.turns}` +
    ` inferences=${r.inferences} actions=${r.actions} references=${r.references} summaries=${r.summaries} legacy=${r.legacy}` +
    ` traces=${r.traces} goals=${r.goals} reads=${r.reads ?? 0} marked=${r.marked ?? 0} edges=${r.edges} files=${files} weakened=${weakened}`,
  );
  return { forgotten: true, alreadyGone: false, deleted, weakened, failedSteps: [] };
}
