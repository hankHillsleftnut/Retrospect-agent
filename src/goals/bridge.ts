/**
 * Goals appear by themselves (BR.goals-bridge, goals V0: stated goals only).
 *
 * Nothing in the brain wrote `goals` before this: rows came only from the
 * legacy backend, so a new person had an empty goals tab while the brain
 * already knew their goals as stated_goal facts and as onboarding answers.
 * This turns those into goal rows, once each, and nothing more: no reading,
 * no inference beyond the person's stated words (founder: goals are V0).
 *
 *  - Feed A, onboarding: the onboarding answers go through the existing
 *    stated-goals call (at most 5, every quote verified) exactly once per
 *    person; each goal is a row keyed 'onboarding:<sha1 of lowercased title>'.
 *  - Feed B, entries: every active stated_goal fact becomes a row keyed
 *    'fact:<assertion id>', at most MAX_FACT_GOALS_PER_RUN per run (bounds
 *    embedding cost; the rest tomorrow).
 *  - Quit: a bridged goal whose fact a quit_or_stopped fact superseded is set
 *    to 'quit'. A stated_goal superseded by a newer stated_goal (a refinement)
 *    closes nothing; the lifecycle job merges the two rows.
 *
 * Dedupe is the existing lifecycle job (src/goals/lifecycle.ts), which runs
 * right after this in the daily job. `origin_key` is unique per person
 * (migration 156), so a re-run never double-inserts. A failed embedding skips
 * that goal this run; its key is not taken, so it retries tomorrow.
 */

import { createHash } from 'node:crypto';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks } from '../db/paged';
import { generateEmbedding } from '../services/embeddings';
import { extractStatedGoals, type StatedGoalsModel } from '../onboarding/stated-goals';
import { checkDailySpend, type SpendDecision } from '../pipelines/spend-guard';
import { recordSpend, usageLines, type SpendKind } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';

export const MAX_FACT_GOALS_PER_RUN = 20;
export const MAX_TITLE = 120;
export const QUIT_REASON = 'stopped: a later entry says you stopped';

export interface BridgeDeps {
  db?: typeof supabase;
  now?: Date;
  embed?: (text: string) => Promise<number[]>;
  /** Injected in tests; production uses the stated-goals default (one Claude call). */
  statedGoalsModel?: StatedGoalsModel;
  checkSpend?: (userId: string) => Promise<SpendDecision>;
  recordSpend?: (userId: string, kind: SpendKind, lines: CostLine[]) => Promise<number>;
}

export interface BridgeSummary {
  /** Rows made from onboarding answers this run. */
  onboarding: number;
  /** Rows made from stated_goal facts this run. */
  facts: number;
  /** Bridged goals closed as quit this run. */
  quit: number;
  /** Goals skipped this run (embedding failed); they retry tomorrow. */
  skipped: number;
}

export function onboardingKey(title: string): string {
  return `onboarding:${createHash('sha1').update(title.toLowerCase()).digest('hex')}`;
}

export function factKey(assertionId: string): string {
  return `fact:${assertionId}`;
}

/** The fact's words as a goal title: raw, else normalized, else text; trimmed and capped. */
export function titleFromFact(objectValue: unknown): string | null {
  const o = (objectValue && typeof objectValue === 'object' ? objectValue : {}) as Record<string, unknown>;
  const pick = [o.raw, o.normalized, o.text].find((v) => typeof v === 'string' && v.trim().length > 0);
  if (typeof pick !== 'string') return null;
  return pick.trim().slice(0, MAX_TITLE);
}

export async function bridgeGoals(userId: string, deps: BridgeDeps = {}): Promise<BridgeSummary> {
  const db = deps.db ?? supabase;
  const now = deps.now ?? new Date();
  const embed = deps.embed ?? generateEmbedding;
  const summary: BridgeSummary = { onboarding: 0, facts: 0, quit: 0, skipped: 0 };

  const existing = await existingKeys(db, userId);

  // ---- Feed A: onboarding answers, once per person ----
  if (![...existing].some((k) => k.startsWith('onboarding:'))) {
    const { data: profile, error: pErr } = await db.from(Tables.RAW_CONTENT)
      .select('id,content').eq('user_id', userId).eq('content_type', 'onboarding_profile')
      .order('created_at', { ascending: true }).limit(1);
    if (pErr) throw new Error(`bridgeGoals onboarding profile: ${pErr.message}`);
    const row = (profile ?? [])[0] as { id: string; content: string | null } | undefined;
    if (row && (row.content ?? '').trim()) {
      // The cap comes first: over it, no model is called (BEA.4); tomorrow retries.
      const spend = await (deps.checkSpend ?? ((u: string) => checkDailySpend(u, { db, now })))(userId);
      if (!spend.allowed) {
        console.warn(`[goals-bridge] user=${userId} onboarding goals deferred: spend limited (${spend.scope})`);
      } else {
        const result = await extractStatedGoals(row.content!, deps.statedGoalsModel);
        const lines = usageLines([{ model: result.model, usage: result.usage }]);
        await (deps.recordSpend ?? ((u: string, k: SpendKind, l: CostLine[]) => recordSpend(u, k, l, { db, now })))(userId, 'onboarding_goals', lines);
        for (const g of result.goals) {
          const key = onboardingKey(g.title);
          if (existing.has(key)) continue;
          const r = await insertGoal(db, userId, { title: g.title, description: g.description || null, origin_key: key }, embed);
          if (r === 'inserted') { summary.onboarding += 1; existing.add(key); }
          else if (r === 'skipped') summary.skipped += 1;
        }
      }
    }
  }

  // ---- Feed B: active stated_goal facts ----
  const { data: facts, error: fErr } = await db.from(Tables.ASSERTIONS)
    .select('id,object_value').eq('user_id', userId).eq('predicate', 'stated_goal')
    .eq('status', 'active').is('valid_to', null).order('created_at', { ascending: true });
  if (fErr) throw new Error(`bridgeGoals facts: ${fErr.message}`);
  let budget = MAX_FACT_GOALS_PER_RUN;
  for (const f of (facts ?? []) as Array<{ id: string; object_value: unknown }>) {
    if (budget <= 0) break;
    const key = factKey(f.id);
    if (existing.has(key)) continue;
    const title = titleFromFact(f.object_value);
    if (!title) continue;
    budget -= 1;
    const r = await insertGoal(db, userId, { title, description: null, origin_key: key }, embed);
    if (r === 'inserted') { summary.facts += 1; existing.add(key); }
    else if (r === 'skipped') summary.skipped += 1;
  }

  // ---- Quit: a bridged goal whose fact a quit_or_stopped fact superseded ----
  summary.quit = await closeQuitGoals(db, userId, now);

  if (summary.onboarding || summary.facts || summary.quit || summary.skipped) {
    console.log(`[goals-bridge] user=${userId} onboarding=${summary.onboarding} facts=${summary.facts} quit=${summary.quit} skipped=${summary.skipped}`);
  }
  return summary;
}

