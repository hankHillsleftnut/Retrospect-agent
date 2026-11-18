/**
 * Goal 18's deterministic rules for a conversation reply. Pure.
 * See approach-calibration.md, goal 18.
 */

import { riskIn } from './risk';

// Crude stemming so "stayed" and "staying" count as the same word.
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, '');
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem);
const STOP = new Set(['the', 'and', 'that', 'this', 'with', 'you', 'your', 'for', 'was', 'are', 'but', 'have', 'has', 'had', 'not', 'just', 'like', 'from', 'about', 'it\'s', 'i\'m', 'what', 'when', 'were', 'been', 'they', 'them', 'there', 'their', 'then', 'than', 'into', 'out', 'all', 'can', 'get', 'got', 'did', 'does', 'really', 'very', 'some']);
const FRAMED = /\b(i notice|i noticed|it seems|it sounds like|sounds like|it looks like|i'm hearing|what i'm hearing|it appears|interesting(ly)?|i see that|you seem)\b/i;

/**
 * "Never restates what you just told it as if it discovered it": a sentence
 * framed as an observation whose content words are mostly the person's own
 * from today. Echoing to answer a question is fine; presenting it as insight isn't.
 */
export function restatesAsDiscovery(sentence: string, theirWordsToday: string[]): boolean {
  if (!FRAMED.test(sentence)) return false;
  // The framing ("it seems") isn't content; what's left is compared with their words.
  const mine = words(sentence.replace(FRAMED, ' '));
  if (mine.length < 3) return false;
  const theirs = new Set(theirWordsToday.flatMap(words));
  return mine.filter((w) => theirs.has(w)).length / mine.length >= 0.6;
}

/** Bounded length: about twice their message, 1 to 4 sentences, never a monologue. */
export function sentenceBudget(theirMessage: string): number {
  const theirWords = theirMessage.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.min(4, Math.ceil((theirWords * 2) / 20)));
}

export interface Revealable { kind: 'answer' | 'pattern' | 'saved' | 'item' | 'fact'; id: string; silentDomain?: boolean; flagged?: boolean; severity?: string; trust?: string | null }

/**
 * Context rules (CIMemories, ICLR 2026: prompts don't stop leaks, so rules do).
 * Unasked, nothing from a silent domain, nothing lint has flagged, no
 * extreme-severity pattern, no saved link; and never someone else's or an
 * automated sender's words as a fact about them.
 */
const KNOWN_TRUST = new Set(['own_words', 'own_material', 'record', 'reference', 'third_party', 'automated']);

export function mayReveal(x: Revealable, theyAsked: boolean): boolean {
  if (x.flagged) return false;
  // Fails closed (#170): an item whose trust is not known, or a trust value no rule knows, never reaches a reply.
  if (x.kind === 'item' && x.trust == null) return false;
  if (x.trust != null && !KNOWN_TRUST.has(x.trust)) return false;
  if (x.trust === 'automated' || x.trust === 'third_party') return false;
  // A file they keep is not known to be their words (change 19): only when they ask, never volunteered.
  if (x.trust === 'own_material' && !theyAsked) return false;
  if (theyAsked) return true;
  if (x.silentDomain) return false;
  if (x.severity === 'extreme') return false;
  if (x.kind === 'saved') return false;
  return true;
}

/**
 * SHA-114 (17 Nov 2026): a message that states a want, goal or intention in plain first-person words.
 * Conservative on purpose: it only ever turns a journal entry or chat into a `want` reply (two sentences,
 * their goals as context); it never makes a goal. "Going to" and "need to" are left to the writer, since
 * "I'm going to bed" is not a goal. Review of #179, M2: "hope" and "just want" (venting) are out; so are a
 * question, a hypothetical ("if I want to..."), someone else's want or reported speech ("she said I want
 * to..."), and a negation ("I want to never..."). The words before the want, in its sentence, may only be
 * fillers ("so", "honestly", "today"...).
 */
const WANT = /\b(?:i|i'm|im)\s+(?:really\s+|still\s+|also\s+)?(?:want|wanna|would like|'d like|plan|planning|intend|intending|aim|aiming|am planning|am aiming)\s+to\b(?!\s+(?:not|never|stop\s+wanting)\b)|\bi'd\s+(?:really\s+)?like\s+to\b(?!\s+(?:not|never)\b)|\bmy\s+(?:goal|plan|aim|dream)\s+is\b/i;
const FILLERS = new Set(['so', 'and', 'but', 'ok', 'okay', 'well', 'honestly', 'also', 'today', 'now', 'right', 'yeah', 'yes', 'anyway', 'anyways', 'basically', 'ultimately', 'finally', 'tonight', 'this', 'year', 'week', 'month', 'morning', 'think', 'i', 'guess', 'actually', 'oh', 'hey', 'lately', 'seriously', 'truly', 'for', 'real']);
const ASKS = /^(?:do|does|did|should|would|could|can|will|shall|what|why|how|when|where|who|which|is|am|are|was|were|if|suppose|imagine|maybe|perhaps|unless|whether)\b/i;
export function statesWant(message: string): boolean {
  const t = message.replace(/[‘’]/g, '\'').trim();
  if (!t || /\?/.test(t)) return false;
  // Risk language is never a want (review of #179, H1): no want class, no goal mark, no echo.
  if (riskIn(t)) return false;
  const m = WANT.exec(t);
  if (!m) return false;
  // The want's own sentence, up to the match: nothing but fillers before it (M2).
  const before = t.slice(0, m.index).split(/[.!;\n]/).pop()!.trim();
  if (ASKS.test(before) || (!before && ASKS.test(t.slice(m.index)))) return false;
  const lead = before.toLowerCase().replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean);
  return lead.every((w) => FILLERS.has(w));
}

