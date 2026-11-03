/**
 * The goal read (BR.goal-read): once a day, one strong model reads each active
 * goal's evidence, in the person's own words, and the reply is stored,
 * versioned, in `goal_reads`. Nothing is shown to anyone here; the check bite
 * (BR.goal-read.check) drops any uncited line before anything leaves the brain.
 *
 * Evidence, every item `{ id, kind, at, text }` with the stored text, never re-worded:
 *  - the goal's stated_goal fact (goals bridged from a fact) and its excerpts;
 *  - felt / emotional / said_about_self facts of the last 35 days and their excerpts;
 *  - the existing weekly said-vs-did (readSaidVsDid), one item per goal;
 *  - current answers in the `want` and `in_the_way` domains;
 *  - the person's past yes/no on hypotheses.
 * The model may cite only these ids; `cites` is filtered to them in code.
 *
 * Gates, in order, zero model calls on any skip: flag off, no active goals, a
 * read in the last 20 hours, no raw_content newer than the last read, the daily
 * spend cap. One model call per person (all goals in one prompt). A failure
 * throws a GoalReadError carrying a code only: the caller logs the code, and
 * logs never carry a goal title, excerpt or read line.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { countTokens, envInt } from '../services/token-budget';
import { checkDailySpend, type SpendDecision } from '../pipelines/spend-guard';
import { recordSpend, usageLines, type SpendKind } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { readSaidVsDid, type SaidVsDid } from '../understanding/said-vs-did';

export const READ_INTERVAL_HOURS = 20;
export const FELT_WINDOW_DAYS = 35;
export const MAX_GOALS = 12;
export const MAX_OUTPUT_TOKENS = 4000;
const HOUR = 3600e3, DAY = 864e5;
const FELT_PREDICATES = ['felt', 'emotional', 'said_about_self'];
const ANSWER_DOMAINS = ['want', 'in_the_way'];

export type Skipped = 'off' | 'no_goals' | 'read_today' | 'no_new_content' | 'spend';

/** An error whose message is a code only, so a log line can never carry a person's words. */
export class GoalReadError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'GoalReadError'; }
}

export interface EvidenceItem { id: string; kind: string; at: string; text: string; goal?: number }
export interface GoalRead {
  said: string; did: string; gap: string;
  wantOrShould: 'want' | 'should' | 'unclear'; why: string | null;
  unnamed: string | null; inTheWay: string | null; question: string | null;
  cites: string[]; guesses: string[];
}
type ModelReply = { goals?: Array<Record<string, unknown>> };

export interface ReadDeps {
  db?: typeof supabase;
  now?: Date;
  modelName?: string;
  model?: (system: string, prompt: string) => Promise<{ data: ModelReply; usage: ClaudeUsage }>;
  saidVsDid?: (userId: string) => Promise<{ goals: SaidVsDid[]; usage: ClaudeUsage }>;
  checkSpend?: (userId: string) => Promise<SpendDecision>;
  recordSpend?: (userId: string, kind: SpendKind, lines: CostLine[]) => Promise<number>;
  maxInputTokens?: number;
}

export const GOAL_READ_SYSTEM = `You read a person's goals against the evidence of their own words and their week. You are not a coach: no verdicts, no advice.
For each goal, say what they SAID, what they DID, and the GAP between the two, quoting their own words where you can.
Say whether the goal sounds like something they WANT (dejection when it slips) or SHOULD (guilt), with why, quoted; or "unclear".
Name anything they repeat but never name ("unnamed"), and what seems to be in the way ("inTheWay"), or null.
Offer at most one gentle question ("question"), or null.
Cite ONLY evidence ids given to you, in "cites". Put any line that is your guess rather than their words in "guesses".
Reply with JSON only: {"goals":[{"goal":<goal number>,"said":"","did":"","gap":"","wantOrShould":"want|should|unclear","why":null,"unnamed":null,"inTheWay":null,"question":null,"cites":[],"guesses":[]}]}`;

