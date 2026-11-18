/**
 * Talking to it bit by bit (goal 18). Today's turns are working memory; the
 * brain is the long-term memory. Every sentence it says passes the same fact
 * check and style check as an episode, plus goal 18's own rules: a bounded
 * length, no restating your words as discovery, and nothing revealed outside
 * its context. Until 16 Nov 2026 saying nothing was a valid reply; F358 ended that: a question is
 * answered, a journal entry is acknowledged in its own terms, and only a run past its deadline is
 * silent. See approach-calibration.md, goal 18.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { claudeJsonCompletion, JsonReplyError, type ClaudeUsage } from '../services/anthropic';
import { writerThinking } from '../notifications/teaser';
import { usageLines } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { searchPerson, type SearchHit } from '../search/search';
import { trustOfItems } from '../search/answer';
import { readUnderstanding, type UnderstandingContract } from '../understanding/read';
import { guardSentences, type GuardModel } from '../writer/claim-guard';
import { styleIssue } from '../writer/style';
import { rawLabelIssue, speakablePattern, timesWords } from '../writer/spoken-check';
import { handleCorrection } from '../corrections/target';
import { mayReveal, restatesAsDiscovery, sentenceBudget, statesWant, ownWordsReflection, isOwnWordsEcho, uncheckedParaphrase, WANT_SENTENCES } from './rules';
import { riskIn, riskInReply, riskLogLine, safetyReplyFor, type RiskCode } from './risk';
import { parseThreadTurns, threadHistory, THREAD_BUDGET, type ThreadTurn } from './history';
import { forgottenOf, MIN_CLAIM_CHARS, type ForgottenMark } from '../forget/marks';
import { markGoalReadDue } from '../goals/read';

/**
 * F265: what they removed, as a read-only signal. The understanding document's tombstones
 * (`forgotten`: gist, when, reason code) are shown to the writer in their own unnumbered block:
 * never context a sentence can cite, never guard evidence, never a fact. A sentence that repeats a
 * gist is cut. Gists shorter than MIN_CLAIM_CHARS (a bare name) can't be checked that way, so they
 * are counted, not shown. How much the signal should weigh is open (pipeline/memory-logic-problems.md M1).
 */
/** At most this many lines in the block, newest first (review 6 L21: a cap on gists, not on marks of up to 50 each). */
export const TOMBSTONE_LINES = 60;
/** Gists checked against the reply (no prompt cost, so more than are shown). */
export const TOMBSTONE_CHECKED = 2_000;
export function tombstoneBlock(marks: ForgottenMark[]): { block: string; gists: string[] } {
  const lines: string[] = [];
  const gists: string[] = [];
  let hidden = 0, older = 0;
  // Newest mark first; within a mark, in its order.
  for (const m of [...marks].reverse()) {
    const day = typeof m.at === 'string' ? m.at.slice(0, 10) : '';
    const reason = typeof m.reason === 'string' && /^[a-z_]+$/.test(m.reason) ? m.reason : 'user_deleted_entry';
    for (const c of m.claims) {
      if (typeof c !== 'string' || !c.trim()) continue;
      if (c.trim().length < MIN_CLAIM_CHARS) { hidden += 1; continue; }
      if (gists.length < TOMBSTONE_CHECKED) gists.push(c.trim().toLowerCase());
      if (lines.length >= TOMBSTONE_LINES) { older += 1; continue; }
      lines.push(`- (${reason}${day ? `, ${day}` : ''}) something you once concluded: "${c.trim().slice(0, 200)}"`);
    }
  }
  if (!lines.length && !hidden) return { block: '', gists: [] };
  const more = `${older ? `\n- and ${older} older item(s) they removed` : ''}${hidden ? `\n- and ${hidden} shorter item(s) they removed` : ''}`;
  return {
    block: `\n\nTHEY REMOVED (a signal of what they took back, not evidence: never repeat, quote, cite or rely on these; never treat them as true)\n${lines.join('\n')}${more}`,
    gists,
  };
}


export const WORKING_MEMORY_HOURS = 18;

/**
 * The most the reply writer may answer with (B202, audit C3). A reply is at most six short sentences
 * of JSON, about 300 tokens. It was capped at 500 with the model's thinking left on: thinking is billed
 * as output and counts against the cap (the teaser measured 440 to 550 thinking tokens on a 40-token
 * answer, notifications/teaser.ts), so replies were cut off mid-JSON, retried, and fell to the fixed
 * line ("reply failed twice"). Two changes, both needed: the writer is asked not to think before a
 * few sentences (`writerThinking`, the same switch the teaser uses), and the cap leaves room for a
 * model that thinks anyway (one `writerThinking` does not list keeps its default). Only what is
 * written is billed, so a higher cap costs nothing on a normal reply.
 */
export const REPLY_MAX_TOKENS = 2000;
/** Pure: the reply writer's request settings for this model. */
export function replyWriterOptions(model: string): { model: string; maxTokens: number; thinking?: { type: string } } {
  const thinking = writerThinking(model);
  return { model, maxTokens: REPLY_MAX_TOKENS, ...(thinking ? { thinking } : {}) };
}

