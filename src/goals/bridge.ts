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
 *    stated-goals call (at most 8, every quote verified) exactly once per
 *    person; each goal is a row keyed 'onboarding:<sha1 of lowercased title>'.
 *    The answers row is stamped metadata.goals_bridged_at once every goal is
 *    in, zero goals included, and the stamp alone says it was read. All the
 *    goals are embedded before any is inserted: a failed embedding inserts
 *    and stamps nothing, so the whole set retries tomorrow; a failed insert
 *    stamps nothing, and the retry inserts only the goals still missing.
 *    A failure in this feed is logged and never stops Feed B or the quit pass.
 *  - Feed B, entries: an active stated_goal fact that rests on something the
 *    person said or typed to Retrospect (goals/evidence-source.ts) becomes a
 *    row keyed 'fact:<assertion id>', at most MAX_FACT_GOALS_PER_RUN per run
 *    (bounds embedding cost; the rest tomorrow).
 *    A fact that rests only on what a connector brought in (mail, sent mail
 *    included; a document; calendar; any other record) is NEVER a goal row
 *    (SHA-108; F391, "Suggest, you confirm"). It becomes a row in
 *    goal_suggestions (migration 168) with its source and the words shown
 *    beside it ("a guess from your email"), keyed the same way, once. The
 *    person's yes (status 'accepted', set by the app's API) is what makes it a
 *    goal: the next run inserts the goal row and links it. A no ('dismissed')
 *    is never suggested again. An open suggestion whose fact is gone or
 *    superseded is 'withdrawn'. Until migration 168 is applied nothing is
 *    suggested, and the fact still stays out of `goals`.
 *  - Set aside: a goal row an earlier version made from such a fact is set to
 *    'expired' with SET_ASIDE_REASON (nothing is deleted; a yes on its
 *    suggestion brings it back). Only when the fact is KNOWN to rest on a
 *    connector item; a fact whose source cannot be found is left alone. And
 *    only a row the person never touched (review M1): one they turned back on,
 *    turned off, restated, edited (title or description) or that a yes made
 *    is theirs. That counts as their yes: it is recorded as an accepted
 *    suggestion, so no later run sets it aside again.
 *  - Quit: a bridged goal whose fact a quit_or_stopped fact superseded is set
 *    to 'quit'. A stated_goal superseded by a newer stated_goal (a refinement)
 *    closes nothing; the lifecycle job merges the two rows. A quit on the
 *    refined fact still closes the original: the chain of restatements is
 *    followed, and a merged copy's quit closes the row it was merged into.
 *
 * Dedupe is the existing lifecycle job (src/goals/lifecycle.ts), which runs
 * right after this in the daily job. `origin_key` is unique per person
 * (migration 156), so a re-run never double-inserts. A failed embedding skips
 * that fact goal this run; its key is not taken, so it retries tomorrow.
 */

import { createHash } from 'node:crypto';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks } from '../db/paged';
import { generateEmbedding } from '../services/embeddings';
import { extractStatedGoals, type StatedGoal, type StatedGoalsModel } from '../onboarding/stated-goals';
import { checkDailySpend, type SpendDecision } from '../pipelines/spend-guard';
import { recordSpend, usageLines, type SpendKind } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { factStandings, loadSuggestions, tableMissing, type FactStanding, type SuggestionRow } from './evidence-source';

export const MAX_FACT_GOALS_PER_RUN = 20;
export const MAX_TITLE = 120;
export const QUIT_REASON = 'stopped: a later entry says you stopped';
/** A goal row made from mail, a document or calendar before SHA-108: no longer a goal, kept as a suggestion to confirm. */
export const SET_ASIDE_REASON = 'set aside: it came from your connected data, not from something you told Retrospect. It is a suggestion until you confirm it';
export const CONFIRMED_REASON = 'confirmed: you said yes to this suggestion';
export const RESTATED_REASON = 'stated: you said it to Retrospect yourself';
/** Suggestions made per run. No embedding is paid for one, so this only bounds a first run over a large mailbox. */
export const MAX_SUGGESTIONS_PER_RUN = 50;
/** raw_content.metadata key on the onboarding_profile row: when its answers were read for goals. */
export const GOALS_BRIDGED_AT = 'goals_bridged_at';
/** How many restatements a quit is followed back through (fact A -> B -> C -> quit). */
export const MAX_SUPERSEDE_HOPS = 5;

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
  /** Suggestions made this run from facts a connector brought in (never goal rows). */
  suggested: number;
  /** Goal rows set aside this run: made from a connector fact by an earlier version. */
  setAside: number;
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

