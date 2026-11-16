/**
 * Talking to it bit by bit (goal 18). Today's turns are working memory; the
 * brain is the long-term memory. Every sentence it says passes the same fact
 * check and style check as an episode, plus goal 18's own rules: a bounded
 * length, no restating your words as discovery, and nothing revealed outside
 * its context. Saying nothing is a valid reply. See approach-calibration.md, goal 18.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { usageLines } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { searchPerson, type SearchHit } from '../search/search';
import { trustOfItems } from '../search/answer';
import { readUnderstanding, type UnderstandingContract } from '../understanding/read';
import { guardSentences, type GuardModel } from '../writer/claim-guard';
import { styleIssue } from '../writer/style';
import { handleCorrection } from '../corrections/target';
import { mayReveal, restatesAsDiscovery, sentenceBudget } from './rules';
import { parseThreadTurns, threadHistory, THREAD_BUDGET, type ThreadTurn } from './history';
import { forgottenOf, MIN_CLAIM_CHARS, type ForgottenMark } from '../forget/marks';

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

export const CONVERSE_SYSTEM = `You are a calm, specific companion the person talks to during their day. You know them only through the numbered CONTEXT.
First decide what they're doing:
- "fyi": they're just telling you or sending something. Then say nothing (empty sentences) or one word of acknowledgement.
- "question": answer it in your first sentence, directly.
- "correction": they're saying something you believe about them is wrong.
- "chat": anything else.
Rules: at most BUDGET sentences, short, spoken. Never repeat what they just told you as if you'd noticed it. Never therapeutic-generic, never flattery. Every sentence that says something about them cites the context numbers it rests on, like [2]. Don't bring up anything they didn't ask about unless it truly helps right now.
Reply with JSON only: {"intent":"fyi|question|correction|chat","sentences":["... [1]"]}`;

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
export interface ConverseResult { intent: 'fyi' | 'question' | 'correction' | 'chat'; reply: string; cut: Array<{ sentence: string; reason: string }>; used: Array<{ kind: string; id: string }>; usage: ClaudeUsage; /** Priced by model (writer, guard), for the spend ledger (BEA.4). */ cost: CostLine[]; /** A journal thread's history was cut to the budget (the trigger for a rolling summary later). */ historyTruncated?: boolean; /** Only after a deadline miss: what the model calls still running then cost once they finish (never part of the JSON answer). */ lateCost?: Promise<CostLine[]> }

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
  for (const p of c.patterns) lines.push({ kind: 'pattern', id: p.id, text: `${p.label} (${p.instances} times)` });
  for (const h of hits) {
    if (h.kind === 'answer' && lines.some((l) => l.id === h.id)) continue;
    if (!mayReveal({ kind: h.kind, id: h.id, trust: h.trust ?? null }, theyAsked)) continue;
    lines.push({ kind: h.kind, id: h.id, text: `${h.happened_at ? `(${String(h.happened_at).slice(0, 10)}) ` : ''}${h.snippet}` });
  }
  return lines.slice(0, 40).map((l, i) => ({ ...l, n: i + 1 }));
}