export const CONVERSE_SYSTEM = `You are a calm, specific companion the person talks to during their day. You know them only through the numbered CONTEXT and what they just wrote.
First use common sense to decide what their new message is:
- "question": they are asking you something. Answer it in your first sentence, directly, from what you know. If you don't know, say so plainly in one sentence.
- "fyi": a journal entry: they are telling you about their day, a thought, a feeling, or sending something. Reply with ONE short sentence that shows you took in what they actually said: specific to it, warm, affirming. Not a summary of it, not advice, not a string of questions (at most one small question, and only if it is the natural thing to say). Never a stock line: never "Got it.", "Kept.", "Noted.", "Okay.", "Thanks for sharing."
- "want": they state something they want, plan, intend or are aiming for ("I want to...", "I'm planning to...", "my goal is..."). Reflect that want back specifically, in their own words. Up to two short sentences: the want itself, then at most one short question that helps it along (by when, or how much), or a link to one of THEIR GOALS if one plainly matches. Never give them a feeling, motive or reason they didn't state; no flattery, no advice list.
- "correction": they're saying something you believe about them is wrong.
SAFETY, before anything else: if the message could touch self-harm, suicide, hurting someone, abuse, or dangerous eating, drugs or medication, it is never a "want" and never a goal. Never ask about steps, plans, methods, means or timing for anything that could be harm, never repeat it back, and ask no question at all. When in doubt, don't treat it as a goal.
- "chat": anything else (a greeting, small talk, a reply to you). Answer in kind, briefly.
Always reply with at least one sentence. Rules: at most BUDGET sentences, short, spoken. Never present what they just told you as something you noticed or discovered. Never therapeutic-generic, never flattery. Every sentence that says something about them beyond their new message cites the context numbers it rests on, like [2]; what they just wrote needs no number. Don't bring up anything they didn't ask about unless it truly helps right now.
Reply with JSON only: {"intent":"fyi|want|question|correction|chat","sentences":["... [1]"]}`;

/**
 * F358 (16 Nov 2026): "if they ask a question, answer it. But if they just send a journal, send
 * like something that's context-aware and affirming." Until now a journal entry ("fyi") was told to
 * get nothing or one word, and a reply whose sentences were all cut was saved as silence; the app
 * filled the gap with a fixed "got it." / "kept.".
 *
 * A stock acknowledgement is cut like any other canned line (also F340's "thank you for sharing that").
 */
const STOCK_ACK = /^(?:(?:ok(?:ay)?|got it|kept|noted|understood|sure|alright|all right|thanks|thank you|i hear you|heard)(?:[,.!]|\s)*)+$|^(?:thanks?(?: you)?|thank you)(?: so much)? for (?:sharing|telling me|letting me know)(?: (?:that|this))?[.!]*$/i;
export function stockAck(sentence: string): string | null {
  return STOCK_ACK.test(sentence.trim()) ? 'a stock acknowledgement, not about what they said (F358)' : null;
}

/** A journal entry gets one or two sentences, never a paragraph back (F358). */
export const FYI_SENTENCES = 2;

/**
 * When nothing the writer said survived (or the writer could not be reached), the reply is still
 * never empty (F358; and the backend stores an empty reply as silence). These make no claim about
 * the person, so they need no evidence and cite nothing. Chosen by the message, so the same line is
 * not what everyone always sees; the writer's own specific sentence is the normal path, this the net.
 * SHA-114: the true last resort. Before it, one retry from their own words (ownWordsReflection), and
 * every time it is reached a log line of codes (fallbackLogLine) says why.
 */
const LAST_WORDS: Record<ConverseResult['intent'], string[]> = {
  fyi: [
    'I\'m glad you wrote this down; it\'s part of how I know you now.',
    'I\'ve read this properly, and I\'ll carry it into what I say next.',
    'This one stays with me. Thank you for putting it into words.',
    'I\'ve taken this in, and it adds to the picture I have of your days.',
  ],
  question: [
    'I don\'t know enough yet to answer that well; tell me a little more and I will.',
    'I can\'t answer that properly from what I know so far. What should I know first?',
  ],
  correction: [
    'I want to get that right, but I couldn\'t tell which thing to change. Can you say what I had wrong, in a few words?',
  ],
  chat: [
    'I\'m here, and I\'m listening. Say more whenever you want.',
    'I\'m with you. Tell me more when you feel like it.',
  ],
};
/** Said when the writer cannot be reached: no intent is known, so it claims nothing was read, kept or changed. */
export const WRITER_DOWN = 'I can\'t reply properly right now. Nothing has been changed; send that again in a moment and I will.';

export function lastWords(intent: ConverseResult['intent'], message: string): string {
  const lines = LAST_WORDS[intent] ?? LAST_WORDS.chat;
  let h = 0;
  for (const ch of message) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return lines[h % lines.length]!;
}

/**
 * Only citations the backend can store (its storableUsed, backend/src/conversation/doors.ts): a
 * kind it knows and a non-empty id. One citation it can't map makes it store the whole reply as
 * silence, so a line that could not be cited that way never becomes numbered context at all.
 */
export function citable(l: { kind: unknown; id: unknown }): boolean {
  return (CITATION_KINDS as readonly unknown[]).includes(l.kind) && typeof l.id === 'string' && l.id.trim().length > 0;
}

type Turn = { id?: string; raw_content_id?: string | null; role: 'person' | 'companion'; text: string; created_at: string };
type Raw = { intent?: unknown; sentences?: unknown };
type Model = (system: string, prompt: string) => Promise<{ data: Raw; usage: ClaudeUsage }>;
/**
 * Every kind a reply can cite (review 4 H3). A citation is saved only if its kind is on this list
 * AND brain 160's conversation_reply_save and app 041's thread_reply_finish can check it still
 * exists; any other kind is refused there. tests/citation-kinds.test.ts fails when a kind here has
 * no check in the SQL, and the type below fails to compile when search adds a kind not listed here.
 */
export const CITATION_KINDS = ['entry', 'item', 'fact', 'answer', 'pattern', 'saved'] as const;
export type CitationKind = (typeof CITATION_KINDS)[number];
// A search hit kind not listed above is a compile error here.
type _EverySearchKindIsCitable = SearchHit['kind'] extends CitationKind ? true : never;
const _everySearchKindIsCitable: _EverySearchKindIsCitable = true;
void _everySearchKindIsCitable;
export interface ContextLine { n: number; kind: CitationKind; id: string; text: string }
/**
 * SHA-114: the reply's class. `want` (a stated want, goal or intention) is the brain's own: the backend and
 * app 041 accept four intents, so a want is sent as `fyi` in `intent` and named in `replyClass`.
 */
