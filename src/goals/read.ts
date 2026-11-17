/**
 * The goal read (BR.goal-read, goals v1): once a day, one strong model reads one PERSON's
 * evidence, in their own words, and the reply (four cited lines) is stored, versioned, in
 * `goal_reads`. No goal is needed. Nothing is shown to anyone here; the check bite
 * (BR.goal-read.check) drops any uncited line before anything leaves the brain.
 *
 * Evidence, every item `{ id, kind, at, text }` with the stored text, never re-worded:
 *  - the person's stated_goal facts, and felt / emotional / said_about_self facts of the last
 *    35 days, with their excerpts. Each is sorted by where it came from (goals/evidence-source.ts, SHA-108):
 *    a fact that rests on something they said or typed to Retrospect is evidence; one that rests only on
 *    mail (sent mail too), a document, calendar or another record is BACKGROUND, and so is each excerpt
 *    read from such an item (F391: connectors only suggest);
 *  - current answers in the `want` and `in_the_way` domains, when they rest only on what the person said or
 *    typed (journal, conversation, onboarding, a confirmation). One that mail, a document, calendar or any
 *    other record supports is BACKGROUND instead (H1, F391: connectors only suggest);
 *  - BACKGROUND (Q5): current answers in the `who` and `do` domains (who they are, a normal week, what
 *    changed). Shown so the lines fit the person's life; never quoted, never what a want rests on, never
 *    counted toward "enough evidence", and capped (GOAL_READ_CONTEXT_TOKENS) so it cannot crowd their words out;
 *  - the person's past yes/no on hypotheses;
 *  - active goal titles, as plain items. A goal the bridge made from a fact that was not told to us is
 *    BACKGROUND unless the person accepted it as a suggestion (goal_suggestions, migration 168).
 * The model may cite only these ids; `cites` is filtered to them in code.
 *
 * What may be QUOTED as "You said" is narrower than what may be cited (`own` on an item): only an excerpt
 * read from something they said or typed to us, and the words a goal row keeps as theirs (bridge.ts,
 * "(your words)"). A fact's text, an answer, a hypothesis and a goal title or description were written by
 * a model: they can be cited, never quoted.
 *
 * Gates, in order, zero model calls on any skip: flag off (ENABLE_GOAL_READ), not someone who may be
 * read (their own ambient switch off, or the master off and not on the extra list GOAL_READ_USER_IDS; see mayBeRead), a read in the last
 * 20 hours, no raw_content newer than the last read, too little evidence, the daily spend cap. One
 * model call per person.
 * A failure throws a GoalReadError carrying a code only: logs never carry a title, excerpt or line.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { claudeCompletion, extractJsonBlock, type ClaudeUsage } from '../services/anthropic';
import { chunks, selectAll } from '../db/paged';
import { countTokens, envInt } from '../services/token-budget';
import { checkDailySpend, type SpendDecision } from '../pipelines/spend-guard';
import { recordSpend, usageLines, type SpendKind } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { checkRead, type CheckResult } from './read-check';
import { masterOff } from '../ambient/switch';
import { acceptedFactIds, factStandings } from './evidence-source';
import { theirWordsIn } from './bridge';

export const READ_INTERVAL_HOURS = 20;
export const FELT_WINDOW_DAYS = 35;
export const MAX_GOALS = 12;
export const MIN_ITEMS_DEFAULT = 6;
export const MAX_OUTPUT_TOKENS = 4000;
const HOUR = 3600e3, DAY = 864e5;
const FELT_PREDICATES = ['felt', 'emotional', 'said_about_self'];
const ANSWER_DOMAINS = ['want', 'in_the_way'];
/**
 * Background answers (Q5, F390): who they are (work, what they are building, stage of life, where they
 * live) and what they actually do (a normal week, what they reliably do or skip, what changed in the last
 * month). These come largely from records (calendar, profiles), not from the person saying what they want,
 * so the trust rule holds in code, not only in the prompt (see isContextKind's callers): a background item
 * can be cited, but it is never quoted, and `wants` / `shootingToward` cannot rest on one.
 */