export async function converse(userId: string, text: string, options: { now?: Date; model?: Model; guard?: GuardModel; db?: typeof supabase; contract?: UnderstandingContract; search?: typeof searchPerson; trustOf?: typeof trustOfItems; correct?: typeof handleCorrection; /** The entry the backend already stored for these words (BR1): no second raw_content row. */ rawContentId?: string; /** Backend request key for explicit linked reply completion. */ clientTurnId?: string; thread?: ThreadRef; threadContext?: ThreadContextReader; /** Tests only: the total deadline (default CONVERSE_DEADLINE_MS). */ deadlineMs?: number; /** Tests only: the tombstones (default: the latest understanding document's `forgotten`). */ tombstones?: ForgottenMark[] } = {}): Promise<ConverseResult> {
  const db = options.db ?? supabase;
  const now = options.now ?? new Date();
  const model = options.model ?? ((s, p) => claudeJsonCompletion<Raw>(s, p, { model: config.anthropic.writerModel, maxTokens: 500 }));
  const zero = { inputTokens: 0, outputTokens: 0 };
  // The real clock, not `now` (tests pin `now`): the deadline is about how long this run takes.
  const deadlineMs = options.deadlineMs ?? CONVERSE_DEADLINE_MS;
  const deadlineAt = Date.now() + deadlineMs;
  // What the model calls cost, added as each one settles (PR #172 review): a call the deadline stopped
  // waiting for is still billed, so it still counts, on time (cost) or after the answer (lateCost).
  const spent = { writer: { ...zero }, guard: { ...zero } };
  const running: Promise<unknown>[] = [];
  const track = <T extends { usage: ClaudeUsage }>(p: Promise<T>, k: 'writer' | 'guard'): Promise<T> => {
    const counted = p.then((v) => { spent[k].inputTokens += v.usage.inputTokens; spent[k].outputTokens += v.usage.outputTokens; return v; });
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
  try {
    return await reply();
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
  const theyAsked = asks(text);
  const contract = options.contract ?? await readUnderstanding(userId, db);
  // Their message was just saved; it is not context about itself.
  const thisRaw = (raw as { id: string } | null)?.id;
  const found = (await (options.search ?? searchPerson)(userId, text, { limit: 12 }).catch(() => [] as SearchHit[])).filter((h) => h.id !== thisRaw);
  // Search returns no trust, so each item's is looked up here (#170). A lookup that fails leaves it unknown, and unknown stays out.
  const trustOf = await (options.trustOf ?? trustOfItems)(found.filter((h) => h.kind === 'item').map((h) => h.id)).catch(() => new Map<string, string>());
  const hits = found.map((h) => (h.kind === 'item' ? { ...h, trust: trustOf.get(h.id) ?? null } : h));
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
  const budget = sentenceBudget(text);
  // F265: what they removed, read-only. A failed read shows nothing (the reply never depends on it).
  const marks = options.tombstones ?? await (async () => {
    try {
      const { data } = await db.from(Tables.USER_UNDERSTANDING).select('document').eq('user_id', userId).order('version', { ascending: false }).limit(1).maybeSingle();
      return forgottenOf((data as { document?: { forgotten?: unknown } } | null)?.document);
    } catch { return []; }
  })();
  const removed = tombstoneBlock(marks);

  // The new message is named on its own: turn order in the history can tie, and replying to the wrong one is the worst kind of forgetting.
  // A thread's turns are all before the new message (thread_context reads before its position).
  const earlier = history ? turns : turns.filter((t, i) => personTurnId ? t.id !== personTurnId : !(t.role === 'person' && t.text === text && i === turns.map((x) => x.text).lastIndexOf(text)));
  const heading = history ? 'EARLIER IN THIS THREAD' : 'EARLIER TODAY';
  const newMessage = history && text.length > THREAD_BUDGET.newMessageChars ? `${text.slice(0, THREAD_BUDGET.newMessageChars - 1)}…` : text;
  const prompt = `BUDGET: ${budget} sentence(s)\n\n${heading}\n${earlier.map((t) => `${t.role === 'person' ? 'THEM' : 'YOU'}: ${t.text}`).join('\n') || '(nothing yet)'}\n\nCONTEXT\n${ctx.map((l) => `[${l.n}] ${l.text}`).join('\n') || '(nothing relevant)'}${removed.block}\n\nTHEIR NEW MESSAGE, THE ONE TO REPLY TO\n${newMessage}`;
  const out = await inTime(track(model(CONVERSE_SYSTEM, prompt), 'writer')).catch((err) => { if (err instanceof DeadlineError) throw err; return inTime(track(model(CONVERSE_SYSTEM, prompt), 'writer')); }).catch((err) => { if (err instanceof DeadlineError) throw err; console.warn(`[conversation] reply failed twice: ${(err as Error).message.slice(0, 200)}`); return null; });
  if (!out) return save({ intent: 'chat', reply: '', cut: [], used: [] });
  const intent = (['fyi', 'question', 'correction', 'chat'].includes(String(out.data.intent)) ? out.data.intent : 'chat') as ConverseResult['intent'];

  if (intent === 'correction') {
    // Not raced: a correction that is applied is always echoed, or it never starts (PR #172 review).
    if (deadlineAt - Date.now() < Math.min(CORRECTION_MARGIN_MS, deadlineMs / 8)) throw new DeadlineError();
    const r = await track((options.correct ?? handleCorrection)(userId, text), 'writer');
    const reply = r.outcome === 'applied' ? r.echo
      : r.outcome === 'ask_own_words' ? `You wrote "${r.quote}"${r.writtenOn ? ` on ${r.writtenOn}` : ''}. Has that changed, or did I read it wrong?`
      : r.outcome === 'confirm' && r.candidates.length ? `Which did you mean: ${r.candidates.map((c) => `"${c.text}"`).join(', or ')}?` : 'Got it.';
    // The correction's own model call is this turn's spending too.
    return save({ intent, reply, cut: [], used: [] }, { pastDeadline: true });
  }

  const sentences = (Array.isArray(out.data.sentences) ? out.data.sentences : []).map(String).filter((s) => s.trim()).slice(0, 6);
  if (!sentences.length) return save({ intent, reply: '', cut: [], used: [] });
  const byN = new Map(ctx.map((l) => [l.n, l]));
  const parsed = sentences.map((s) => ({ s, cites: [...s.matchAll(CITE)].map((m) => Number(m[1])), text: s.replace(CITE, '').replace(/\s+([.,;!?])/g, '$1').trim() }));
  const { results } = await inTime(track(guardSentences(parsed.map((p) => ({ text: p.text, evidence: p.cites.map((n) => byN.get(n)?.text).filter(Boolean) as string[] })), options.guard, now.toISOString().slice(0, 10)), 'guard'));
  // Retro's own turns are not their words. In a thread the new message isn't in the turns yet, so it is added.
  const theirWords = [...turns.filter((t) => t.role === 'person').map((t) => t.text), ...(history ? [text] : [])];
  const kept: string[] = [], cut: ConverseResult['cut'] = [], used = new Map<string, { kind: string; id: string }>();
  parsed.forEach((p, i) => {
    const why = results[i]!.verdict !== 'supported' ? results[i]!.reason : styleIssue(p.text) ?? (restatesAsDiscovery(p.text, theirWords) ? 'restates their own words as a discovery (goal 18)' : null)
      ?? (removed.gists.some((g) => p.text.toLowerCase().includes(g)) ? 'repeats something they removed (F265)' : null);
    if (why) { cut.push({ sentence: p.text, reason: why }); return; }
    // The budget counts what survives the checks, so a cut sentence never crowds out a good one.
    if (kept.length >= budget) { cut.push({ sentence: p.text, reason: `over the ${budget}-sentence budget (goal 18)` }); return; }
    kept.push(p.text);
    for (const n of p.cites) { const l = byN.get(n); if (l) used.set(`${l.kind}:${l.id}`, { kind: l.kind, id: l.id }); }
  });
  return save({ intent, reply: kept.join(' '), cut, used: [...used.values()] });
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