interface GoalRow { id: string; title: string; description: string | null; origin_key: string | null }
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
export async function buildEvidence(userId: string, goals: GoalRow[], svd: SaidVsDid[], db: typeof supabase, now: Date): Promise<EvidenceItem[]> {
  const items: EvidenceItem[] = [];
  const goalOfFact = new Map<string, number>();
  goals.forEach((g, i) => { const m = /^fact:(.+)$/.exec(g.origin_key ?? ''); if (m) goalOfFact.set(m[1]!, i + 1); });
  const since = new Date(now.getTime() - FELT_WINDOW_DAYS * DAY).toISOString();

  const stated = goalOfFact.size
    ? await rows<{ id: string; predicate: string; object_value: unknown; created_at: string }>(
      db.from(Tables.ASSERTIONS).select('id,predicate,object_value,created_at').eq('user_id', userId).in('id', [...goalOfFact.keys()]), 'stated')
    : [];
  const felt = await rows<{ id: string; predicate: string; object_value: unknown; created_at: string }>(
    db.from(Tables.ASSERTIONS).select('id,predicate,object_value,created_at').eq('user_id', userId).in('predicate', FELT_PREDICATES).eq('status', 'active').gte('created_at', since), 'felt');
  const facts = [...stated, ...felt.filter((f) => !goalOfFact.has(f.id))];
  for (const f of facts) items.push({ id: `fact:${f.id}`, kind: f.predicate === 'felt' || FELT_PREDICATES.includes(f.predicate) ? f.predicate : 'stated_goal', at: f.created_at, text: factText(f.object_value), goal: goalOfFact.get(f.id) });
  if (facts.length) {
    const ev = await rows<{ id: string; assertion_id: string; excerpt: string | null; created_at: string }>(
      db.from(Tables.ASSERTION_EVIDENCE).select('id,assertion_id,excerpt,created_at').eq('user_id', userId).in('assertion_id', facts.map((f) => f.id)), 'excerpts');
    for (const e of ev) if (e.excerpt) items.push({ id: `ex:${e.id}`, kind: 'excerpt', at: e.created_at, text: e.excerpt, goal: goalOfFact.get(e.assertion_id) });
  }

  const answers = await rows<{ answer_id: string; domain_id: string; answer: string; last_moved_at: string }>(
    db.from(Tables.CURRENT_ANSWERS).select('answer_id,domain_id,answer,last_moved_at').eq('user_id', userId).in('domain_id', ANSWER_DOMAINS), 'answers');
  for (const a of answers) items.push({ id: `ans:${a.answer_id}`, kind: `answer_${a.domain_id}`, at: a.last_moved_at, text: a.answer });

  const hyps = await rows<{ id: string; question: string; status: string; status_at: string }>(
    db.from(Tables.HYPOTHESES).select('id,question,status,status_at').eq('user_id', userId).in('status', ['confirmed', 'declined']), 'hypotheses');
  for (const h of hyps) items.push({ id: `hyp:${h.id}`, kind: 'hypothesis', at: h.status_at, text: `${h.question} (they said ${h.status === 'confirmed' ? 'yes' : 'no'})` });

  const titleToNumber = new Map(goals.map((g, i) => [g.id, i + 1]));
  for (const s of svd) {
    const n = titleToNumber.get(s.goalId);
    if (!n) continue;
    const d = s.did;
    items.push({ id: `svd:${s.goalId}`, kind: 'said_vs_did', at: s.said.lastMentionedAt ?? s.said.statedAt ?? now.toISOString(), goal: n,
      text: `stated ${s.said.statedAt}, last mentioned ${s.said.lastMentionedAt ?? 'never'}; this week ${d.hoursThisWeek}h vs usual ${d.hoursUsualWeek}h; ${d.events} calendar events, ${d.contentItems} videos${d.patterns.length ? `; patterns: ${d.patterns.join(', ')}` : ''}` });
  }
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
}

const line = (i: EvidenceItem) => `[${i.id}] (${i.kind}, ${i.at.slice(0, 10)}${i.goal ? `, goal ${i.goal}` : ''}) ${i.text}`;