/**
 * A goal row's description (Q6). `goals` has no column for "why" or "what done looks like", and adding
 * one is not worth a migration before the goal tree replaces this shape, so what the person said is
 * kept after the description. Everything that reads a goal's description (the goal read's evidence, the
 * understanding, the app's goal list) gets it with no change.
 *
 * M3 (review of PR #176): `why` and `doneLooksLike` are the person's own verified words (stated-goals.ts),
 * and they are stored as exactly that, in quotation marks and labelled as theirs. The goal read quotes
 * from this text as "You said", so a model's paraphrase must never stand here.
 */
export function goalDescription(g: Pick<StatedGoal, 'description' | 'why' | 'doneLooksLike'>): string | null {
  const said = (label: string, words: string | undefined) => (words?.trim() ? `${label} (your words): "${words.trim()}"` : '');
  const parts = [
    // The model's sentence can never carry the mark that says "these are their words" (SHA-108): only the
    // two verified fields below do, so theirWordsIn() returns nothing a model wrote.
    g.description.replace(YOUR_WORDS_MARK, '').replace(/\s+/g, ' ').trim(),
    said('Why', g.why),
    said('Done looks like', g.doneLooksLike),
  ].filter(Boolean);
  return parts.length ? parts.join(' ') : null;
}

const YOUR_WORDS_MARK = /\(your words\)\s*:?/gi;
const YOUR_WORDS_OPEN = /(?:Why|Done looks like) \(your words\): "/g;

/**
 * The person's own verified words kept in a goal description written by goalDescription: the text inside
 * the quotation marks after each "(your words):". This is the only part of a goal row the goal read may
 * quote as "You said" (SHA-108); the title and the first sentence are a model's.
 */