export const CONTEXT_DOMAINS = ['who', 'do'];
/** Tokens of background shown at most (GOAL_READ_CONTEXT_TOKENS). About 12 answers of 400 characters fit. */
export const CONTEXT_MAX_TOKENS_DEFAULT = 2_000;
/**
 * What a `want` / `in_the_way` answer must rest on to count as the person's own evidence (review of PR #176,
 * H1; F391): things they said or typed to us. A journal entry or voice note, a conversation (their own turns),
 * an onboarding answer, something they confirmed. Mail (sent mail too), documents, profiles, calendar, patterns
 * and every other record are NOT here: connectors may only suggest, so an answer any of them supports is
 * background and is never quoted or what a want rests on.
 */
export const SPOKEN_OR_TYPED_KINDS: ReadonlySet<string> = new Set(['journal', 'onboarding', 'confirmation']);
/** The kind of a `want` / `in_the_way` answer that does not rest only on what the person said or typed. */
export const backgroundAnswerKind = (domainId: string): string => `answer_${domainId}_background`;
const CONTEXT_KINDS = new Set([...CONTEXT_DOMAINS.map((d) => `answer_${d}`), ...ANSWER_DOMAINS.map(backgroundAnswerKind)]);
/**
 * The kind of a fact, excerpt or goal that did not come from something the person said or typed to us
 * (SHA-108): `stated_goal_background`, `excerpt_background`, `goal_title_background`, ...
 */
export const backgroundKind = (kind: string): string => `${kind}_background`;
/** A background item: shown for context, never the person's own words about what they want. */
export const isContextKind = (kind: string): boolean => CONTEXT_KINDS.has(kind) || kind.endsWith('_background');

/**
 * The kind each answer is shown as. `who` / `do` answers are always background. A `want` / `in_the_way`
 * answer is the person's own evidence only when it has live supporting evidence and ALL of it is something
 * they said or typed (SPOKEN_OR_TYPED_KINDS); one mail, document or calendar entry among its support makes it
 * background, and so does having no support at all (fail closed). A failed read throws: nothing is guessed.
 */
export async function answerKinds(userId: string, answers: Array<{ answer_id: string; domain_id: string }>, db: typeof supabase): Promise<Map<string, string>> {
  const kinds = new Map<string, string>();
  const own = answers.filter((a) => ANSWER_DOMAINS.includes(a.domain_id));
  const support = new Map<string, string[]>();
  for (const part of chunks(own.map((a) => a.answer_id))) {
    const ev = await selectAll<{ answer_id: string; kind_id: string }>(async (from, to) => {
      const r = await db.from(Tables.ANSWER_EVIDENCE).select('id,answer_id,kind_id').eq('user_id', userId).in('answer_id', part)
        .eq('stance', 'supports').is('retired_at', null).order('id').range(from, to);
      return r.error ? { data: null, error: { message: `db_answer_evidence_${r.error.code ?? 'error'}` } } : r;
    }).catch((e: Error) => { throw new GoalReadError(e.message.startsWith('db_') ? e.message : 'db_answer_evidence_error'); });
    for (const e of ev) support.set(e.answer_id, [...(support.get(e.answer_id) ?? []), e.kind_id]);
  }
  for (const a of answers) {
    const rests = support.get(a.answer_id) ?? [];
    const spoken = rests.length > 0 && rests.every((k) => SPOKEN_OR_TYPED_KINDS.has(k));
    kinds.set(a.answer_id, ANSWER_DOMAINS.includes(a.domain_id) && !spoken ? backgroundAnswerKind(a.domain_id) : `answer_${a.domain_id}`);
  }
  return kinds;
}
/** The lines that say what the person wants: they rest on the person's own evidence, never on background. */
export const OWN_EVIDENCE_LINES: ReadonlySet<string> = new Set(['wants', 'shootingToward']);

export type Skipped = 'off' | 'not_allowed' | 'read_today' | 'no_new_content' | 'too_little' | 'spend' | 'forgotten';

/** An error whose message is a code only, so a log line can never carry a person's words. */
export class GoalReadError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'GoalReadError'; }
}

