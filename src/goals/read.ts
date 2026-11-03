/**
 * The goal read (BR.goal-read, goals v1): once a day, one strong model reads one PERSON's
 * evidence, in their own words, and the reply (four cited lines) is stored, versioned, in
 * `goal_reads`. No goal is needed. Nothing is shown to anyone here; the check bite
 * (BR.goal-read.check) drops any uncited line before anything leaves the brain.
 *
 * Evidence, every item `{ id, kind, at, text }` with the stored text, never re-worded:
 *  - the person's stated_goal facts, and felt / emotional / said_about_self facts of the last
 *    35 days, with their excerpts;
 *  - current answers in the `want` and `in_the_way` domains;
 *  - the person's past yes/no on hypotheses;
 *  - active goal titles, as plain items.
 * The model may cite only these ids; `cites` is filtered to them in code.
 *
 * Gates, in order, zero model calls on any skip: flag off, not on the allowlist
 * (GOAL_READ_USER_IDS; empty or unset means nobody), a read in the last 20 hours, no raw_content
 * newer than the last read, too little evidence, the daily spend cap. One model call per person.
 * A failure throws a GoalReadError carrying a code only: logs never carry a title, excerpt or line.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { countTokens, envInt } from '../services/token-budget';
import { checkDailySpend, type SpendDecision } from '../pipelines/spend-guard';
import { recordSpend, usageLines, type SpendKind } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';

export const READ_INTERVAL_HOURS = 20;
export const FELT_WINDOW_DAYS = 35;
export const MAX_GOALS = 12;
export const MIN_ITEMS_DEFAULT = 6;
export const MAX_OUTPUT_TOKENS = 4000;
const HOUR = 3600e3, DAY = 864e5;
const FELT_PREDICATES = ['felt', 'emotional', 'said_about_self'];
const ANSWER_DOMAINS = ['want', 'in_the_way'];

export type Skipped = 'off' | 'not_allowed' | 'read_today' | 'no_new_content' | 'too_little' | 'spend';

/** An error whose message is a code only, so a log line can never carry a person's words. */
export class GoalReadError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'GoalReadError'; }
}

export interface EvidenceItem { id: string; kind: string; at: string; text: string }
export const LINE_KEYS = ['wants', 'shootingToward', 'whereTheyAre', 'couldAchieve'] as const;
export type LineKey = (typeof LINE_KEYS)[number];
export interface ReadLine { text: string; cites: string[] }
export interface GoalRead { v: 2; lines: Partial<Record<LineKey, ReadLine>>; guesses: LineKey[] }
type ModelReply = { lines?: Record<string, unknown>; guesses?: unknown };

export interface ReadDeps {
  db?: typeof supabase;
  now?: Date;
  modelName?: string;
  model?: (system: string, prompt: string) => Promise<{ data: ModelReply; usage: ClaudeUsage }>;
  checkSpend?: (userId: string) => Promise<SpendDecision>;
  recordSpend?: (userId: string, kind: SpendKind, lines: CostLine[]) => Promise<number>;
  maxInputTokens?: number;
  minItems?: number;
  /** Eval personas (BR.goal-eval): ids that skip the allowlist. Only these ids; the list itself is never widened. */
  allowUserIds?: string[];
}

export const GOAL_READ_SYSTEM = `You read one person's own words and what they have done, and say four things in plain words, from their own evidence only:
1. wants: what this person wants.
2. shootingToward: what they are shooting towards.
3. whereTheyAre: where they are at right now.
4. couldAchieve: what they could achieve. This is always your guess.
Each is at most two sentences, in the second person ("you"), plain and warm. No verdicts, no labels or judgements about them, no advice, no instructions.
Leave a line out when the evidence is too thin for it. Cite ONLY evidence ids given to you, in "cites". couldAchieve needs at least two different cites. Put every line that is your guess rather than their words in "guesses"; couldAchieve is always in it.
Reply with JSON only: {"v":2,"lines":{"wants":{"text":"","cites":[]},"shootingToward":{"text":"","cites":[]},"whereTheyAre":{"text":"","cites":[]},"couldAchieve":{"text":"","cites":[]}},"guesses":["couldAchieve"]}`;

interface GoalRow { id: string; title: string; description: string | null; created_at: string }
type Row = Record<string, unknown>;

async function rows<T = Row>(q: PromiseLike<{ data: unknown; error: { code?: string } | null }>, what: string): Promise<T[]> {
  const { data, error } = await q;
  if (error) throw new GoalReadError(`db_${what}_${error.code ?? 'error'}`);
  return (data ?? []) as T[];
}

