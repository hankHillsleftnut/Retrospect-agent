/**
 * BR.insight: what a thread must pass before it may exist. Two layers.
 *
 *  gateThread    pure code, no model: the form of the question and the truth of the quotes. Every quote must
 *                be verbatim in the entry it cites (verifyExcerpt), and the pack holds own words only, so a
 *                line from automated mail, a third party or a calendar has nothing to match.
 *  judgeThread   pure code over a blinded skeptic's yes/no answers and the claim guard. The models only report;
 *                this decides. Anything not judged is dropped (fail closed).
 *
 * The admission test is docs/second-brain/15's: could the person disagree? So a thread is always one question,
 * carries the most ordinary reading in which there is no thread at all, and never states a cause. No confidence
 * number exists: stated confidence is miscalibrated (design change C4). Drop reasons are codes only, never text.
 */

import { verifyExcerpt } from '../brain/verify-span';
import type { TrustClass } from '../brain/trust';
import { hasVerdictWord } from '../goals/verdict-words';
import { quotedSpans } from '../goals/read-check';
import { isClinical } from '../hypotheses/validate';
import type { GuardResult } from '../writer/claim-guard';
import { LENSES, type LensId } from './lenses';

export const MAX_QUESTION_WORDS = 32;
export const MIN_QUOTE_CHARS = 12;
export const MAX_QUOTE_CHARS = 240;
export const MAX_QUOTES = 4;
export const MIN_SPAN_DAYS = 5;
/** A change of story needs time to be a change. */
export const MIN_STORY_SPAN_DAYS = 14;
const SAME_WORDS = 0.5;
const DAY = 864e5;

export type ThreadDrop =
  | 'no_lens' | 'clinical' | 'not_question' | 'too_long' | 'why' | 'verdict' | 'flattery' | 'stock_phrase'
  | 'no_other_reading' | 'quote_failed' | 'sensitive' | 'one_entry' | 'too_close' | 'restated' | 'not_anchored' | 'declined'
  | 'unchecked' | 'out_of_context' | 'fits_anyone' | 'already_said' | 'unsupported' | 'outweighed';

export interface PackEntry { ref: string; id: string; at: string; text: string; trust: TrustClass }
export interface RawThread { lens?: unknown; question?: unknown; quotes?: unknown; otherReading?: unknown }
export interface ThreadQuote { ref: string; id: string; at: string; text: string; start: number; end: number }
export interface Thread { lens: LensId; question: string; quotes: ThreadQuote[]; otherReading: string; against: ThreadQuote[] }
export type Gated = { ok: true; thread: Thread } | { ok: false; code: ThreadDrop };