/** First person to second, word for word. Nothing else in their sentence changes. */
const SWAP: Record<string, string> = {
  i: 'you', 'i\'m': 'you\'re', 'i\'ve': 'you\'ve', 'i\'ll': 'you\'ll', 'i\'d': 'you\'d',
  me: 'you', my: 'your', mine: 'yours', myself: 'yourself',
};
/** After "I" the verb changes too: "I am" / "I was" become "you are" / "you were". */
const AFTER_I: Record<string, string> = { am: 'are', was: 'were', 'wasn\'t': 'weren\'t' };
/** Words that would make the swap ambiguous: they talk to Retro ("you"), or about more than themselves ("we"). */
const UNSWAPPABLE = new Set(['you', 'your', 'yours', 'yourself', 'you\'re', 'you\'ve', 'you\'ll', 'you\'d', 'u', 'we', 'us', 'our', 'ours', 'we\'re', 'we\'ve', 'we\'ll', 'ourselves', 'im']);
export const REFLECTION_MAX_WORDS = 30;

/**
 * SHA-114: the retry before the fixed last line, for a want only (review of #179, M1). Their own sentence,
 * turned to "you", word for word: no paraphrase, no added feeling, motive or claim (an exact echo, see
 * isOwnWordsEcho). Review of #179, H1 round 2: a plain reflection with NO question. A fixed question after an
 * arbitrary echo ("You want to hang yourself. What would the first step be?") is the structural hazard, since
 * no word list is ever complete; only the model's own reply may ask a question, and only once the risk check
 * is clear. Null when it can't be built safely: not a want, risk language, not one short first-person
 * sentence, a question, or "you"/"we" in it. Pure.
 */
export function ownWordsReflection(message: string, replyClass: string): string[] | null {
  // Review of #179, M1: only a want is reflected. A journal entry or chat is never echoed back ("You hate
  // yourself.", "You need to sleep."): F358 says a journal reply is not a summary of it.
  if (replyClass !== 'want') return null;
  // Risk language is never echoed back (review of #179, H1).
  if (riskIn(message)) return null;
  const t = message.replace(/[‘’]/g, '\'').replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '').trim();
  if (!t || /[?\n]/.test(t) || /[.!;:]\s+\S/.test(t) || /["“”]/.test(t)) return null;
  const tokens = t.split(' ');
  if (tokens.length < 2 || tokens.length > REFLECTION_MAX_WORDS) return null;
  const bare = (w: string) => w.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, '');
  if (!['i', 'i\'m', 'i\'ve', 'i\'ll', 'i\'d'].includes(bare(tokens[0]!))) return null;
  if (tokens.some((w) => UNSWAPPABLE.has(bare(w)))) return null;
  const out = swapPerson(tokens);
  const sentence = `${out.join(' ').replace(/^./, (c) => c.toUpperCase()).replace(/[,;:\-–—]+$/, '')}.`;
  return [sentence];
}

/** Their words turned to "you", word for word (SWAP, and AFTER_I after an "I"). Pure. */
function swapPerson(tokens: string[]): string[] {
  const bare = (w: string) => w.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, '');
  let prevI = false;
  return tokens.map((w) => {
    const b = bare(w);
    const swapped = SWAP[b] ?? (prevI ? AFTER_I[b] : undefined);
    prevI = b === 'i';
    return swapped ? w.replace(new RegExp(b.replace(/'/g, '\''), 'i'), swapped) : w;
  });
}

const plain = (s: string) => ` ${s.toLowerCase().replace(/[‘’]/g, '\'').replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;

/**
 * Review of #179, H2: the reply path's only echo tolerance, and it is deterministic. A sentence counts as an
 * echo of their message when its words (case and punctuation aside) are an exact run of the message's words,
 * or of the message turned to "you" word for word (swapPerson; only when the message has no "you"/"we" in
 * it, so the swap is unambiguous). At least two words. Anything paraphrased is not an echo and goes through
 * the full claim guard. Risk text is never an echo. Pure.
 */
export function isOwnWordsEcho(sentence: string, message: string): boolean {
  if (riskIn(message) || riskIn(sentence)) return false;
  const s = plain(sentence);
  if (s.trim().split(' ').filter(Boolean).length < 2) return false;
  if (plain(message).includes(s)) return true;
  const tokens = message.replace(/[‘’]/g, '\'').replace(/\s+/g, ' ').trim().split(' ');
  const bare = (w: string) => w.toLowerCase().replace(/^[^a-z']+|[^a-z']+$/g, '');
  if (tokens.some((w) => UNSWAPPABLE.has(bare(w)))) return false;
  return plain(swapPerson(tokens).join(' ')).includes(s);
}

/**
 * Review of #179, H2: zero claims never auto-pass a paraphrase. A stated sentence in second person ("You ...")
 * whose content words are mostly their message's, yet in which the guard found no claim at all, is a
 * paraphrase of what they wrote that it did not check (an exact echo is isOwnWordsEcho and never gets here),
 * so in a reply it does not pass on that alone. Questions keep the guard's own presupposition rule. Pure.
 */
export function uncheckedParaphrase(sentence: string, claims: number, message: string): boolean {
  if (claims > 0 || /\?\s*$/.test(sentence.trim())) return false;
  if (!/\b(?:you|your|you're|you've|you'll|you'd|yours|yourself)\b/i.test(sentence.replace(/[‘’]/g, '\''))) return false;
  const mine = words(sentence);
  if (mine.length < 2) return false;
  const theirs = new Set(words(message));
  return mine.filter((w) => theirs.has(w)).length / mine.length >= 0.5;
}

/** A want gets at least two sentences, so one cut sentence never empties it (SHA-114); still bounded. */
export const WANT_SENTENCES = 2;