const factText = (v: unknown): string => {
  if (typeof v === 'string') return v;
  const o = (v ?? {}) as { raw?: unknown; normalized?: unknown };
  return typeof o.raw === 'string' ? o.raw : typeof o.normalized === 'string' ? o.normalized : JSON.stringify(v ?? '');
};

/** All the evidence for one person, newest first. */
export async function buildEvidence(userId: string, goals: GoalRow[], db: typeof supabase, now: Date): Promise<EvidenceItem[]> {
  const items: EvidenceItem[] = [];
  const since = new Date(now.getTime() - FELT_WINDOW_DAYS * DAY).toISOString();
  type Fact = { id: string; predicate: string; object_value: unknown; created_at: string };

  const stated = await rows<Fact>(
    db.from(Tables.ASSERTIONS).select('id,predicate,object_value,created_at').eq('user_id', userId).eq('predicate', 'stated_goal').eq('status', 'active'), 'stated');
  const felt = await rows<Fact>(
    db.from(Tables.ASSERTIONS).select('id,predicate,object_value,created_at').eq('user_id', userId).in('predicate', FELT_PREDICATES).eq('status', 'active').gte('created_at', since), 'felt');
  const facts = [...stated, ...felt];
  for (const f of facts) items.push({ id: `fact:${f.id}`, kind: f.predicate, at: f.created_at, text: factText(f.object_value) });
  if (facts.length) {
    const ev = await rows<{ id: string; assertion_id: string; excerpt: string | null; created_at: string }>(
      db.from(Tables.ASSERTION_EVIDENCE).select('id,assertion_id,excerpt,created_at').eq('user_id', userId).in('assertion_id', facts.map((f) => f.id)), 'excerpts');
    for (const e of ev) if (e.excerpt) items.push({ id: `ex:${e.id}`, kind: 'excerpt', at: e.created_at, text: e.excerpt });
  }

  const answers = await rows<{ answer_id: string; domain_id: string; answer: string; last_moved_at: string }>(
    db.from(Tables.CURRENT_ANSWERS).select('answer_id,domain_id,answer,last_moved_at').eq('user_id', userId).in('domain_id', ANSWER_DOMAINS), 'answers');
  for (const a of answers) items.push({ id: `ans:${a.answer_id}`, kind: `answer_${a.domain_id}`, at: a.last_moved_at, text: a.answer });

  const hyps = await rows<{ id: string; question: string; status: string; status_at: string }>(
    db.from(Tables.HYPOTHESES).select('id,question,status,status_at').eq('user_id', userId).in('status', ['confirmed', 'declined']), 'hypotheses');
  for (const h of hyps) items.push({ id: `hyp:${h.id}`, kind: 'hypothesis', at: h.status_at, text: `${h.question} (they said ${h.status === 'confirmed' ? 'yes' : 'no'})` });

  for (const g of goals) items.push({ id: `goal:${g.id}`, kind: 'goal_title', at: g.created_at, text: g.description ? `${g.title} — ${g.description}` : g.title });
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
}

const line = (i: EvidenceItem) => `[${i.id}] (${i.kind}, ${i.at.slice(0, 10)}) ${i.text}`;

