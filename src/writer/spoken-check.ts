/**
 * What may be said out loud (change 14; F78, F115).
 *
 * Two things went wrong in spoken scripts: the host read out the brain's own
 * bookkeeping ("I'm 45% sure of that, from 2 independent sources"), and a
 * script sometimes stopped in the middle of a sentence ("so call it a").
 *
 * The cause is fixed where the writer is briefed: `surenessWords` turns a
 * counted confidence and a source count into plain words from one fixed
 * ladder, so the writer never holds a number it could read out. The checks
 * below are the backstop, in code, run on every sentence and again on the
 * finished script before any voice is paid for. Pure, no model.
 *
 * Judged by tests/fixtures/gates/w-script-words.json.
 */

// ── How sure, in words ───────────────────────────────────────────────────────

export interface Sureness {
  /** "a guess", "fairly sure", ... or "confirmed" when the person said so themselves. */
  sure: string;
  /** "once", "a few times", ... or null when nothing has been counted. */
  seen: string | null;
  /** One line for the writer's facts; never holds a digit. */
  line: string;
}

/**
 * One ladder, used everywhere a writer is told how sure the brain is. A fixed
 * vocabulary so the same number always gives the same words (listeners read
 * loose probability words very differently from one another; a small fixed
 * set is what keeps them meaning something).
 */
export function surenessWords(confidence: number | string | null | undefined, sources: number | string | null | undefined, confirmed = false): Sureness {
  if (confirmed) return { sure: 'confirmed', seen: null, line: 'They confirmed this themselves, so it can be said plainly.' };
  const c = Number(confidence ?? 0);
  const n = Math.max(0, Math.floor(Number(sources ?? 0)) || 0);
  const sure = !(c >= 0.4) ? 'a loose guess' : c < 0.6 ? 'a guess' : c < 0.8 ? 'a fair read, not certain' : 'fairly sure';
  const seen = n === 0 ? null : n === 1 ? 'once' : n === 2 ? 'a couple of times' : n <= 5 ? 'a few times' : 'many times';
  const how = sure === 'fairly sure' ? 'You can sound fairly sure of this' : `Treat this as ${sure}`;
  // Often seen yet still a guess means the signs don't agree: say both, so the line doesn't read as a slip.
  const join = sure !== 'fairly sure' && n >= 3 ? ', even though it has come up' : '; it has come up';
  const line = `${how}${seen ? `${join} ${seen} in what they have written and done` : ''}. Say how sure you are only in plain words like these.`;
  return { sure, seen, line };
}

// ── Internals that must never be spoken ──────────────────────────────────────

const INTERNALS: Array<[RegExp, string]> = [
  [/\d\s*(%|percent|per cent)\s*(sure|certain|confident|confidence|likely|chance|probab)/i, 'a percentage of sureness'],
  [/\bconfiden(ce|t)\b[^.!?]{0,24}\d/i, 'a confidence number'],
  [/\bindependent\s+sources?\b/i, '"independent sources"'],
  [/\b\d+\s+sources?\b(?!\s+of\b)/i, 'a count of sources'],
  [/\b\d+\s+before,\s*\d+\s+recent/i, 'raw counts'],
  [/\b(asked|stated)\s+register\b/i, 'a register name'],
  [/\b(trust class|evidence (weight|kind)|claim guard|outline section)\b/i, 'the brain\'s own vocabulary'],
  [/\b[a-z]{2,}(_[a-z]{2,})+\b/, 'a code name'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'an id'],
  [/\b(pattern|answer|shift|why|hypothesis|inbox|saved|question):[\w-]{2,}/i, 'a section id'],
];

/** Why a line can't be spoken as written, or null. */
export function internalsIssue(text: string): string | null {
  for (const [re, what] of INTERNALS) if (re.test(text)) return `reads out ${what}, which is ours, not theirs (change 14)`;
  return null;
}

// ── Stopping mid-sentence ────────────────────────────────────────────────────

/** Ends on . ! ? or an ellipsis, with any closing quote or bracket after it. */
const ENDS_WHOLE = /[.!?…]["'”’)\]]*$/;

/** True when the text stops before its sentence does. An empty text has no sentence to break. */
export function endsMidSentence(text: string): boolean {
  // A closing delivery tag ("[pause]") is a direction to the voice, not a word.
  const t = text.trim().replace(/(\s*\[[^\]\n]{1,40}\])+$/, '').trim();
  return t.length > 0 && !ENDS_WHOLE.test(t);
}

/** Why one written sentence is cut before it reaches the script, or null. */
export function spokenIssue(sentence: string): string | null {
  return internalsIssue(sentence) ?? (endsMidSentence(sentence) ? 'stops mid-sentence (change 14)' : null);
}

// ── The finished script ──────────────────────────────────────────────────────

export interface ScriptIssue { kind: 'internals' | 'mid_sentence'; detail: string }

/** Sentences as spoken: split after . ! ? … when a space follows (so 10:30 and 6.1 stay whole). */
export function sentencesOf(script: string): string[] {
  return script.split(/(?<=[.!?…]["'”’)\]]*)\s+/).map((s) => s.trim()).filter(Boolean);
}

/** Everything that makes a script unfit to speak. Empty means it may go to the voice. */
export function scriptIssues(script: string): ScriptIssue[] {
  const issues: ScriptIssue[] = [];
  for (const s of sentencesOf(script)) {
    const why = internalsIssue(s);
    if (why) issues.push({ kind: 'internals', detail: why });
  }
  if (endsMidSentence(script)) issues.push({ kind: 'mid_sentence', detail: 'the script stops mid-sentence' });
  return issues;
}

/**
 * A script from a writer that isn't checked line by line (the older episode
 * path): sentences that read out internals are dropped, and so is a last
 * sentence that never finishes. Paragraph breaks are kept. What was removed is
 * returned so the caller can count it.
 */
export function fitToSpeak(script: string): { script: string; removed: string[] } {
  const removed: string[] = [];
  const paragraphs = script.split(/\n\s*\n/).map((p) => sentencesOf(p).filter((s) => {
    if (!internalsIssue(s)) return true;
    removed.push(s);
    return false;
  }));
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const p = paragraphs[i]!;
    if (!p.length) continue;
    if (endsMidSentence(p[p.length - 1]!)) removed.push(p.pop()!);
    break;
  }
  return { script: paragraphs.map((p) => p.join(' ')).filter(Boolean).join('\n\n'), removed };
}

/** Thrown before any voice call; the message never carries the script's words. */
export class ScriptNotFitToSpeak extends Error {
  constructor(readonly issues: ScriptIssue[]) {
    super(`script not fit to speak: ${[...new Set(issues.map((i) => i.kind))].join(', ')} (${issues.length})`);
    this.name = 'ScriptNotFitToSpeak';
  }
}

/** The gate in front of the voice: throws unless the script is clean. */
export function assertFitToSpeak(script: string): void {
  const issues = scriptIssues(script);
  if (issues.length) throw new ScriptNotFitToSpeak(issues);
}