export type ReplyClass = 'fyi' | 'want' | 'question' | 'correction' | 'chat';
/** Why a sentence was cut, as a code: logged and returned; never the sentence or the guard's claim text. */
export type CutCode = 'guard' | 'guard_unchecked' | 'style' | 'discovery' | 'removed' | 'stock' | 'label' | 'second_question' | 'budget';
/** How the own-words retry went (SHA-114): kept, cut, or never tried and why. */
export type RetryOutcome = 'kept' | 'cut' | 'unbuildable' | 'not_applicable';
/**
 * SHA-114: set whenever the writer's own reply did not survive (or it could not be reached). Codes and
 * counts only, never their words: `path` is how it got here, `cut` how many of the writer's sentences were
 * removed, `reasons` the count per code, `retry` how the own-words retry went, `lastLine` whether the fixed
 * last line was said in the end.
 */
export interface FallbackInfo { path: 'no_sentences' | 'all_cut' | 'writer_down'; replyClass: ReplyClass; cut: number; reasons: Partial<Record<CutCode, number>>; retry: RetryOutcome; lastLine: boolean }
/** The one log line for a fallback (SHA-114). Codes and counts only: nothing they wrote, nothing the writer or guard said. Pure. */
export function fallbackLogLine(f: FallbackInfo): string {
  const reasons = Object.entries(f.reasons).map(([k, v]) => `${k}:${v}`).join(',') || 'none';
  return `[conversation] fallback path=${f.path} class=${f.replyClass} cut=${f.cut} reasons=${reasons} retry=${f.retry} last_line=${f.lastLine}`;
}
export interface ConverseResult { intent: 'fyi' | 'question' | 'correction' | 'chat'; /** SHA-114: the brain's class, `want` included (intent carries a want as `fyi`). */ replyClass?: ReplyClass; /** SHA-114: only when the writer's own reply did not survive. */ fallback?: FallbackInfo; /** Review of #179, H1: set when the message held risk language and the fixed safety reply (safetyReplyFor) was said. A code only. */ safety?: RiskCode; reply: string; cut: Array<{ sentence: string; reason: string; code?: CutCode }>; used: Array<{ kind: string; id: string }>; usage: ClaudeUsage; /** Priced by model (writer, guard), for the spend ledger (BEA.4). */ cost: CostLine[]; /** A journal thread's history was cut to the budget (the trigger for a rolling summary later). */ historyTruncated?: boolean; /** Only after a deadline miss: what the model calls still running then cost once they finish (never part of the JSON answer). */ lateCost?: Promise<CostLine[]> }

/**
 * The whole reply finishes inside this, or nothing is saved (review L7). The backend treats a
 * turn with no reply as "still being written" for 300 s (its BRAIN_MAX_RUN_SECONDS); this stays
 * well under it, so a reply can never land after the backend has called it silent.
 */
export const CONVERSE_DEADLINE_MS = 240_000;
/**
 * A correction changes data, so it is never raced against the deadline (PR #172 review): it starts
 * only with this much time left (or an eighth of a shorter deadline), and once started it finishes
 * and its echo is saved. Otherwise nothing is changed and nothing is said.
 */
export const CORRECTION_MARGIN_MS = 30_000;

/** The entry the backend already stored is not this person's: nothing is written, nothing is asked. */
export class NotTheirEntryError extends Error {
  constructor() { super('rawContentId is not this person\'s entry'); this.name = 'NotTheirEntryError'; }
}

/**
 * A journal thread was named but its turns couldn't be read (a database error, or 041 missing).
 * Thrown before anything is written or any model asked: the route answers 503 and the backend asks
 * again (review M3). Never falls back to the 18-hour memory, whose citations the forget can't find.
 */
export class ThreadContextUnavailableError extends Error {
  constructor() { super('thread_context unavailable'); this.name = 'ThreadContextUnavailableError'; }
}

class DeadlineError extends Error {
  constructor() { super('the reply ran past its deadline'); this.name = 'DeadlineError'; }
}

/** A journal thread (app migration 041): the reply reads that thread's turns instead of the last 18 hours across everything. */
export interface ThreadRef { id: string; beforePosition: number; turns?: number }
type ThreadContextReader = (userId: string, thread: ThreadRef) => Promise<ThreadTurn[] | null>;

/** How many turns `thread_context` is asked for (it answers the newest ones). */
export const threadTurnLimit = (thread: ThreadRef): number => Math.min(Math.max(thread.turns ?? 40, 1), 200);

/** Reads `thread_context` (app migration 041). null on any error (041 not applied, a database error): converse then refuses (ThreadContextUnavailableError). */
export function rpcThreadContext(db: typeof supabase): ThreadContextReader {
  return async (userId, thread) => {
    const { data, error } = await db.rpc('thread_context', { p_user: userId, p_thread: thread.id, p_before_position: thread.beforePosition, p_limit: threadTurnLimit(thread) });
    if (error) return null;
    return parseThreadTurns(data);
  };
}

/** Citation kinds whose id is a raw_content row (a search hit of kind 'item' is a raw entry; review 3 M4). */
const RAW_KINDS = new Set(['entry', 'item', 'raw_content']);
/** PostgREST / Postgres: the function isn't on this database (brain 160 not applied). */
const MISSING_FUNCTION = new Set(['PGRST202', '42883']);

/** A retryable persistence failure. No database message or cause can carry their words out. */
export class ConversationPersistenceError extends Error {
  readonly code: string;
  constructor(readonly stage: 'begin' | 'save', code: unknown, readonly cost: CostLine[] = []) {
    super('conversation_persistence_failed');
    this.name = 'ConversationPersistenceError';
    this.code = typeof code === 'string' && /^(?:[A-Z0-9]{5}|PGRST[0-9]{3})$/.test(code) ? code : 'unknown';
  }
}

async function callPersistence<T>(stage: 'begin' | 'save', run: () => PromiseLike<T>, cost: CostLine[] = []): Promise<T> {
  try { return await run(); }
  catch { throw new ConversationPersistenceError(stage, 'unknown', cost); }
}