/** The prompt, and the ids that made it in under the token cap (newest evidence kept first). */
export function buildPrompt(goals: GoalRow[], items: EvidenceItem[], maxInputTokens: number): { prompt: string; included: string[] } {
  const head = `GOALS\n${goals.map((g, i) => `${i + 1}. ${g.title}${g.description ? ` — ${g.description}` : ''}`).join('\n')}\n\nEVIDENCE (cite by id)\n`;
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

/** The model's reply, vetted: unknown goal numbers dropped, cites kept only if in the pack, fields coerced. */
export function vetReply(reply: ModelReply, goalCount: number, known: Set<string>): Map<number, GoalRead> {
  if (!Array.isArray(reply?.goals)) throw new GoalReadError('bad_reply');
  const out = new Map<number, GoalRead>();
  for (const g of reply.goals) {
    const n = Number(g?.goal);
    if (!Number.isInteger(n) || n < 1 || n > goalCount || out.has(n)) continue;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    out.set(n, {
      said: str(g.said) ?? '', did: str(g.did) ?? '', gap: str(g.gap) ?? '',
      wantOrShould: g.wantOrShould === 'want' || g.wantOrShould === 'should' ? g.wantOrShould : 'unclear',
      why: str(g.why), unnamed: str(g.unnamed), inTheWay: str(g.inTheWay), question: str(g.question),
      cites: [...new Set(list(g.cites).filter((c) => known.has(c)))],
      guesses: list(g.guesses),
    });
  }
  if (!out.size) throw new GoalReadError('bad_reply');
  return out;
}

export async function readGoals(userId: string, deps: ReadDeps = {}): Promise<{ goals: number; read: number; skipped: Skipped | null }> {
  if (process.env.ENABLE_GOAL_READ !== 'true') return { goals: 0, read: 0, skipped: 'off' };
  const db = deps.db ?? supabase;
  const now = deps.now ?? new Date();
  const modelName = deps.modelName ?? config.anthropic.goalReadModel;

  const goals = (await rows<GoalRow>(db.from(Tables.GOALS).select('id,title,description,origin_key').eq('user_id', userId).eq('status', 'active').order('created_at').order('id').limit(MAX_GOALS), 'goals'));
  if (!goals.length) return { goals: 0, read: 0, skipped: 'no_goals' };

  const [last] = await rows<{ read_at: string }>(db.from(Tables.GOAL_READS).select('read_at').eq('user_id', userId).order('read_at', { ascending: false }).limit(1), 'last');
  if (last && now.getTime() - Date.parse(last.read_at) < READ_INTERVAL_HOURS * HOUR) return { goals: goals.length, read: 0, skipped: 'read_today' };
  let fresh = db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId);
  if (last) fresh = fresh.gt('created_at', last.read_at);
  if (!(await rows(fresh.limit(1), 'fresh')).length) return { goals: goals.length, read: 0, skipped: 'no_new_content' };

  const decision = await (deps.checkSpend ?? ((u) => checkDailySpend(u, { now, db })))(userId);
  if (!decision.allowed) return { goals: goals.length, read: 0, skipped: 'spend' };

  const judge = deps.saidVsDid ?? (async (u: string) => { const r = await readSaidVsDid(u, db, now); return { goals: r.goals, usage: r.usage }; });
  const svd = await judge(userId).catch(() => ({ goals: [] as SaidVsDid[], usage: { inputTokens: 0, outputTokens: 0 } }));
  let usage: ClaudeUsage = { inputTokens: 0, outputTokens: 0 };
  try {
    const items = await buildEvidence(userId, goals, svd.goals, db, now);
    const { prompt, included } = buildPrompt(goals, items, deps.maxInputTokens ?? envInt('GOAL_READ_MAX_INPUT_TOKENS', 40_000));
    const call = deps.model ?? ((s, p) => claudeJsonCompletion<ModelReply>(s, p, { model: modelName, maxTokens: MAX_OUTPUT_TOKENS }));
    let reply: { data: ModelReply; usage: ClaudeUsage };
    try { reply = await call(GOAL_READ_SYSTEM, prompt); } catch { throw new GoalReadError('model_call'); }
    usage = reply.usage;
    const vetted = vetReply(reply.data, goals.length, new Set(included));

    const ids = [...vetted.keys()].map((n) => goals[n - 1]!.id);
    const prior = await rows<{ goal_id: string; version: number }>(db.from(Tables.GOAL_READS).select('goal_id,version').eq('user_id', userId).in('goal_id', ids), 'versions');
    const maxVersion = new Map<string, number>();
    for (const p of prior) maxVersion.set(p.goal_id, Math.max(maxVersion.get(p.goal_id) ?? 0, p.version));
    const runKey = `goal-read:${now.toISOString().slice(0, 10)}`;
    const inserts = [...vetted].map(([n, read]) => ({
      user_id: userId, goal_id: goals[n - 1]!.id, version: (maxVersion.get(goals[n - 1]!.id) ?? 0) + 1, run_key: runKey,
      read_at: now.toISOString(), model: modelName, evidence_ids: included, read,
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
    }));
    const { error } = await db.from(Tables.GOAL_READS).insert(inserts);
    if (error) throw new GoalReadError(`db_insert_${error.code ?? 'error'}`);
    console.log(`[goal-read] user=${userId} goals=${goals.length} items=${included.length} in=${usage.inputTokens} out=${usage.outputTokens}`);
    return { goals: goals.length, read: inserts.length, skipped: null };
  } finally {
    const lines = usageLines([{ model: modelName, usage }, { model: config.anthropic.timeCategoryModel, usage: svd.usage }]);
    if (lines.length) await (deps.recordSpend ?? recordSpend)(userId, 'goal_read', lines).catch(() => 0);
  }
}