async function existingKeys(db: typeof supabase, userId: string): Promise<Set<string>> {
  const { data, error } = await db.from(Tables.GOALS).select('origin_key').eq('user_id', userId).not('origin_key', 'is', null);
  if (error) throw new Error(`bridgeGoals existing keys: ${error.message}`);
  return new Set(((data ?? []) as Array<{ origin_key: string | null }>).map((r) => r.origin_key).filter((k): k is string => Boolean(k)));
}

async function insertGoal(
  db: typeof supabase,
  userId: string,
  goal: { title: string; description: string | null; origin_key: string },
  embed: (text: string) => Promise<number[]>,
): Promise<'inserted' | 'skipped' | 'exists'> {
  let embedding: number[];
  try {
    embedding = await embed(goal.title);
  } catch (err) {
    // Not inserted: the key stays free, so tomorrow's run tries again.
    console.warn(`[goals-bridge] user=${userId} embedding failed, goal deferred: ${(err as Error).message}`);
    return 'skipped';
  }
  // created_at is left to the database: each insert gets its own instant, so the
  // lifecycle's "earliest stays" has a real order to go by.
  const { error } = await db.from(Tables.GOALS).insert({
    user_id: userId, title: goal.title, description: goal.description, origin_key: goal.origin_key,
    embedding, status: 'active', is_active: true,
  });
  if (error) {
    // 23505: the unique (user_id, origin_key) index; another run got there first.
    if (error.code === '23505') return 'exists';
    throw new Error(`bridgeGoals insert: ${error.message}`);
  }
  return 'inserted';
}

async function closeQuitGoals(db: typeof supabase, userId: string, now: Date): Promise<number> {
  const { data: open, error: gErr } = await db.from(Tables.GOALS)
    .select('id,origin_key').eq('user_id', userId).eq('status', 'active').like('origin_key', 'fact:%');
  if (gErr) throw new Error(`bridgeGoals open goals: ${gErr.message}`);
  const goalByFact = new Map<string, string>();
  for (const g of (open ?? []) as Array<{ id: string; origin_key: string }>) goalByFact.set(g.origin_key.slice('fact:'.length), g.id);
  if (!goalByFact.size) return 0;

  // Who superseded these facts (same person only).
  const supersededBy = new Map<string, string[]>();
  for (const ids of chunks([...goalByFact.keys()])) {
    const { data: rels, error } = await db.from(Tables.ASSERTION_RELATIONS)
      .select('from_assertion_id,to_assertion_id').eq('user_id', userId).eq('relation_type', 'supersedes').in('to_assertion_id', ids);
    if (error) throw new Error(`bridgeGoals relations: ${error.message}`);
    for (const r of (rels ?? []) as Array<{ from_assertion_id: string; to_assertion_id: string }>) {
      (supersededBy.get(r.to_assertion_id) ?? supersededBy.set(r.to_assertion_id, []).get(r.to_assertion_id)!).push(r.from_assertion_id);
    }
  }
  if (!supersededBy.size) return 0;

  // Only a quit closes a goal; a newer stated_goal is a refinement.
  const quitFacts = new Set<string>();
  const fromIds = [...new Set([...supersededBy.values()].flat())];
  for (const ids of chunks(fromIds)) {
    const { data, error } = await db.from(Tables.ASSERTIONS)
      .select('id').eq('user_id', userId).eq('predicate', 'quit_or_stopped').in('id', ids);
    if (error) throw new Error(`bridgeGoals quit facts: ${error.message}`);
    for (const a of (data ?? []) as Array<{ id: string }>) quitFacts.add(a.id);
  }

  let closed = 0;
  const at = now.toISOString();
  for (const [factId, froms] of supersededBy) {
    if (!froms.some((f) => quitFacts.has(f))) continue;
    const goalId = goalByFact.get(factId)!;
    const { error } = await db.from(Tables.GOALS)
      .update({ status: 'quit', is_active: false, status_at: at, status_reason: QUIT_REASON })
      .eq('id', goalId).eq('user_id', userId);
    if (error) throw new Error(`bridgeGoals quit: ${error.message}`);
    closed += 1;
  }
  return closed;
}