export function theirWordsIn(description: string | null | undefined): string[] {
  if (!description) return [];
  const marks = [...description.matchAll(YOUR_WORDS_OPEN)];
  return marks.map((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.index! : description.length;
    return description.slice(m.index! + m[0].length, end).trim().replace(/"$/, '').trim();
  }).filter(Boolean);
}

export async function bridgeGoals(userId: string, deps: BridgeDeps = {}): Promise<BridgeSummary> {
  const db = deps.db ?? supabase;
  const now = deps.now ?? new Date();
  const embed = deps.embed ?? generateEmbedding;
  const summary: BridgeSummary = { onboarding: 0, facts: 0, quit: 0, skipped: 0, suggested: 0, setAside: 0 };

  const existing = await existingKeys(db, userId);

  // ---- Feed A: onboarding answers, once per person ----
  // The stamp alone decides: the answers row gets metadata.goals_bridged_at only
  // after every goal is in (zero goals included), so nobody is re-read every day
  // and nothing is lost behind a half-written batch. A failure anywhere in this
  // feed is logged and the fact and quit passes below still run.
  try {
    await bridgeOnboardingGoals(db, userId, now, embed, existing, summary, deps);
  } catch (err) {
    console.warn(`[goals-bridge] user=${userId} onboarding feed failed, retries tomorrow: ${(err as Error).message}`);
  }

  // ---- Feed B: active stated_goal facts ----
  const { data: facts, error: fErr } = await db.from(Tables.ASSERTIONS)
    .select('id,object_value').eq('user_id', userId).eq('predicate', 'stated_goal')
    .eq('status', 'active').is('valid_to', null).order('created_at', { ascending: true });
  if (fErr) throw new Error(`bridgeGoals facts: ${fErr.message}`);
  const live = (facts ?? []) as Array<{ id: string; object_value: unknown }>;
  // Where each fact came from decides what it may become (SHA-108). The goal rows already made from a fact
  // are asked about too, so one made from mail by an earlier version can be set aside below.
  const open = await openFactGoals(db, userId);
  const standing = await factStandings(userId, [...new Set([...live.map((f) => f.id), ...open.map((g) => g.fact)])], db, (code) => new Error(`bridgeGoals sources: ${code}`));
  // null: migration 168 is not applied, so nothing has been suggested or accepted yet.
  const suggestions = await loadSuggestions(userId, db, (code) => new Error(`bridgeGoals suggestions: ${code}`));
  const acceptedFact = (id: string) => suggestions?.get(factKey(id))?.status === 'accepted';
  const setAside = await setAsideKeys(db, userId);

  let budget = MAX_FACT_GOALS_PER_RUN;
  let suggestBudget = MAX_SUGGESTIONS_PER_RUN;
  for (const f of live) {
    const key = factKey(f.id);
    const title = titleFromFact(f.object_value);
    if (!title) continue;
    const from = standing.get(f.id);
    if (from?.told || acceptedFact(f.id)) {
      // Theirs: they told us, or they said yes to the suggestion.
      const suggestion = suggestions?.get(key);
      if (existing.has(key)) {
        // The row was set aside as a guess, and has since become theirs (a yes, or they said it to us): it comes back.
        if (setAside.has(key)) await reviveSetAsideGoal(db, userId, key, from?.told ? RESTATED_REASON : CONFIRMED_REASON, now);
        if (suggestion?.status === 'accepted' && !suggestion.goal_id) await linkSuggestion(db, userId, key, suggestion);
        continue;
      }
      if (budget <= 0) continue;
      budget -= 1;
      // A goal made on a yes carries the yes in its reason too, so it reads as theirs even without the suggestion row.
      const reason = from?.told ? null : CONFIRMED_REASON;
      const r = await insertGoal(db, userId, { title, description: null, origin_key: key, status_reason: reason, status_at: reason ? now.toISOString() : null }, embed);
      if (r === 'inserted') { summary.facts += 1; existing.add(key); }
      else if (r === 'skipped') summary.skipped += 1;
      if (r !== 'skipped' && suggestion?.status === 'accepted' && !suggestion.goal_id) await linkSuggestion(db, userId, key, suggestion);
      continue;
    }
    // Not told to us. With a known source it is a guess to confirm; with none it is nothing (fails closed).
    if (!from?.guess || !suggestions || suggestions.has(key) || suggestBudget <= 0) continue;
    suggestBudget -= 1;
    if (await insertSuggestion(db, userId, f.id, title, from)) summary.suggested += 1;
  }

  // ---- Withdraw: an open suggestion whose fact is no longer a live stated goal ----
  if (suggestions) {
    const liveKeys = new Set(live.map((f) => factKey(f.id)));
    const stale = [...suggestions.values()].filter((sg) => sg.status === 'suggested' && !liveKeys.has(sg.origin_key)).map((sg) => sg.id);
    for (const ids of chunks(stale)) {
      const { error } = await db.from(Tables.GOAL_SUGGESTIONS).update({ status: 'withdrawn', decided_at: now.toISOString() })
        .eq('user_id', userId).eq('status', 'suggested').in('id', ids);
      if (error) throw new Error(`bridgeGoals withdraw: ${error.code ?? 'error'}`);
    }
  }

  // ---- Set aside: goal rows an earlier version made from a connector fact ----
  summary.setAside = await setAsideConnectorGoals(db, userId, open, standing, acceptedFact, suggestions, now);

  // ---- Quit: a bridged goal whose fact a quit_or_stopped fact superseded ----
  summary.quit = await closeQuitGoals(db, userId, now);

  if (summary.onboarding || summary.facts || summary.quit || summary.skipped || summary.suggested || summary.setAside) {
    console.log(`[goals-bridge] user=${userId} onboarding=${summary.onboarding} facts=${summary.facts} quit=${summary.quit} skipped=${summary.skipped} suggested=${summary.suggested} set_aside=${summary.setAside}`);
  }
  return summary;
}

/**
 * Feed A. Gated on the stamp only: the answers row is read until it carries
 * metadata.goals_bridged_at. Inserts are idempotent per key (the keys already
 * in `existing` are skipped, and the unique index catches a race), so a retry
 * after a failed insert adds only the missing goals; the stamp is written only
 * after every insert succeeded. Any failure throws before the stamp, and the
 * caller logs it: the spend gate and one model call come back tomorrow.
 */
async function bridgeOnboardingGoals(
  db: typeof supabase,
  userId: string,
  now: Date,
  embed: (text: string) => Promise<number[]>,
  existing: Set<string>,
  summary: BridgeSummary,
  deps: BridgeDeps,
): Promise<void> {
  const { data: profile, error: pErr } = await db.from(Tables.RAW_CONTENT)
    .select('id,content,metadata').eq('user_id', userId).eq('content_type', 'onboarding_profile')
    .order('created_at', { ascending: true }).limit(1);
  if (pErr) throw new Error(`bridgeGoals onboarding profile: ${pErr.message}`);
  const row = (profile ?? [])[0] as { id: string; content: string | null; metadata: Record<string, unknown> | null } | undefined;
  const bridgedAt = row?.metadata && typeof row.metadata === 'object' ? row.metadata[GOALS_BRIDGED_AT] : undefined;
  if (!row || !(row.content ?? '').trim() || bridgedAt) return;

  // The cap comes first: over it, no model is called (BEA.4); tomorrow retries.
  const spend = await (deps.checkSpend ?? ((u: string) => checkDailySpend(u, { db, now })))(userId);
  if (!spend.allowed) {
    console.warn(`[goals-bridge] user=${userId} onboarding goals deferred: spend limited (${spend.scope})`);
    return;
  }
  const result = await extractStatedGoals(row.content!, deps.statedGoalsModel);
  const lines = usageLines([{ model: result.model, usage: result.usage }]);
  await (deps.recordSpend ?? ((u: string, k: SpendKind, l: CostLine[]) => recordSpend(u, k, l, { db, now })))(userId, 'onboarding_goals', lines);
  // Embed every goal before inserting any: when an embedding fails nothing is
  // inserted and nothing is stamped, so the whole set comes back tomorrow.
  const pending = result.goals.filter((g) => !existing.has(onboardingKey(g.title)));
  const vectors = await Promise.all(pending.map((g) => embed(g.title).then((v) => v, (err: Error) => {
    console.warn(`[goals-bridge] user=${userId} embedding failed, onboarding goals deferred: ${err.message}`);
    return null;
  })));
  if (vectors.some((v) => v === null)) {
    summary.skipped += pending.length;
    return;
  }
  for (const [i, g] of pending.entries()) {
    const key = onboardingKey(g.title);
    if (existing.has(key)) continue; // the same title twice in one answer
    const r = await insertGoal(db, userId, { title: g.title, description: goalDescription(g), origin_key: key }, async () => vectors[i]!);
    if (r === 'inserted') summary.onboarding += 1;
    existing.add(key); // inserted now or by another run: either way the row is there
  }
  await stampOnboardingRead(db, userId, row.id, row.metadata, now);
}

interface OpenFactGoal { id: string; fact: string; title: string; description: string | null; status_reason: string | null }

/** Active goal rows the bridge made from a fact, with the fact each came from and what tells a touched row apart. */
async function openFactGoals(db: typeof supabase, userId: string): Promise<OpenFactGoal[]> {
  const { data, error } = await db.from(Tables.GOALS).select('id,origin_key,title,description,status_reason').eq('user_id', userId).eq('status', 'active').like('origin_key', 'fact:%');
  if (error) throw new Error(`bridgeGoals fact goals: ${error.message}`);
  return ((data ?? []) as Array<{ id: string; origin_key: string; title: string; description: string | null; status_reason: string | null }>)
    .map((g) => ({ id: g.id, fact: g.origin_key.slice('fact:'.length), title: g.title, description: g.description, status_reason: g.status_reason }));
}

/**
 * Whether the person has touched a goal row the bridge made (review M1). The bridge writes a fact goal with
 * the fact's title, no description and no status reason. Anything else came from them: a status reason is
 * written only when the row was turned off or back on ("turned back on by you"), restated ("stated again"),
 * or made or brought back on a yes; a description or a title other than the fact's is their edit.
 */
export function touchedByPerson(g: Pick<OpenFactGoal, 'title' | 'description' | 'status_reason'>, factTitle: string | null): boolean {
  if (g.status_reason) return true;
  if (g.description?.trim()) return true;
  return factTitle === null || g.title.trim() !== factTitle;
}

/**
 * One suggestion from a fact a connector brought in: the title, where it came from and the words shown
 * beside it. Never a goal row. False when it was not stored: another run got there first (23505), the fact
 * or its source item was forgotten meanwhile (23503), or the table is not there yet (migration 168).
 */
async function insertSuggestion(db: typeof supabase, userId: string, factId: string, title: string, from: FactStanding): Promise<boolean> {
  const { error } = await db.from(Tables.GOAL_SUGGESTIONS).insert({
    user_id: userId, title, suggested: true, source: from.guess!.source, source_label: from.guess!.label,
    origin_key: factKey(factId), assertion_id: factId, source_raw_content_id: from.guess!.rawContentId, status: 'suggested',
  });
  if (!error) return true;
  if (error.code === '23505' || error.code === '23503' || tableMissing(error)) return false;
  throw new Error(`bridgeGoals suggestion: ${error.code ?? 'error'}`);
}

/** After a yes: the suggestion points at the goal row made from the same fact. */
async function linkSuggestion(db: typeof supabase, userId: string, key: string, suggestion: SuggestionRow): Promise<void> {
  const { data, error } = await db.from(Tables.GOALS).select('id').eq('user_id', userId).eq('origin_key', key).limit(1);
  if (error) throw new Error(`bridgeGoals link: ${error.code ?? 'error'}`);
  const goalId = ((data ?? []) as Array<{ id: string }>)[0]?.id;
  if (!goalId) return;
  const up = await db.from(Tables.GOAL_SUGGESTIONS).update({ goal_id: goalId }).eq('id', suggestion.id).eq('user_id', userId);
  if (up.error) throw new Error(`bridgeGoals link: ${up.error.code ?? 'error'}`);
}

/** The origin keys of goal rows that were set aside as guesses (and not brought back since). */
async function setAsideKeys(db: typeof supabase, userId: string): Promise<Set<string>> {
  const { data, error } = await db.from(Tables.GOALS).select('origin_key').eq('user_id', userId).eq('status', 'expired').eq('status_reason', SET_ASIDE_REASON);
  if (error) throw new Error(`bridgeGoals set-aside keys: ${error.code ?? 'error'}`);
  return new Set(((data ?? []) as Array<{ origin_key: string | null }>).map((r) => r.origin_key).filter((k): k is string => Boolean(k)));
}

/** A set-aside row that has become the person's own (a yes, or they said it to us) comes back, and only that row. */
async function reviveSetAsideGoal(db: typeof supabase, userId: string, key: string, reason: string, now: Date): Promise<void> {
  const { error } = await db.from(Tables.GOALS)
    .update({ status: 'active', is_active: true, status_at: now.toISOString(), status_reason: reason })
    .eq('user_id', userId).eq('origin_key', key).eq('status', 'expired').eq('status_reason', SET_ASIDE_REASON);
  if (error) throw new Error(`bridgeGoals revive: ${error.code ?? 'error'}`);
}

/**
 * Goal rows made from a connector fact before SHA-108 are no longer goals. Each is set to 'expired' with
 * SET_ASIDE_REASON: kept, never deleted, and brought back by a yes on its suggestion. Only when the fact is
 * known to rest on a connector item and on nothing they told us; a row with no known source is left alone,
 * and so is one the person accepted, and one another goal was merged into (its copy may be their own words).
 * A row the person touched (touchedByPerson) is theirs: it stays, and their yes is recorded on its
 * suggestion so the decision survives whatever happens to the row later (review M1).
 */
async function setAsideConnectorGoals(
  db: typeof supabase, userId: string, open: OpenFactGoal[],
  standing: Map<string, FactStanding>, acceptedFact: (id: string) => boolean,
  suggestions: Map<string, SuggestionRow> | null, now: Date,
): Promise<number> {
  const connector = open.filter((g) => { const s = standing.get(g.fact); return Boolean(s && !s.told && s.guess) && !acceptedFact(g.fact); });
  if (!connector.length) return 0;
  const factTitles = await titlesOfFacts(db, userId, connector.map((g) => g.fact));
  const candidates: OpenFactGoal[] = [];
  for (const g of connector) {
    if (!touchedByPerson(g, factTitles.get(g.fact) ?? null)) { candidates.push(g); continue; }
    if (suggestions) await recordAccepted(db, userId, g, standing.get(g.fact)!, suggestions.get(factKey(g.fact)), now);
  }
  if (!candidates.length) return 0;
  const hasCopies = new Set<string>();
  for (const ids of chunks(candidates.map((g) => g.id))) {
    const { data, error } = await db.from(Tables.GOALS).select('merged_into').eq('user_id', userId).eq('status', 'merged').in('merged_into', ids);
    if (error) throw new Error(`bridgeGoals merged copies: ${error.code ?? 'error'}`);
    for (const r of (data ?? []) as Array<{ merged_into: string | null }>) if (r.merged_into) hasCopies.add(r.merged_into);
  }
  let n = 0;
  for (const g of candidates) {
    if (hasCopies.has(g.id)) continue;
    const { data, error } = await db.from(Tables.GOALS)
      .update({ status: 'expired', is_active: false, status_at: now.toISOString(), status_reason: SET_ASIDE_REASON })
      .eq('id', g.id).eq('user_id', userId).eq('status', 'active').select('id');
    if (error) throw new Error(`bridgeGoals set aside: ${error.code ?? 'error'}`);
    n += (data ?? []).length;
  }
  return n;
}

/** The title the bridge would have given each fact's goal row (titleFromFact). */
async function titlesOfFacts(db: typeof supabase, userId: string, factIds: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const ids of chunks([...new Set(factIds)])) {
    const { data, error } = await db.from(Tables.ASSERTIONS).select('id,object_value').eq('user_id', userId).in('id', ids);
    if (error) throw new Error(`bridgeGoals fact titles: ${error.code ?? 'error'}`);
    for (const a of (data ?? []) as Array<{ id: string; object_value: unknown }>) out.set(a.id, titleFromFact(a.object_value));
  }
  return out;
}