/** `own`: the part of `text` that is the person's own words, said or typed to us. Only this may be quoted. */
export interface EvidenceItem { id: string; kind: string; at: string; text: string; own?: string }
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
  /** The raw model call (text + usage); the default parses it here so a reply that will not parse is still paid for. */
  complete?: (system: string, prompt: string) => Promise<{ text: string; usage: ClaudeUsage }>;
  checkSpend?: (userId: string, reserveUsd?: number) => Promise<SpendDecision>;
  /**
   * Dollars to count as already spent when the cap is asked (L2): the expected cost of work running for this
   * person beside the read that has not recorded its cost yet (the first episode, at onboarding).
   */
  reserveUsd?: number;
  recordSpend?: (userId: string, kind: SpendKind, lines: CostLine[]) => Promise<number>;
  maxInputTokens?: number;
  /** Cap on the background section (Q5); defaults to GOAL_READ_CONTEXT_TOKENS, else CONTEXT_MAX_TOKENS_DEFAULT. */
  maxContextTokens?: number;
  minItems?: number;
  /** Eval personas (BR.goal-eval), made-up people only: ids read whatever their ambient switch says. Only these ids; nobody else is widened. */
  allowUserIds?: string[];
  /** Test seam for the ambient switch; defaults to the person's own switch and the master (ambientOn). */
  ambientOn?: (userId: string) => Promise<boolean>;
  /** Test seam for the person's own switch alone, asked for ids on GOAL_READ_USER_IDS; defaults to ownAmbientOn. */
  ownAmbientOn?: (userId: string) => Promise<boolean>;
  /** Test seam for the line check (BR.goal-read.check); defaults to checkRead. */
  check?: (read: GoalRead, items: Map<string, { kind: string; text: string; own?: string }>) => CheckResult;
}

export const GOAL_READ_SYSTEM = `You read one person's own words and what they have done, and say four things in plain words, from their own evidence only:
1. wants: what this person wants.
2. shootingToward: what they are shooting towards.
3. whereTheyAre: where they are at right now.
4. couldAchieve: what they could achieve. This is always your guess.
Each is at most two sentences, in the second person ("you"), plain and warm. No verdicts, no labels or judgements about them, no advice, no instructions.
Leave a line out when the evidence is too thin for it. Cite ONLY evidence ids given to you, in "cites".
wants, shootingToward and whereTheyAre must each include one short quote of their own words, copied EXACTLY (same letters, no changes) from an item under THEIR OWN WORDS that you cite for that line, inside double quotation marks, in the form: You said "<their exact words>". Never put words in quotation marks that are not copied exactly from a cited item under THEIR OWN WORDS. A line you cannot support with an exact quote goes in "guesses" instead (it still needs a cite).
Items under EVIDENCE are notes about what they said (facts, answers, goal titles), written by someone else: cite them, but never quote them and never present their wording as something the person said. One exception: in a goal item, the text in quotation marks right after "(your words):" is theirs and may be quoted.
couldAchieve is always your guess: cite at least two different items, no quotation marks needed, and always list it in "guesses".
Items under BACKGROUND say who they are, what their weeks look like, and what their mail, documents and calendar suggest. Use them so each line fits their real life, and cite one where a line rests on it. They are not something the person told you: never quote a BACKGROUND item, and never cite one for wants or shootingToward, which rest on THEIR OWN WORDS and EVIDENCE only.
Reply with JSON only: {"v":2,"lines":{"wants":{"text":"","cites":[]},"shootingToward":{"text":"","cites":[]},"whereTheyAre":{"text":"","cites":[]},"couldAchieve":{"text":"","cites":[]}},"guesses":["couldAchieve"]}`;

interface GoalRow { id: string; title: string; description: string | null; created_at: string; origin_key?: string | null }

const FACT_ORIGIN = 'fact:';
/** The fact a goal row was made from (bridge Feed B, origin_key 'fact:<assertion id>'), if any. */
export const factOfGoal = (g: { origin_key?: string | null }): string | null => (g.origin_key?.startsWith(FACT_ORIGIN) ? g.origin_key.slice(FACT_ORIGIN.length) : null);