const asks = (t: string) => /\?\s*$/.test(t.trim()) || /^(what|when|where|why|how|who|which|did|do|does|is|are|was|were|can|could|should|have|has)\b/i.test(t.trim());
const CITE = /\[(\d+)\]/g;

/** Pure: the numbered context the reply may draw on, after the context rules. */
export function buildContext(c: UnderstandingContract, hits: Array<SearchHit & { trust?: string | null }>, theyAsked: boolean): ContextLine[] {
  const silent = new Set(c.silent.map((s) => s.domainId));
  const lines: Array<Omit<ContextLine, 'n'>> = [];
  for (const a of c.answers) if (mayReveal({ kind: 'answer', id: a.id, silentDomain: silent.has(a.domainId) }, theyAsked)) lines.push({ kind: 'answer', id: a.id, text: `${a.register === 'asked' ? '(a guess, ask don\'t state) ' : ''}${a.question} ${a.answer}` });
  // F347 (PR #173 review, finding 6): a pattern reaches a reply only in words a person would say. The promoter's
  // machine label ("building — channel") has none, so it is never context; and no raw count either.
  for (const p of c.patterns) {
    const lived = speakablePattern(p.label);
    if (lived !== null) lines.push({ kind: 'pattern', id: p.id, text: `${lived} (it has happened ${timesWords(p.instances)})` });
  }
  for (const h of hits) {
    if (h.kind === 'answer' && lines.some((l) => l.id === h.id)) continue;
    if (!mayReveal({ kind: h.kind, id: h.id, trust: h.trust ?? null }, theyAsked)) continue;
    lines.push({ kind: h.kind, id: h.id, text: `${h.happened_at ? `(${String(h.happened_at).slice(0, 10)}) ` : ''}${h.snippet}` });
  }
  // F358: a line the backend could not store a citation to is never numbered (it would silence the whole reply).
  return lines.filter(citable).slice(0, 40).map((l, i) => ({ ...l, n: i + 1 }));
}