/**
 * The person kept a connector goal as their own (they turned it back on, edited it, restated it): that is
 * their yes, recorded as an accepted suggestion linked to the row. An open suggestion becomes accepted; with
 * none, an accepted one is written. A suggestion they dismissed or that was withdrawn is left as it is (the
 * row still stays, because they touched it). A race with another run (23505) or a forgotten item (23503) is
 * not an error: the touched row stays either way.
 */
async function recordAccepted(db: typeof supabase, userId: string, g: OpenFactGoal, from: FactStanding, existing: SuggestionRow | undefined, now: Date): Promise<void> {
  const at = now.toISOString();
  // An open suggestion (also one this run just made) becomes accepted.
  const { data, error: upErr } = await db.from(Tables.GOAL_SUGGESTIONS).update({ status: 'accepted', decided_at: at, goal_id: g.id })
    .eq('user_id', userId).eq('origin_key', factKey(g.fact)).eq('status', 'suggested').select('id');
  if (upErr) { if (tableMissing(upErr)) return; throw new Error(`bridgeGoals record yes: ${upErr.code ?? 'error'}`); }
  if ((data ?? []).length || existing || !from.guess) return;
  const { error } = await db.from(Tables.GOAL_SUGGESTIONS).insert({
    user_id: userId, title: g.title, suggested: true, source: from.guess.source, source_label: from.guess.label,
    origin_key: factKey(g.fact), assertion_id: g.fact, source_raw_content_id: from.guess.rawContentId,
    status: 'accepted', decided_at: at, goal_id: g.id,
  });
  if (error && error.code !== '23505' && error.code !== '23503' && !tableMissing(error)) throw new Error(`bridgeGoals record yes: ${error.code ?? 'error'}`);
}