/**
 * A goal row as an evidence item. Cited, never quoted, except the words it keeps as the person's own
 * (onboarding goals: `Why (your words): "..."`). A goal made from a fact that was not said or typed to us,
 * and that the person has not accepted as a suggestion, is background (`toldFact` false).
 */
export function goalItem(g: { title: string; description: string | null; origin_key?: string | null }, toldFact: boolean): { kind: string; text: string; own?: string } {
  const text = g.description ? `${g.title} — ${g.description}` : g.title;
  if (factOfGoal(g) && !toldFact) return { kind: backgroundKind('goal_title'), text };
  const own = g.origin_key?.startsWith('onboarding:') ? theirWordsIn(g.description).join('\n') : '';
  return own ? { kind: 'goal_title', text, own } : { kind: 'goal_title', text };
}
type Row = Record<string, unknown>;

async function rows<T = Row>(q: PromiseLike<{ data: unknown; error: { code?: string } | null }>, what: string): Promise<T[]> {
  const { data, error } = await q;
  if (error) throw new GoalReadError(`db_${what}_${error.code ?? 'error'}`);
  return (data ?? []) as T[];
}

export const factText = (v: unknown): string => {
  if (typeof v === 'string') return v;
  const o = (v ?? {}) as { raw?: unknown; normalized?: unknown };
  return typeof o.raw === 'string' ? o.raw : typeof o.normalized === 'string' ? o.normalized : JSON.stringify(v ?? '');
};

/** All the evidence for one person, newest first. */
export async function buildEvidence(userId: string, goals: GoalRow[], db: typeof supabase, now: Date): Promise<EvidenceItem[]> {
  const items: EvidenceItem[] = [];
  const since = new Date(now.getTime() - FELT_WINDOW_DAYS * DAY).toISOString();
  type Fact = { id: string; predicate: string; object_value: unknown; created_at: string };

  // Every list is paged past PostgREST's 1,000 rows (stable order) and every .in() is chunked: a heavy journaller
  // has hundreds of facts, and one .in() of 300+ ids is a 414 that would stop the read every day.
  const paged = <T,>(what: string, q: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>) =>
    selectAll<T>(async (from, to) => { const r = await q(from, to); return r.error ? { data: null, error: { message: `db_${what}_${r.error.code ?? 'error'}` } } : r; })
      .catch((e: Error) => { throw new GoalReadError(e.message.startsWith('db_') ? e.message : `db_${what}_error`); });
  const factCols = 'id,predicate,object_value,created_at';
  // Live = active and not superseded (valid_to null), as portrait-read.ts reads it.
  const live = () => db.from(Tables.ASSERTIONS).select(factCols).eq('user_id', userId).eq('status', 'active').is('valid_to', null);
  const stated = await paged<Fact>('stated', (a, b) => live().eq('predicate', 'stated_goal').order('created_at').order('id').range(a, b));
  const felt = await paged<Fact>('felt', (a, b) => live().in('predicate', FELT_PREDICATES).gte('created_at', since).order('created_at').order('id').range(a, b));
  const facts = [...stated, ...felt];
  // SHA-108: where each fact came from decides what it may do. Told to us (a journal entry, a voice note, a
  // conversation, an onboarding answer): evidence. Anything else, sent mail and their own documents included:
  // background. An excerpt is theirs to quote only when the item it was read from was told to us.
  const fail = (code: string) => new GoalReadError(code);
  const goalFacts = goals.map(factOfGoal).filter((id): id is string => Boolean(id));
  const standing = await factStandings(userId, [...new Set([...facts.map((f) => f.id), ...goalFacts])], db, fail);
  for (const f of facts) {
    const s = standing.get(f.id)!;
    items.push({ id: `fact:${f.id}`, kind: s.told ? f.predicate : backgroundKind(f.predicate), at: f.created_at, text: factText(f.object_value) });
    for (const e of s.evidence) {
      if (!e.excerpt) continue;
      items.push(e.told ? { id: `ex:${e.id}`, kind: 'excerpt', at: e.created_at, text: e.excerpt, own: e.excerpt } : { id: `ex:${e.id}`, kind: backgroundKind('excerpt'), at: e.created_at, text: e.excerpt });
    }
  }

  const answers = await paged<{ answer_id: string; domain_id: string; answer: string; last_moved_at: string }>('answers', (a, b) =>
    db.from(Tables.CURRENT_ANSWERS).select('answer_id,domain_id,answer,last_moved_at').eq('user_id', userId).in('domain_id', [...ANSWER_DOMAINS, ...CONTEXT_DOMAINS]).order('answer_id').range(a, b));
  // H1 (review of PR #176): a want / in_the_way answer that mail, documents or calendar helped write is background.
  const kindOf = await answerKinds(userId, answers, db);
  for (const a of answers) items.push({ id: `ans:${a.answer_id}`, kind: kindOf.get(a.answer_id)!, at: a.last_moved_at, text: a.answer });

  const hyps = await paged<{ id: string; question: string; status: string; status_at: string }>('hypotheses', (a, b) =>
    db.from(Tables.HYPOTHESES).select('id,question,status,status_at').eq('user_id', userId).in('status', ['confirmed', 'declined']).order('id').range(a, b));
  for (const h of hyps) items.push({ id: `hyp:${h.id}`, kind: 'hypothesis', at: h.status_at, text: `${h.question} (they said ${h.status === 'confirmed' ? 'yes' : 'no'})` });

  // A goal made from a fact counts as theirs when the fact was told to us, or when they said yes to it as a suggestion.
  const accepted = goalFacts.some((id) => !standing.get(id)?.told) ? await acceptedFactIds(userId, db, fail) : new Set<string>();
  for (const g of goals) {
    const fact = factOfGoal(g);
    items.push({ id: `goal:${g.id}`, at: g.created_at, ...goalItem(g, fact ? standing.get(fact)?.told === true || accepted.has(fact) : true) });
  }
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id));
}