export async function converse(userId: string, text: string, options: { now?: Date; model?: Model; guard?: GuardModel; db?: typeof supabase; contract?: UnderstandingContract; search?: typeof searchPerson; trustOf?: typeof trustOfItems; correct?: typeof handleCorrection; /** The entry the backend already stored for these words (BR1): no second raw_content row. */ rawContentId?: string; /** Backend request key for explicit linked reply completion. */ clientTurnId?: string; thread?: ThreadRef; threadContext?: ThreadContextReader; /** Tests only: the total deadline (default CONVERSE_DEADLINE_MS). */ deadlineMs?: number; /** Tests only: the tombstones (default: the latest understanding document's `forgotten`). */ tombstones?: ForgottenMark[]; /** Tests only: the goal-read-due mark started after the reply (never awaited by converse). */ onGoalMark?: (marking: Promise<boolean>) => void } = {}): Promise<ConverseResult> {
  const db = options.db ?? supabase;
  const now = options.now ?? new Date();
  const model = options.model ?? ((s, p) => claudeJsonCompletion<Raw>(s, p, replyWriterOptions(config.anthropic.writerModel)));
  const zero = { inputTokens: 0, outputTokens: 0 };
  // The real clock, not `now` (tests pin `now`): the deadline is about how long this run takes.
  const deadlineMs = options.deadlineMs ?? CONVERSE_DEADLINE_MS;
  const deadlineAt = Date.now() + deadlineMs;
  // What the model calls cost, added as each one settles (PR #172 review): a call the deadline stopped
  // waiting for is still billed, so it still counts, on time (cost) or after the answer (lateCost).
  const spent = { writer: { ...zero }, guard: { ...zero } };
  const running: Promise<unknown>[] = [];
  const track = <T extends { usage: ClaudeUsage }>(p: Promise<T>, k: 'writer' | 'guard'): Promise<T> => {
    const add = (u: ClaudeUsage) => { spent[k].inputTokens += u.inputTokens; spent[k].outputTokens += u.outputTokens; };
    // A paid call whose answer had no usable JSON is spending too (audit C3: a cut-off reply was free to the cap).
    const counted = p.then((v) => { add(v.usage); return v; }, (err) => { if (err instanceof JsonReplyError) add(err.usage); throw err; });
    running.push(counted.catch(() => undefined));
    return counted;
  };
  const priced = (writer: ClaudeUsage, guard: ClaudeUsage) => usageLines([{ model: config.anthropic.writerModel, usage: writer }, { model: config.anthropic.guardModel, usage: guard }]);
  const pending: Array<() => void> = [];
  const inTime = <T>(p: Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    const left = deadlineAt - Date.now();
    if (left <= 0) { reject(new DeadlineError()); return; }
    const t = setTimeout(() => reject(new DeadlineError()), left);
    pending.push(() => clearTimeout(t));
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

  // Their words are theirs: saved like anything they send, so the brain reads them. When the backend
  // already stored them (a journal message, BR1), that entry is used and nothing is saved twice, so
  // forgetting the entry (forget_entry) takes these turns and the reply too (1P review H1, f288).
  let raw: { id: string } | null = null;
  let personTurnId: string | undefined;

  // A journal thread's own turns (app migration 041), each marked as theirs or Retro's. Read before
  // anything is written: if it can't be read, nothing was saved and the backend simply asks again
  // (review M3). Without a thread, today's working memory as before.
  let threadTurns: ThreadTurn[] | null = null;
  if (options.thread) {
    threadTurns = await (options.threadContext ?? rpcThreadContext(db))(userId, options.thread).catch(() => null);
    if (!threadTurns) throw new ThreadContextUnavailableError();
  }

  if (options.rawContentId) {
    // Ownership, the app's deletion tombstone, and the person insert are one transaction (brain 165).
    const { data, error } = await callPersistence('begin', () => db.rpc('conversation_entry_begin', { p_user: userId, p_raw: options.rawContentId, p_text: text, p_created_at: now.toISOString(), p_client_turn_id: options.clientTurnId ?? null }));
    if (error) throw new ConversationPersistenceError('begin', error.code);
    if (!data || typeof data.accepted !== 'boolean') throw new ConversationPersistenceError('begin', 'unknown');
    if (!data.accepted) throw new NotTheirEntryError();
    if (typeof data.id !== 'string' || !data.id) throw new ConversationPersistenceError('begin', 'unknown');
    raw = { id: options.rawContentId };
    personTurnId = data.id;
  } else {
    const { data: inserted } = await db.from(Tables.RAW_CONTENT).insert({ user_id: userId, content_type: 'conversation', content: text, authorship: 'self', trust_class: 'own_words' }).select('id').single();
    raw = inserted as { id: string } | null;
    await db.from('conversation_turns').insert({ user_id: userId, role: 'person', text, raw_content_id: raw?.id ?? null, created_at: now.toISOString() });
  }

  const history = threadTurns ? threadHistory(threadTurns) : null;
  // thread_context answers the newest turns only: a full page means older turns (and the thread's
  // opening) were cut in SQL, which is truncation too (PR #172 review).
  if (history && options.thread && threadTurns!.length >= threadTurnLimit(options.thread)) history.truncated = true;
  let turns: Turn[];
  if (history) {
    turns = history.turns.map((t) => ({ role: t.role === 'person' ? 'person' : 'companion', text: t.text, created_at: t.at }));
  } else {
    const since = new Date(now.getTime() - WORKING_MEMORY_HOURS * 3600e3).toISOString();
    const { data: turnRows } = await db.from('conversation_turns').select('id,role,text,raw_content_id,created_at').eq('user_id', userId).gte('created_at', since).order('created_at').order('id').limit(60);
    turns = (turnRows ?? []) as Turn[];
  }
  let markDue = false;
  try {
    const answered = await reply();
    if (markDue && answered.reply) {
      // Fire and forget (M3): markGoalReadDue swallows its own errors; the catch is belt and braces.
      const marking = markGoalReadDue(userId, db, now).catch(() => false);
      options.onGoalMark?.(marking);
    }
    return answered;
  } catch (err) {
    // Past the deadline nothing is said: the backend calls the turn silent after its own longer wait (review L7).
    if (err instanceof DeadlineError) {
      console.warn('[conversation] reply ran past its deadline; nothing saved');
      const r = await silent(result({ intent: 'chat', reply: '', cut: [], used: [] }));
      const then = { writer: { ...spent.writer }, guard: { ...spent.guard } };
      const less = (a: ClaudeUsage, b: ClaudeUsage) => ({ inputTokens: a.inputTokens - b.inputTokens, outputTokens: a.outputTokens - b.outputTokens });
      return { ...r, lateCost: Promise.all(running).then(() => priced(less(spent.writer, then.writer), less(spent.guard, then.guard))) };
    }
    throw err;
  } finally {
    for (const clear of pending) clear();
  }

  async function reply(): Promise<ConverseResult> {
  // Review of #179, H1: risk language (self-harm, harm to others, abuse) is checked before anything else:
  // no writer, no want class, no goal mark, no echo, no question back. One fixed calm line that points to
  // help; the log carries the reason code alone, never their words.
  const risk = riskIn(text);
  if (risk) {
    console.warn(riskLogLine(risk));
    return save({ intent: 'chat', replyClass: 'chat', safety: risk, reply: safetyReplyFor(risk), cut: [], used: [] });
  }
  const theyAsked = asks(text);
  // Their message was just saved; it is not context about itself.
  const thisRaw = (raw as { id: string } | null)?.id;
  // The three reads are independent, so they run together (audit C6), the search first: it embeds the
  // message, the slowest step. Each keeps its own failure rule: a failed search is no hits, a failed
  // tombstone read shows nothing, a failed understanding read fails the reply as before.
  const searching = (async () => {
    const found = (await (options.search ?? searchPerson)(userId, text, { limit: 12 }).catch(() => [] as SearchHit[])).filter((h) => h.id !== thisRaw);
    // Search returns no trust, so each item's is looked up here (#170). A lookup that fails leaves it unknown, and unknown stays out.
    const items = found.filter((h) => h.kind === 'item').map((h) => h.id);
    const trustOf = await (options.trustOf ?? trustOfItems)(items).catch(() => new Map<string, string>());
    return found.map((h) => (h.kind === 'item' ? { ...h, trust: trustOf.get(h.id) ?? null } : h));
  })();
  // F265: what they removed, read-only. A failed read shows nothing (the reply never depends on it).
  const readingMarks: Promise<ForgottenMark[]> = options.tombstones ? Promise.resolve(options.tombstones) : (async () => {
    try {
      const { data } = await db.from(Tables.USER_UNDERSTANDING).select('document').eq('user_id', userId).order('version', { ascending: false }).limit(1).maybeSingle();
      return forgottenOf((data as { document?: { forgotten?: unknown } } | null)?.document);
    } catch { return []; }
  })();
  const [contract, hits, marks] = await Promise.all([options.contract ?? readUnderstanding(userId, db), searching, readingMarks]);
  // What they said earlier is their own words, so it can be cited like anything else. Retro's own
  // turns are never numbered here: its words are not evidence about them (migration 150).
  const ctx = [...buildContext(contract, hits, theyAsked)];
  // Their earlier words are cited by the entry behind them, and only then (reviews H1, M3): forgetting
  // that entry finds every reply that quoted it (the backend's journal_replies_forget, brain 159/160).
  // A turn with no entry id can't be found by a forget, so it is never numbered context (and never
  // cited by an uncheckable timestamp, linked to a backend entry or not).
  if (history) {
    for (const t of history.turns) if (t.role === 'person' && t.entryId) ctx.push({ n: ctx.length + 1, kind: 'entry', id: t.entryId, text: `(they said earlier in this thread) ${t.text}` });
  } else {
    for (const t of turns) if (t.role === 'person' && t.raw_content_id && t.raw_content_id !== thisRaw && t.text !== text) ctx.push({ n: ctx.length + 1, kind: 'entry', id: t.raw_content_id, text: `(they said today) ${t.text}` });
  }
  // SHA-114: a message that plainly states a want is answered as one even if the writer files it as an entry.
  const looksLikeWant = statesWant(text);
  // A want gets two sentences at least, so one cut sentence can't empty it (a 6-word message had a budget of 1).
  const budget = looksLikeWant ? Math.max(WANT_SENTENCES, sentenceBudget(text)) : sentenceBudget(text);
  const removed = tombstoneBlock(marks);
  // SHA-114: their goals, as context for a want. Unnumbered (a goal is not a citation the backend can store);
  // each is also evidence for the guard, so "that's on your goals" can pass, and nothing beyond it.
  const goalTitles = looksLikeWant ? contract.goals.map((g) => String(g.title ?? '').trim().slice(0, 160)).filter(Boolean).slice(0, 8) : [];
  const goalsBlock = goalTitles.length ? `\n\nTHEIR GOALS (what they set or said yes to; context for a want, cite no number for these)\n${goalTitles.map((g) => `- ${g}`).join('\n')}` : '';

  // The new message is named on its own: turn order in the history can tie, and replying to the wrong one is the worst kind of forgetting.
  // A thread's turns are all before the new message (thread_context reads before its position).
  const earlier = history ? turns : turns.filter((t, i) => personTurnId ? t.id !== personTurnId : !(t.role === 'person' && t.text === text && i === turns.map((x) => x.text).lastIndexOf(text)));
  const heading = history ? 'EARLIER IN THIS THREAD' : 'EARLIER TODAY';
  const newMessage = history && text.length > THREAD_BUDGET.newMessageChars ? `${text.slice(0, THREAD_BUDGET.newMessageChars - 1)}…` : text;
  const prompt = `BUDGET: ${budget} sentence(s)\n\n${heading}\n${earlier.map((t) => `${t.role === 'person' ? 'THEM' : 'YOU'}: ${t.text}`).join('\n') || '(nothing yet)'}\n\nCONTEXT\n${ctx.map((l) => `[${l.n}] ${l.text}`).join('\n') || '(nothing relevant)'}${goalsBlock}${removed.block}\n\nTHEIR NEW MESSAGE, THE ONE TO REPLY TO\n${newMessage}`;
  const out = await inTime(track(model(CONVERSE_SYSTEM, prompt), 'writer')).catch((err) => { if (err instanceof DeadlineError) throw err; return inTime(track(model(CONVERSE_SYSTEM, prompt), 'writer')); }).catch((err) => { if (err instanceof DeadlineError) throw err; console.warn(`[conversation] reply failed twice: ${(err as Error).message.slice(0, 200)}`); return null; });
  // The writer could not be reached twice, so what they meant is not known (PR #173 thread): it may be
  // a correction, and nothing was changed. The line claims no action and takes nothing in; it says so.
  if (!out) {
    const fallback: FallbackInfo = { path: 'writer_down', replyClass: 'chat', cut: 0, reasons: {}, retry: 'not_applicable', lastLine: true };
    console.warn(fallbackLogLine(fallback));
    return save({ intent: 'chat', replyClass: 'chat', fallback, reply: WRITER_DOWN, cut: [], used: [] });
  }
  const said = String(out.data.intent);
  let cls: ReplyClass = (['fyi', 'want', 'question', 'correction', 'chat'].includes(said) ? said : 'chat') as ReplyClass;
  if (looksLikeWant && (cls === 'fyi' || cls === 'chat')) cls = 'want';
  // The backend and app 041 know four intents: a want travels as an entry (`fyi`), named in replyClass.
  const intent: ConverseResult['intent'] = cls === 'want' ? 'fyi' : cls;

  if (cls === 'correction') {
    // Not raced: a correction that is applied is always echoed, or it never starts (PR #172 review).
    if (deadlineAt - Date.now() < Math.min(CORRECTION_MARGIN_MS, deadlineMs / 8)) throw new DeadlineError();
    const r = await track((options.correct ?? handleCorrection)(userId, text), 'writer');
    const reply = r.outcome === 'applied' ? (String(r.echo ?? '').trim() || 'I\'ve changed that, and I won\'t say it again.')
      // F358: an applied correction always confirms what changed, in words; never a bare "Got it.".
      : r.outcome === 'ask_own_words' ? `You wrote "${r.quote}"${r.writtenOn ? ` on ${r.writtenOn}` : ''}. Has that changed, or did I read it wrong?`
      : r.outcome === 'confirm' && r.candidates.length ? `Which did you mean: ${r.candidates.map((c) => `"${c.text}"`).join(', or ')}?` : lastWords('correction', text);
    // The correction's own model call is this turn's spending too.
    return save({ intent: 'correction', replyClass: 'correction', reply, cut: [], used: [] }, { pastDeadline: true });
  }

  const sentences = (Array.isArray(out.data.sentences) ? out.data.sentences : []).map(String).filter((s) => s.trim()).slice(0, 6);
  // Review of #179, H1 round 2, defence in depth: the writer's own words are checked too, turned back to first
  // person ("You want to hang yourself" reads as "i want to hang myself"). A hit means the message held risk
  // the rules missed: the reply is the fixed safety line, no want, no mark, no question, nothing echoed.
  const outRisk = sentences.map((s) => riskInReply(s.replace(CITE, ''))).find(Boolean);
  if (outRisk) {
    console.warn(riskLogLine(outRisk));
    return save({ intent: 'chat', replyClass: 'chat', safety: outRisk, reply: safetyReplyFor(outRisk), cut: [], used: [] });
  }
  // SHA-114 (F390/F391/F406): a stated want feeds goal discovery. Only a mark that the next daily goal read
  // is due; never a goal, never a model call here. Review of #179, M3: started after the reply is saved and
  // never awaited, so it adds nothing to the reply's time; a failure never touches the reply.
  if (cls === 'want') markDue = true;

  const byN = new Map(ctx.map((l) => [l.n, l]));
  // F358: what they just wrote is evidence for a reply to it (their own words, a moment ago). It is
  // never a citation: the reply is already tied to that entry, and forgetting the entry takes the reply.
  const justSaid = `(they just wrote, in their own words) ${newMessage}`;
  const goalEvidence = cls === 'want' ? goalTitles.map((g) => `(one of their goals) ${g}`) : [];
  // A journal entry gets a line or two back, and at most one question (F358: "no barrage of questions").
  const limit = cls === 'fyi' ? Math.min(budget, FYI_SENTENCES) : cls === 'want' ? WANT_SENTENCES : budget;
  const oneQuestion = cls === 'fyi' || cls === 'want';
  // Retro's own turns are not their words. In a thread the new message isn't in the turns yet, so it is added.
  const theirWords = [...turns.filter((t) => t.role === 'person').map((t) => t.text), ...(history ? [text] : [])];
  const cut: ConverseResult['cut'] = [];

  /** The deterministic checks every sentence passes after the guard, as a code and a reason. */
  const ruleIssue = (s: string, questionsSoFar: number): { code: CutCode; reason: string } | null => {
    const style = styleIssue(s);
    if (style) return { code: 'style', reason: style };
    if (restatesAsDiscovery(s, theirWords)) return { code: 'discovery', reason: 'restates their own words as a discovery (goal 18)' };
    if (removed.gists.some((g) => s.toLowerCase().includes(g))) return { code: 'removed', reason: 'repeats something they removed (F265)' };
    const stock = stockAck(s);
    if (stock) return { code: 'stock', reason: stock };
    const label = rawLabelIssue(s, contract.patterns.map((x) => x.label));
    if (label) return { code: 'label', reason: label };
    if (oneQuestion && /\?\s*$/.test(s) && questionsSoFar >= 1) return { code: 'second_question', reason: 'a second question back at a journal entry (F358)' };
    return null;
  };

  const kept: string[] = [], used = new Map<string, { kind: string; id: string }>();
  if (sentences.length) {
    const parsed = sentences.map((s) => ({ s, cites: [...s.matchAll(CITE)].map((m) => Number(m[1])), text: s.replace(CITE, '').replace(/\s+([.,;!?])/g, '$1').trim() }));
    // Review of #179, H2: for a want, a sentence that is word for word their message (or it turned to "you") is
    // an echo, decided here in code, and needs no guard call. Everything else goes through the full guard, and
    // a second-person statement with no claim checked never passes on that alone. The shared guard prompt is
    // the episodes' own and is not loosened for replies.
    const echo = parsed.map((p) => cls === 'want' && p.cites.length === 0 && isOwnWordsEcho(p.text, text));
    const toGuard = parsed.filter((_p, i) => !echo[i]);
    const checked = toGuard.length ? (await inTime(track(guardSentences(toGuard.map((p) => ({ text: p.text, evidence: [...(p.cites.map((n) => byN.get(n)?.text).filter(Boolean) as string[]), justSaid, ...goalEvidence] })), options.guard, now.toISOString().slice(0, 10)), 'guard'))).results : [];
    let g0 = 0;
    const results = parsed.map((_p, i) => (echo[i] ? null : checked[g0++]!));
    let questions = 0;
    parsed.forEach((p, i) => {
      const g = results[i];
      const guardIssue = g && g.verdict !== 'supported' ? { code: (g.reason === 'not checked' ? 'guard_unchecked' : 'guard') as CutCode, reason: g.reason } : null;
      const paraphrase = g && !p.cites.length && uncheckedParaphrase(p.text, g.claims.length, text) ? { code: 'guard' as CutCode, reason: 'a paraphrase of their message the guard found no claim in (review of #179, H2)' } : null;
      const issue = guardIssue ?? ruleIssue(p.text, questions) ?? paraphrase;
      if (issue) { cut.push({ sentence: p.text, reason: issue.reason, code: issue.code }); return; }
      // The budget counts what survives the checks, so a cut sentence never crowds out a good one.
      if (kept.length >= limit) { cut.push({ sentence: p.text, reason: `over the ${limit}-sentence budget (goal 18)`, code: 'budget' }); return; }
      kept.push(p.text);
      if (/\?\s*$/.test(p.text)) questions += 1;
      for (const n of p.cites) { const l = byN.get(n); if (l) used.set(`${l.kind}:${l.id}`, { kind: l.kind, id: l.id }); }
    });
  }
  if (kept.length) return save({ intent, replyClass: cls, reply: kept.join(' '), cut, used: [...used.values()].filter(citable) });

  // SHA-114: nothing the writer said survived (or it said nothing). Before the fixed last line, one retry
  // built only from their own words (ownWordsReflection: their sentence turned to "you", no paraphrase), so
  // the guard finds nothing in it they didn't just write. It is still checked like any sentence.
  const retry = await retryOwnWords();
  const reasons: Partial<Record<CutCode, number>> = {};
  for (const c of cut) if (c.code) reasons[c.code] = (reasons[c.code] ?? 0) + 1;
  const fallback: FallbackInfo = { path: sentences.length ? 'all_cut' : 'no_sentences', replyClass: cls, cut: cut.length, reasons, retry: retry.outcome, lastLine: !retry.kept.length };
  console.warn(fallbackLogLine(fallback));
  // The retry cites nothing: it rests only on the message it answers.
  if (retry.kept.length) return save({ intent, replyClass: cls, fallback, reply: retry.kept.join(' '), cut, used: [] });
  // F358: the reply is still never empty; the net makes no claim and cites nothing.
  return save({ intent, replyClass: cls, fallback, reply: lastWords(intent, text), cut, used: [] });

  async function retryOwnWords(): Promise<{ kept: string[]; outcome: RetryOutcome }> {
    const built = ownWordsReflection(text, cls);
    if (!built) return { kept: [], outcome: cls === 'question' ? 'not_applicable' : 'unbuildable' };
    // Review of #179, H2: the reflection is their message turned to "you" word for word, an echo by
    // construction (isOwnWordsEcho, checked again here), so it needs no guard call. H1 round 2: the retry
    // never asks anything; a question here is cut, so no fixed question can follow an echo.
    if (!built.every((s) => isOwnWordsEcho(s, text) && !/\?/.test(s) && !riskIn(s))) return { kept: [], outcome: 'cut' };
    const ok = built.filter((s) => !ruleIssue(s, 0));
    return { kept: ok, outcome: ok.length ? 'kept' : 'cut' };
  }
  }

  /** The answer with what every settled model call cost so far (writer, its retry, the correction's call, the guard). */
  function result(partial: Omit<ConverseResult, 'usage' | 'cost'>): ConverseResult {
    const { writer, guard } = spent;
    return {
      ...partial,
      ...(history ? { historyTruncated: history.truncated } : {}),
      usage: { inputTokens: writer.inputTokens + guard.inputTokens, outputTokens: writer.outputTokens + guard.outputTokens },
      cost: priced(writer, guard),
    };
  }

  /** Fallback before brain 160: the raw entries this reply rests on (cited as entry or a search item, and the one it answers) that are no longer this person's live rows. */
  async function goneEntries(r: ConverseResult): Promise<boolean> {
    const ids = [...new Set([...r.used.filter((u) => RAW_KINDS.has(u.kind)).map((u) => u.id.toLowerCase()), ...(options.rawContentId && raw ? [raw.id.toLowerCase()] : [])])];
    if (!ids.length) return false;
    const { data: live, error } = await db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId).in('id', ids);
    if (error) return true;
    const have = new Set(((live ?? []) as Array<{ id: string }>).map((x) => String(x.id).toLowerCase()));
    return ids.some((id) => !have.has(id));
  }

  /**
   * Nothing is said. With a backend entry and its request key (brain 165) that is still an outcome:
   * the person's turn is marked complete with no reply, so recovery can tell silence from an
   * unfinished save.
   */
  async function silent(r: ConverseResult): Promise<ConverseResult> {
    const quiet = { ...r, reply: '', used: [] as ConverseResult['used'] };
    if (options.rawContentId && raw && personTurnId) {
      const { data, error } = await callPersistence('save', () => db.rpc('conversation_entry_reply_save', { p_user: userId, p_text: '', p_used: [], p_raw: raw!.id, p_created_at: new Date(now.getTime() + 1).toISOString(), p_person: personTurnId }), r.cost);
      if (error) throw new ConversationPersistenceError('save', error.code, r.cost);
      if (!data || typeof data.saved !== 'boolean') throw new ConversationPersistenceError('save', 'unknown', r.cost);
      if (!data.saved) return { ...quiet, cut: [] };
    }
    return quiet;
  }

  async function save(partial: Omit<ConverseResult, 'usage' | 'cost'>, allow: { pastDeadline?: boolean } = {}): Promise<ConverseResult> {
    const r = result(partial);
    if (!r.reply) return silent(r);
    // Past the deadline the backend may already have called this turn silent: nothing is saved (review L7).
    if (!allow.pastDeadline && Date.now() >= deadlineAt) { console.warn('[conversation] reply finished past its deadline; nothing saved'); return silent(r); }
    if (options.rawContentId && raw) {
      // Linked to a backend entry: brain 165 checks the app's deletion tombstone, saves through 160's
      // conversation_reply_save (every citation checked under forget_entry's lock) and marks the
      // person's turn complete, all in one transaction. A failure is retryable, never a half-saved turn.
      const { data, error } = await callPersistence('save', () => db.rpc('conversation_entry_reply_save', { p_user: userId, p_text: r.reply, p_used: r.used, p_raw: raw!.id, p_created_at: new Date(now.getTime() + 1).toISOString(), p_person: personTurnId }), r.cost);
      if (error) throw new ConversationPersistenceError('save', error.code, r.cost);
      if (!data || typeof data.saved !== 'boolean') throw new ConversationPersistenceError('save', 'unknown', r.cost);
      return data.saved ? r : { ...r, reply: '', used: [], cut: [] };
    }
    // An entry or claim it quotes may have been deleted while it was being written (reviews H1b, 3 M4):
    // the reply would repeat words the person took back. Its own words are kept for working memory
    // only, never read as facts about the person. With a backend entry (BR1) the reply is stamped with
    // the entry it answers, so a lost answer is found by that id, never by order (review M1).
    // Saved through brain 160's conversation_reply_save: the check and the insert in one transaction
    // under forget_entry's own lock, so a forget either came first (nothing saved) or sweeps this turn.
    const dropped = { ...r, reply: '', used: [] as ConverseResult['used'] };
    const atomic = await db.rpc('conversation_reply_save', { p_user: userId, p_text: r.reply, p_used: r.used, p_raw: null, p_created_at: new Date(now.getTime() + 1).toISOString() });
    if (!atomic.error) return (atomic.data as { saved?: unknown } | null)?.saved === true ? r : dropped;
    if (!MISSING_FUNCTION.has(String((atomic.error as { code?: unknown }).code ?? ''))) { console.warn('[conversation] reply save failed; nothing saved'); return dropped; }
    // Before 160 is applied: check, insert, check again (a narrow gap remains; review 3 M4).
    if (await goneEntries(r)) return dropped;
    const { data: saved } = await db.from('conversation_turns').insert({ user_id: userId, role: 'companion', text: r.reply, used: r.used, ...(options.rawContentId && raw ? { raw_content_id: raw.id } : {}), created_at: new Date(now.getTime() + 1).toISOString() }).select('id').maybeSingle();
    if (await goneEntries(r)) {
      const savedId = (saved as { id?: string } | null)?.id;
      if (savedId) await db.from('conversation_turns').delete().eq('id', savedId).eq('user_id', userId);
      return dropped;
    }
    return r;
  }
}