async function existingKeys(db: typeof supabase, userId: string): Promise<Set<string>> {
  const { data, error } = await db.from(Tables.GOALS).select('origin_key').eq('user_id', userId).not('origin_key', 'is', null);
  if (error) throw new Error(`bridgeGoals existing keys: ${error.message}`);
  return new Set(((data ?? []) as Array<{ origin_key: string | null }>).map((r) => r.origin_key).filter((k): k is string => Boolean(k)));
}

async function insertGoal(
  db: typeof supabase,
  userId: string,
  goal: { title: string; description: string | null; origin_key: string; status_reason?: string | null; status_at?: string | null },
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
    ...(goal.status_reason ? { status_reason: goal.status_reason, status_at: goal.status_at } : {}),
  });
  if (error) {
    // 23505: the unique (user_id, origin_key) index; another run got there first.
    if (error.code === '23505') return 'exists';
    throw new Error(`bridgeGoals insert: ${error.message}`);
  }
  return 'inserted';
}

/** Marks the answers as read for goals, so tomorrow's run does not call the model again. */
async function stampOnboardingRead(db: typeof supabase, userId: string, rowId: string, metadata: Record<string, unknown> | null, now: Date): Promise<void> {
  const base = metadata && typeof metadata === 'object' ? metadata : {};
  const { error } = await db.from(Tables.RAW_CONTENT)
    .update({ metadata: { ...base, [GOALS_BRIDGED_AT]: now.toISOString() } })
    .eq('id', rowId).eq('user_id', userId);
  if (error) throw new Error(`bridgeGoals onboarding stamp: ${error.message}`);
}