/** The prompt, and the ids that made it in under the token cap (newest evidence kept first). */
export function buildPrompt(items: EvidenceItem[], maxInputTokens: number): { prompt: string; included: string[] } {
  const head = 'EVIDENCE (cite by id)\n';
  let budget = maxInputTokens - countTokens(GOAL_READ_SYSTEM) - countTokens(head);
  const kept: EvidenceItem[] = [];
  for (const i of items) {
    const cost = countTokens(line(i)) + 1;
    if (cost > budget) continue;
    budget -= cost;
    kept.push(i);
  }
  return { prompt: head + kept.map(line).join('\n'), included: kept.map((i) => i.id) };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * The model's reply, vetted: unknown line keys dropped, cites kept only if in the pack, text coerced.
 * couldAchieve needs two different known cites or it is dropped, and is always a guess. Nothing usable -> bad_reply.
 */
export function vetReply(reply: ModelReply, known: Set<string>): GoalRead {
  if (!reply || typeof reply.lines !== 'object' || reply.lines === null || Array.isArray(reply.lines)) throw new GoalReadError('bad_reply');
  const lines: Partial<Record<LineKey, ReadLine>> = {};
  for (const key of LINE_KEYS) {
    const raw = reply.lines[key] as { text?: unknown; cites?: unknown } | undefined;
    const text = str(raw?.text);
    if (!text) continue;
    const cites = [...new Set((Array.isArray(raw?.cites) ? raw.cites : []).filter((c): c is string => typeof c === 'string' && known.has(c)))];
    if (key === 'couldAchieve' && cites.length < 2) continue;
    lines[key] = { text, cites };
  }
  const present = LINE_KEYS.filter((k) => lines[k]);
  if (!present.length) throw new GoalReadError('bad_reply');
  const said = Array.isArray(reply.guesses) ? reply.guesses : [];
  const guesses = present.filter((k) => k === 'couldAchieve' || said.includes(k));
  return { v: 2, lines, guesses };
}

/** GOAL_READ_USER_IDS: comma list; empty or unset means nobody. */
export const allowedIds = (): Set<string> => new Set((process.env.GOAL_READ_USER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean));

export async function readGoals(userId: string, deps: ReadDeps = {}): Promise<{ goals: number; read: number; skipped: Skipped | null }> {
  if (process.env.ENABLE_GOAL_READ !== 'true') return { goals: 0, read: 0, skipped: 'off' };
  if (!allowedIds().has(userId) && !(deps.allowUserIds ?? []).includes(userId)) return { goals: 0, read: 0, skipped: 'not_allowed' };
  const db = deps.db ?? supabase;
  const now = deps.now ?? new Date();
  const modelName = deps.modelName ?? config.anthropic.goalReadModel;

  const [last] = await rows<{ read_at: string }>(db.from(Tables.GOAL_READS).select('read_at').eq('user_id', userId).is('goal_id', null).order('read_at', { ascending: false }).limit(1), 'last');
  if (last && now.getTime() - Date.parse(last.read_at) < READ_INTERVAL_HOURS * HOUR) return { goals: 0, read: 0, skipped: 'read_today' };
  let fresh = db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId);
  if (last) fresh = fresh.gt('created_at', last.read_at);
  if (!(await rows(fresh.limit(1), 'fresh')).length) return { goals: 0, read: 0, skipped: 'no_new_content' };

  const goals = await rows<GoalRow>(db.from(Tables.GOALS).select('id,title,description,created_at').eq('user_id', userId).eq('status', 'active').order('created_at').order('id').limit(MAX_GOALS), 'goals');
  const items = await buildEvidence(userId, goals, db, now);
  if (items.length < (deps.minItems ?? envInt('GOAL_READ_MIN_ITEMS', MIN_ITEMS_DEFAULT))) return { goals: goals.length, read: 0, skipped: 'too_little' };

  const decision = await (deps.checkSpend ?? ((u) => checkDailySpend(u, { now, db })))(userId);
  if (!decision.allowed) return { goals: goals.length, read: 0, skipped: 'spend' };

  let usage: ClaudeUsage = { inputTokens: 0, outputTokens: 0 };
  try {
    const { prompt, included } = buildPrompt(items, deps.maxInputTokens ?? envInt('GOAL_READ_MAX_INPUT_TOKENS', 40_000));
    const call = deps.model ?? ((s, p) => claudeJsonCompletion<ModelReply>(s, p, { model: modelName, maxTokens: MAX_OUTPUT_TOKENS }));
    let reply: { data: ModelReply; usage: ClaudeUsage };
    try { reply = await call(GOAL_READ_SYSTEM, prompt); } catch { throw new GoalReadError('model_call'); }
    usage = reply.usage;
    const read = vetReply(reply.data, new Set(included));

    const prior = await rows<{ version: number }>(db.from(Tables.GOAL_READS).select('version').eq('user_id', userId).is('goal_id', null).order('version', { ascending: false }).limit(1), 'versions');
    const { error } = await db.from(Tables.GOAL_READS).insert({
      user_id: userId, goal_id: null, version: (prior[0]?.version ?? 0) + 1, run_key: `goal-read:${now.toISOString().slice(0, 10)}`,
      read_at: now.toISOString(), model: modelName, evidence_ids: included, read,
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
    });
    if (error) throw new GoalReadError(`db_insert_${error.code ?? 'error'}`);
    console.log(`[goal-read] user=${userId} goals=${goals.length} items=${included.length} lines=${Object.keys(read.lines).length} in=${usage.inputTokens} out=${usage.outputTokens}`);
    return { goals: goals.length, read: 1, skipped: null };
  } finally {
    const lines = usageLines([{ model: modelName, usage }]);
    if (lines.length) await (deps.recordSpend ?? recordSpend)(userId, 'goal_read', lines).catch(() => 0);
  }
}