/** Words about a cause. A thread connects; it never explains (a why needs a live pattern, brain/why.ts). */
const WHY = [
  /^\s*why\b/i, /\bbecause\b/i, /\bdue to\b/i, /\bdriven by\b/i, /\bstems? from\b/i, /\broot(ed)? (cause|in)\b/i, /\bcaused? by\b/i,
  /\bthe reason\b/i, /\bthat'?s why\b/i, /\ba way (to|of) (avoid|escap|hid|cop|protect)/i, /\bin order to\b/i, /\bcoping\b/i, /\bdefen[cs]e mechanism\b/i,
];
/** A label on the person, or a question that already knows its answer. */
const VERDICT = [
  /\byou('re| are) (a|an|the|someone|somebody)\b/i, /\b(kind|sort|type) of person\b/i, /\bpersonality\b/i, /\byou (always|never)\b/i,
  /\bisn'?t it\b/i, /\baren'?t you\b/i, /\bdon'?t you think\b/i, /\bwouldn'?t you\b/i, /\bsurely\b/i, /\bobvious(ly)?\b/i, /\bclearly\b/i, /\bof course\b/i,
  /\bdeep down\b/i, /\bunconscious(ly)?\b/i, /\bsubconscious(ly)?\b/i, /\breally (are|mean|want)\b/i,
];
/** Models affirm people far more than people do, and readers rate it higher (Cheng et al. 2025): keep it out by rule. */
const FLATTERY = [/\b(brave|courageous|amazing|incredible|inspiring|impressive|wonderful|remarkable|admirable|beautiful|proud of you|so strong)\b/i];
/** Stock phrases that fit almost anyone and are accepted anyway (Forer 1949). Not all of them: the skeptic takes the rest. */
const STOCK = [
  /\bwork[- ]life\b/i, /\bbalance in your life\b/i, /\b(true|authentic|real) self\b/i, /\bauthentic/i, /\binner (child|voice|critic)\b/i, /\bfear of (failure|success|change)\b/i,
  /\bimpost[eo]r\b/i, /\bperfectionis/i, /\bpeople[- ]pleas/i, /\bcomfort zone\b/i, /\bdeeper meaning\b/i, /\b(life'?s|your|a sense of) purpose\b/i, /\bself[- ](worth|esteem|care|doubt)\b/i,
  /\bboundar(y|ies)\b/i, /\bhard(er)? on yourself\b/i, /\bmore than you (realise|realize|know|admit)\b/i, /\bwho you (really|truly) are\b/i,
];
const ASKS = /^\W*(is|are|was|were|do|does|did|could|can|might|may|would|will|has|have|had|what|when|where|which|who|whose|how|(is|are|was|were|do|does|did)n['\u2019]?t)\b/i;
const STATES = /^\W*you('re|\u2019re| are)\b/i;
/** The asking part: past a lead-in that sets two quotes beside each other, or a short opening clause. */
const asks = (q: string): boolean => { const tail = q.replace(/^.*:\s+(?=\S)/, ''); return ASKS.test(tail) || ASKS.test(tail.replace(/^[^,?]{0,60},\s+/, '')); };

const GENERIC = new Set(`that this these those with have having your yours you what when where which while could would should might about been being more most some same time times
  work life people keep keeps kept like just them they there their than then from were does doing done both each even ever much many also only over into toward towards seem seems
  wrote write writes written said saying says words word thing things something anything everything feel feels felt feeling want wants wanted wanting really know knew think thought
  make makes made making didn doesn wasn isn aren still after before again very good well part once other another between under whether perhaps maybe`.split(/\s+/));

const stem = (w: string): string => w.replace(/(ing|ed|es|s)$/, '');
/** The content words of a text, stemmed: what is left once words that fit anyone are gone. */
export function contentWords(text: string): Set<string> {
  const words = text.normalize('NFKC').toLowerCase().replace(/['’]/g, '').match(/\p{L}{4,}/gu) ?? [];
  return new Set(words.filter((w) => !GENERIC.has(w)).map(stem));
}
export function overlap(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter((w) => b.has(w)).length;
  return shared / Math.max(1, new Set([...a, ...b]).size);
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const wordCount = (t: string): number => t.split(/\s+/).filter(Boolean).length;
const QUOTED = '\u0001';
/** Sentences, counted outside quotation marks: "You never wanted it. Is that right?" is two. A quote may end one. */
const sentencesOf = (t: string): string[] => t.replace(/["\u201c][^"\u201d]*["\u201d]/g, (q) => (/[.!?]["\u201d]$/.test(q) ? `${QUOTED}.` : QUOTED)).split(/(?<=[.!?])\s+(?=[\p{Lu}\u0001"\u201c])/u).map((s) => s.trim()).filter(Boolean);
/**
 * One question, or their own words laid side by side and then the question (docs/15's shape). The lead-in may only
 * set out quotes: it must hold one, and each is verified below. "You never wanted it. Is that right?" has none.
 */
const askingPart = (question: string): string => { const parts = sentencesOf(question); return parts[parts.length - 1] ?? ''; };

/** Does the asking sentence hand back a run of their own words? The lead-in may recite; the question must not. */
const LEAD = /^(the|a|an|my|your|in|on|at|of|to|and|or|but)$/;
export function echoes(asking: string, entry: string): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/['\u2019]/g, '').match(/[\p{L}\p{N}]+/gu) ?? [];
  const theirs = ` ${norm(entry).join(' ')} `;
  const ours = norm(asking.replace(QUOTED, ' '));
  return ours.some((w, i) => i + 2 < ours.length && !LEAD.test(w) && !GENERIC_ECHO.has(w) && theirs.includes(` ${ours.slice(i, i + 3).join(' ')} `));
}
const GENERIC_ECHO = new Set(['is', 'are', 'was', 'were', 'do', 'does', 'did', 'you', 'i', 'it', 'that', 'this', 'what', 'how', 'could', 'might', 'would', 'have', 'has', 'had']);

function wellFormed(question: string): boolean {
  const parts = sentencesOf(question);
  if (!question.endsWith('?') || STATES.test(question) || parts.length < 1 || parts.length > 2 || !asks(parts[parts.length - 1]!)) return false;
  return parts.length === 1 || parts[0]!.includes(QUOTED);
}

/** The form of the question, the quotes, the time between them. Pure. */
export function gateThread(raw: RawThread, pack: Map<string, PackEntry>, declined: string[] = []): Gated {
  const no = (code: ThreadDrop): Gated => ({ ok: false, code });
  const lens = str(raw.lens), question = str(raw.question), otherReading = str(raw.otherReading);
  if (!(lens in LENSES)) return no('no_lens');
  // Clinical is first and absolute, as in hypotheses/validate.ts.
  if (isClinical(question) || isClinical(otherReading)) return no('clinical');
  if (WHY.some((r) => r.test(question))) return no('why');
  if (!wellFormed(question)) return no('not_question');
  if (wordCount(question) > MAX_QUESTION_WORDS) return no('too_long');
  if (hasVerdictWord(question) || VERDICT.some((r) => r.test(question))) return no('verdict');
  if (FLATTERY.some((r) => r.test(question))) return no('flattery');
  if (STOCK.some((r) => r.test(question))) return no('stock_phrase');
  if (otherReading.length < 20) return no('no_other_reading');

  const quotes: ThreadQuote[] = [];
  for (const q of (Array.isArray(raw.quotes) ? raw.quotes : []).slice(0, MAX_QUOTES) as Array<{ entry?: unknown; text?: unknown }>) {
    const quote = checkQuote(q, pack);
    if (!quote) return no('quote_failed');
    if (isClinical(quote.text)) return no('sensitive');
    quotes.push(quote);
  }
  const entries = new Set(quotes.map((q) => q.id));
  if (entries.size < 2) return no('one_entry');
  const times = quotes.map((q) => Date.parse(q.at));
  const span = (Math.max(...times) - Math.min(...times)) / DAY;
  if (span < (lens === 'story' ? MIN_STORY_SPAN_DAYS : MIN_SPAN_DAYS)) return no('too_close');
  // Words the question itself puts in quotation marks are held to the same rule as its quotes.
  const spoken = quotedSpans(question);
  if (!spoken.balanced || !spoken.spans.every((span) => quotes.some((q) => verifyExcerpt(span, pack.get(q.ref)!.text).ok))) return no('quote_failed');
  // Every pair saying the same thing is a count, which the promoter already does better.
  const words = quotes.map((q) => contentWords(q.text));
  if (words.every((a, i) => words.every((b, j) => i >= j || overlap(a, b) >= SAME_WORDS))) return no('restated');
  const theirs = new Set(words.flatMap((w) => [...w]));
  if (![...contentWords(question)].some((w) => theirs.has(w))) return no('not_anchored');
  if (quotes.some((q) => echoes(askingPart(question), pack.get(q.ref)!.text))) return no('already_said');
  const asked = contentWords(question);
  if (declined.some((d) => overlap(contentWords(d), asked) >= SAME_WORDS)) return no('declined');
  return { ok: true, thread: { lens: lens as LensId, question, quotes, otherReading, against: [] } };
}

/** One quote, verbatim in the own-words entry it names, with where it sits. Null when it is not. */
export function checkQuote(q: { entry?: unknown; text?: unknown }, pack: Map<string, PackEntry>): ThreadQuote | null {
  const entry = pack.get(str(q?.entry));
  const text = str(q?.text);
  if (!entry || entry.trust !== 'own_words' || text.length < MIN_QUOTE_CHARS || text.length > MAX_QUOTE_CHARS) return null;
  const hit = verifyExcerpt(text, entry.text, { minLength: MIN_QUOTE_CHARS });
  if (!hit.ok) return null;
  return { ref: entry.ref, id: entry.id, at: entry.at, text: hit.matchedText, start: hit.charStart, end: hit.charEnd };
}

export interface SkepticJudgement { quotes?: Array<{ q?: unknown; bears?: unknown }>; fitsAnyone?: unknown; alreadySaid?: unknown; against?: unknown }

/**
 * The decision, from the skeptic's answers and the claim guard's. Pure. Only a plain `false` clears a doubt: a
 * missing or malformed answer drops the thread. A quote that does not bear is taken out, and what is left must still
 * reach two entries and hold every word the question quotes. Evidence against is kept and shown beside the thread;
 * when there is as much against as for, the thread goes.
 */
export function judgeThread(t: Thread, j: SkepticJudgement | undefined, guard: GuardResult | undefined, pack: Map<string, PackEntry>): { ok: true; thread: Thread } | { ok: false; code: ThreadDrop } {
  if (!j || !guard || !Array.isArray(j.quotes)) return { ok: false, code: 'unchecked' };
  const bears = new Map(j.quotes.map((q) => [Number(q.q), q.bears]));
  const quotes = t.quotes.filter((_, i) => bears.get(i) === true);
  const spans = quotedSpans(t.question).spans;
  if (new Set(quotes.map((q) => q.id)).size < 2 || !spans.every((s) => quotes.some((q) => verifyExcerpt(s, pack.get(q.ref)!.text).ok))) return { ok: false, code: 'out_of_context' };
  if (j.alreadySaid !== false) return { ok: false, code: 'already_said' };
  if (j.fitsAnyone !== false) return { ok: false, code: 'fits_anyone' };
  if (guard.verdict !== 'supported') return { ok: false, code: 'unsupported' };
  const cited = new Set(quotes.map((q) => q.id));
  const against = (Array.isArray(j.against) ? j.against : [])
    .map((a) => checkQuote(a as { entry?: unknown; text?: unknown }, pack))
    .filter((a): a is ThreadQuote => a !== null && !cited.has(a.id));
  if (against.length >= quotes.length) return { ok: false, code: 'outweighed' };
  return { ok: true, thread: { ...t, quotes, against } };
}