/**
 * A quit closes the goal whose words it ended, however many times the person
 * restated it in between. Two things sit between the goal row and the quit:
 *  - restatements: fact A was superseded by stated_goal B (a refinement), and B
 *    by the quit. The chain A -> B -> quit is followed forward through
 *    stated_goal facts, at most MAX_SUPERSEDE_HOPS hops;
 *  - merges: the lifecycle merged goal B into goal A, so B's row is 'merged'
 *    and the row to close is the one it points at (merged_into).
 * Only a row still 'active' is closed; an expired or already-quit row keeps its
 * status and reason.
 */
async function closeQuitGoals(db: typeof supabase, userId: string, now: Date): Promise<number> {
  const { data: open, error: gErr } = await db.from(Tables.GOALS)
    .select('id,origin_key,status,merged_into').eq('user_id', userId).in('status', ['active', 'merged']).like('origin_key', 'fact:%');
  if (gErr) throw new Error(`bridgeGoals open goals: ${gErr.message}`);
  const rows = (open ?? []) as Array<{ id: string; origin_key: string; status: string; merged_into: string | null }>;
  // fact id -> the goal rows a quit on that fact closes (a merged copy's merged_into).
  // The row pointed at may no longer be active; the status guard on the write decides.
  let frontier = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, fact: string, goal: string) => { const l = m.get(fact) ?? []; if (!l.includes(goal)) l.push(goal); m.set(fact, l); };
  for (const g of rows) {
    const target = g.status === 'merged' ? g.merged_into : g.id;
    if (target) add(frontier, g.origin_key.slice('fact:'.length), target);
  }
  if (!frontier.size) return 0;

  const toClose = new Set<string>();
  for (let hop = 0; hop < MAX_SUPERSEDE_HOPS && frontier.size; hop++) {
    // Who superseded these facts (same person only).
    const supersededBy: Array<{ from: string; goal: string }> = [];
    for (const ids of chunks([...frontier.keys()])) {
      const { data: rels, error } = await db.from(Tables.ASSERTION_RELATIONS)
        .select('from_assertion_id,to_assertion_id').eq('user_id', userId).eq('relation_type', 'supersedes').in('to_assertion_id', ids);
      if (error) throw new Error(`bridgeGoals relations: ${error.message}`);
      for (const r of (rels ?? []) as Array<{ from_assertion_id: string; to_assertion_id: string }>) {
        for (const goal of frontier.get(r.to_assertion_id) ?? []) supersededBy.push({ from: r.from_assertion_id, goal });
      }
    }
    if (!supersededBy.length) break;

    // A quit closes; a newer stated_goal is a restatement and the chain goes on through it.
    const predicate = new Map<string, string>();
    for (const ids of chunks([...new Set(supersededBy.map((s) => s.from))])) {
      const { data, error } = await db.from(Tables.ASSERTIONS)
        .select('id,predicate').eq('user_id', userId).in('predicate', ['quit_or_stopped', 'stated_goal']).in('id', ids);
      if (error) throw new Error(`bridgeGoals quit facts: ${error.message}`);
      for (const a of (data ?? []) as Array<{ id: string; predicate: string }>) predicate.set(a.id, a.predicate);
    }
    const next = new Map<string, string[]>();
    for (const s of supersededBy) {
      const p = predicate.get(s.from);
      if (p === 'quit_or_stopped') toClose.add(s.goal);
      else if (p === 'stated_goal') add(next, s.from, s.goal);
    }
    frontier = next;
  }

  let closed = 0;
  const at = now.toISOString();
  for (const goalId of toClose) {
    // The status guard: the row may have expired, been quit, or been merged by
    // the lifecycle between the read and this write; those keep their reason.
    const { data, error } = await db.from(Tables.GOALS)
      .update({ status: 'quit', is_active: false, status_at: at, status_reason: QUIT_REASON })
      .eq('id', goalId).eq('user_id', userId).eq('status', 'active').select('id');
    if (error) throw new Error(`bridgeGoals quit: ${error.message}`);
    closed += (data ?? []).length;
  }
  return closed;
}