const line = (i: EvidenceItem) => `[${i.id}] (${i.kind}, ${i.at.slice(0, 10)}) ${i.text}`;

/** The three sections of the prompt, in order. Only the first holds text a quote may come from. */
export const PROMPT_HEADS = {
  own: 'THEIR OWN WORDS (said or typed by them; quote only from these, exactly; cite by id)\n',
  evidence: '\nEVIDENCE (cite by id; notes about what they said, not their words: never quote)\n',
  background: '\nBACKGROUND (who they are, what their weeks look like, what their mail, documents and calendar suggest; cite by id, never quote)\n',
} as const;

/**
 * The prompt, and the ids that made it in under the token cap (newest evidence kept first).
 * Background (Q5) is a section of its own after the evidence. It is paid for last, out of what the
 * evidence left, and never more than `maxContextTokens`: the person's own words always come first.
 */
export function buildPrompt(items: EvidenceItem[], maxInputTokens: number, maxContextTokens: number = CONTEXT_MAX_TOKENS_DEFAULT): { prompt: string; included: string[] } {
  const { own: ownHead, evidence: head, background: contextHead } = PROMPT_HEADS;
  let budget = maxInputTokens - countTokens(GOAL_READ_SYSTEM) - countTokens(ownHead) - countTokens(head);
  // The cap spends its budget on the person's own stated goals and goal titles first (they can be weeks old and
  // are what a read must rest on), then on the rest newest first. The prompt keeps the newest-first order.
  const core = (i: EvidenceItem) => i.kind === 'stated_goal' || i.kind === 'goal_title';
  const own = items.filter((i) => !isContextKind(i.kind));
  const keep = new Set<string>();
  for (const i of [...own.filter(core), ...own.filter((x) => !core(x))]) {
    const cost = countTokens(line(i)) + 1;
    if (cost > budget) continue;
    budget -= cost;
    keep.add(i.id);
  }
  const kept = own.filter((i) => keep.has(i.id));
  // Their words (the only text a quote may come from) are a section of their own, so the model cannot mistake a note for them.
  const words = kept.filter((i) => i.kind === 'excerpt');
  const notes = kept.filter((i) => i.kind !== 'excerpt');
  // Background: newest first, within its own cap and whatever the evidence left over.
  let contextBudget = Math.min(maxContextTokens, budget - countTokens(contextHead));
  const background: EvidenceItem[] = [];
  for (const i of items.filter((x) => isContextKind(x.kind))) {
    const cost = countTokens(line(i)) + 1;
    if (cost > contextBudget) continue;
    contextBudget -= cost;
    background.push(i);
  }
  const prompt = ownHead + words.map(line).join('\n') + head + notes.map(line).join('\n') + (background.length ? contextHead + background.map(line).join('\n') : '');
  return { prompt, included: [...words, ...notes, ...background].map((i) => i.id) };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * The model's reply, vetted: unknown line keys dropped, cites kept only if in the pack, text coerced.
 * A line with no known cite is dropped (every stored line rests on evidence); couldAchieve needs two different known cites and is always a guess. Nothing usable -> bad_reply.
 * `background` (Q5) is the ids of background items: they are removed from the cites of wants and shootingToward, so such a line with nothing else is dropped.
 */
export function vetReply(reply: ModelReply, known: Set<string>, background: ReadonlySet<string> = new Set()): GoalRead {
  if (!reply || typeof reply.lines !== 'object' || reply.lines === null || Array.isArray(reply.lines)) throw new GoalReadError('bad_reply');
  const lines: Partial<Record<LineKey, ReadLine>> = {};
  for (const key of LINE_KEYS) {
    const raw = reply.lines[key] as { text?: unknown; cites?: unknown } | undefined;
    const text = str(raw?.text);
    if (!text) continue;
    // Q5: what the person wants never rests on background: a background cite is taken off those lines.
    const cites = [...new Set((Array.isArray(raw?.cites) ? raw.cites : []).filter((c): c is string => typeof c === 'string' && known.has(c) && !(OWN_EVIDENCE_LINES.has(key) && background.has(c))))];
    if (cites.length < (key === 'couldAchieve' ? 2 : 1)) continue;
    lines[key] = { text, cites };
  }
  const present = LINE_KEYS.filter((k) => lines[k]);
  if (!present.length) throw new GoalReadError('bad_reply');
  const said = Array.isArray(reply.guesses) ? reply.guesses : [];
  const guesses = present.filter((k) => k === 'couldAchieve' || said.includes(k));
  return { v: 2, lines, guesses };
}

/**
 * GOAL_READ_USER_IDS: an optional comma list of extra ids. Since Q2 (F390, 16 Nov 2026) it is no longer the
 * only way in: everyone with ambient on is read. The ids listed here are read as well while the MASTER switch
 * is off (the founder's own account while ambient is off for everyone, say). The list never overrides a
 * person's OWN switch (review of PR #176, M1): someone who turned ambient off is not read, listed or not.
 * Empty or unset adds nobody. The weekly "still on it?" question (goals/question.ts) still asks only these ids.
 */
export const allowedIds = (): Set<string> => new Set((process.env.GOAL_READ_USER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean));

/** Postgres "undefined column": a database without migration 141 (the ambient switch). */
const UNDEFINED_COLUMN = '42703';

/**
 * The person's OWN ambient switch (users.ambient_enabled), read strictly and without the master: a failed
 * read throws (a code only) instead of counting as "on". Off: their switch is off, or there is no such
 * person. A database without the column behaves as before it existed: on.
 */
export async function ownAmbientOn(userId: string, db: typeof supabase = supabase): Promise<boolean> {
  const { data, error } = await db.from(Tables.USERS).select('ambient_enabled').eq('id', userId).limit(1);
  if (error?.code === UNDEFINED_COLUMN) return true;
  if (error) throw new GoalReadError(`db_ambient_${error.code ?? 'error'}`);
  const row = ((data ?? []) as Array<{ ambient_enabled: boolean | null }>)[0];
  return row !== undefined && row.ambient_enabled !== false;
}

/**
 * The person's ambient switch, read strictly: this decides whether a paid read happens, so a failed
 * read of the switch throws (a code only) instead of counting as "on". Off: the master is off, their
 * own switch is off, or there is no such person.
 */
export async function ambientOn(userId: string, db: typeof supabase = supabase, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (masterOff(env)) return false;
  return ownAmbientOn(userId, db);
}

/**
 * Who the goal read is for (Q2): everyone with ambient on, plus the ids on the extra list while the master
 * is off. A listed id skips ONLY the master switch (M1): their own switch is still read, strictly, and off
 * means not read. The eval list passed in code (deps.allowUserIds, made-up personas) is the one full bypass.
 * The flag (ENABLE_GOAL_READ) is checked before this and stays the one switch that turns the read off for all.
 */
export async function mayBeRead(userId: string, deps: Pick<ReadDeps, 'db' | 'allowUserIds' | 'ambientOn' | 'ownAmbientOn'> = {}): Promise<boolean> {
  if ((deps.allowUserIds ?? []).includes(userId)) return true;
  const db = deps.db ?? supabase;
  if (allowedIds().has(userId)) return (deps.ownAmbientOn ?? ((u: string) => ownAmbientOn(u, db)))(userId);
  return (deps.ambientOn ?? ((u: string) => ambientOn(u, db)))(userId);
}

export async function readGoals(userId: string, deps: ReadDeps = {}): Promise<{ goals: number; read: number; skipped: Skipped | null }> {
  if (process.env.ENABLE_GOAL_READ !== 'true') return { goals: 0, read: 0, skipped: 'off' };
  const db = deps.db ?? supabase;
  const now = deps.now ?? new Date();
  const modelName = deps.modelName ?? config.anthropic.goalReadModel;

  // The person's forget epoch, captured BEFORE any evidence is read. The insert carries it and the database refuses the
  // row if a forget has committed since (migration 158 guard), so words forgotten during the model call are never stored.
  const [epoch] = await rows<{ n: number | string }>(db.from(Tables.GOAL_FORGET_EPOCH).select('n').eq('user_id', userId).limit(1), 'epoch');
  const forgetSeen = Number(epoch?.n ?? 0);

  if (!(await mayBeRead(userId, { ...deps, db }))) return { goals: 0, read: 0, skipped: 'not_allowed' };

  const [last] = await rows<{ read_at: string }>(db.from(Tables.GOAL_READS).select('read_at').eq('user_id', userId).is('goal_id', null).order('read_at', { ascending: false }).limit(1), 'last');
  if (last && now.getTime() - Date.parse(last.read_at) < READ_INTERVAL_HOURS * HOUR) return { goals: 0, read: 0, skipped: 'read_today' };
  let fresh = db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId);
  if (last) fresh = fresh.gt('created_at', last.read_at);
  if (!(await rows(fresh.limit(1), 'fresh')).length) return { goals: 0, read: 0, skipped: 'no_new_content' };

  const goals = await rows<GoalRow>(db.from(Tables.GOALS).select('id,title,description,created_at,origin_key').eq('user_id', userId).eq('status', 'active').order('created_at').order('id').limit(MAX_GOALS), 'goals');
  const items = await buildEvidence(userId, goals, db, now);
  const minItems = deps.minItems ?? envInt('GOAL_READ_MIN_ITEMS', MIN_ITEMS_DEFAULT);
  // Background (Q5) never counts as evidence: a person known only by their calendar and profile is not read.
  const background = new Set(items.filter((i) => isContextKind(i.kind)).map((i) => i.id));
  if (items.length - background.size < minItems) return { goals: goals.length, read: 0, skipped: 'too_little' };

  // The token cap trims before anything is counted or paid for: too little means too little that reaches the model.
  const { prompt, included } = buildPrompt(items, deps.maxInputTokens ?? envInt('GOAL_READ_MAX_INPUT_TOKENS', 40_000), deps.maxContextTokens ?? envInt('GOAL_READ_CONTEXT_TOKENS', CONTEXT_MAX_TOKENS_DEFAULT));
  if (included.filter((id) => !background.has(id)).length < minItems) return { goals: goals.length, read: 0, skipped: 'too_little' };

  // The cap is the last thing asked before the call. Beside an episode still being made, its expected cost counts as spent (L2).
  const decision = await (deps.checkSpend ?? ((u, reserveUsd) => checkDailySpend(u, { now, db, reserveUsd })))(userId, deps.reserveUsd);
  if (!decision.allowed) return { goals: goals.length, read: 0, skipped: 'spend' };

  // Money is recorded on EVERY path after the call, including a reply that will not parse: `usage` is set the
  // moment the model answers, before anything can fail.
  let usage: ClaudeUsage = { inputTokens: 0, outputTokens: 0 };
  try {
    const call = deps.model ?? (async (s: string, p: string) => {
      const { text, usage: u } = await (deps.complete ?? ((s2, p2) => claudeCompletion(s2, p2, { model: modelName, maxTokens: MAX_OUTPUT_TOKENS })))(s, p);
      usage = u;
      try { return { data: JSON.parse(extractJsonBlock(text)) as ModelReply, usage: u }; } catch { throw new GoalReadError('bad_reply'); }
    });
    let reply: { data: ModelReply; usage: ClaudeUsage };
    try { reply = await call(GOAL_READ_SYSTEM, prompt); } catch (e) { throw e instanceof GoalReadError ? e : new GoalReadError('model_call'); }
    usage = reply.usage;
    const read = vetReply(reply.data, new Set(included), background);

    // BR.goal-read.check: every line is checked on the reply already in memory and stored in the SAME insert. A throw
    // stores the row with checked NULL (nothing is shown for it); the warn carries a code only.
    let verdict: CheckResult | null = null;
    try {
      const inPack = new Set(included);
      const pack = new Map(items.filter((i) => inPack.has(i.id)).map((i) => [i.id, { kind: i.kind, text: i.text, own: i.own }] as const));
      verdict = (deps.check ?? checkRead)(read, pack);
    } catch { console.warn(`[goal-read] user=${userId} code=check_failed`); }

    const prior = await rows<{ version: number }>(db.from(Tables.GOAL_READS).select('version').eq('user_id', userId).is('goal_id', null).order('version', { ascending: false }).limit(1), 'versions');
    const { error } = await db.from(Tables.GOAL_READS).insert({
      user_id: userId, goal_id: null, version: (prior[0]?.version ?? 0) + 1, run_key: `goal-read:${now.toISOString().slice(0, 10)}`,
      read_at: now.toISOString(), model: modelName, evidence_ids: included, read, forget_seen: forgetSeen,
      checked: verdict?.checked ?? null, checked_at: verdict ? now.toISOString() : null,
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
    });
    // Two runs at once: the other one stored this version first. Already read, not a failure (both paid; both recorded).
    // A forget landed after the evidence was read: nothing is stored (the reply was still paid for and is recorded
    // below); the next daily read rebuilds. Code only in the log.
    if (error?.code === 'GR001') { console.warn(`[goal-read] user=${userId} code=forgotten_during_read`); return { goals: goals.length, read: 0, skipped: 'forgotten' }; }
    if (error?.code === '23505') return { goals: goals.length, read: 0, skipped: 'read_today' };
    if (error) throw new GoalReadError(`db_insert_${error.code ?? 'error'}`);
    console.log(`[goal-read] user=${userId} goals=${goals.length} items=${included.length} background=${included.filter((id) => background.has(id)).length} lines=${Object.keys(read.lines).length} check=${verdict ? 'ok' : 'failed'} kept=${verdict?.kept ?? 0} dropped=${verdict?.droppedCount ?? 0} codes=${verdict ? Object.entries(verdict.checked.dropped).map(([k, c]) => `${k}:${c}`).join(',') || '-' : '-'} in=${usage.inputTokens} out=${usage.outputTokens}`);
    return { goals: goals.length, read: 1, skipped: null };
  } finally {
    const lines = usageLines([{ model: modelName, usage }]);
    if (lines.length) await (deps.recordSpend ?? recordSpend)(userId, 'goal_read', lines).catch(() => 0);
  }
}
