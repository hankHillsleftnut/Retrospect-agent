/**
 * What a reading must pass before it can reach a script. Plain code, no model:
 * a model may suggest what a person is like, but never decide alone that it may be said.
 */
import { isClinical } from '../hypotheses/validate';
import type { Numbered } from './evidence';

const STOP = new Set('a an and are as at be been but by did do does for from had has have he her him his i if in into is it its just me my not of on or our she so that the their them then there they this to was we were what when which who will with you your'.split(' '));
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)));

/** How much of `a` is already in `b`, from 0 to 1. */
export function overlap(a: string, b: string): number {
  const x = words(a), y = words(b);
  if (!x.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / x.size;
}

/** At or above this share of repeated words, a "reading" is one of their own lines handed back. */
export const ECHO = 0.8;
/** At or above this share, a guess is one they already said no to. */
export const SAME_GUESS = 0.6;

/** Pure: the same idea as something they already said no to, whichever way round the words are shared. */
export function refusedBefore(line: string, refused: string[]): boolean {
  return refused.some((d) => overlap(d, line) >= SAME_GUESS || (words(line).size >= 3 && overlap(line, d) >= SAME_GUESS));
}

export function supportsOf(because: unknown, items: Numbered[]): Numbered[] {
  const byN = new Map(items.map((i) => [i.n, i]));
  const ns = Array.isArray(because) ? [...new Set(because.map(Number))] : [];
  return ns.map((n) => byN.get(n)).filter((x): x is Numbered => !!x);
}

const daysOf = (s: Numbered[]) => new Set(s.flatMap((x) => x.dates ?? [x.date])).size;

/** Null when the reading may go on, otherwise why it can't. */
export function readingProblem(claim: string, supports: Numbered[], refused: string[] = []): string | null {
  if (!claim.trim()) return 'empty';
  if (isClinical(claim)) return 'clinical';
  if (supports.length < 2) return 'rests on fewer than two things';
  if (daysOf(supports) < 2) return 'rests on a single day';
  if (supports.some((s) => overlap(claim, s.text) >= ECHO)) return 'repeats one of their own lines';
  if (refusedBefore(claim, refused)) return 'they already said no to this';
  return null;
}

/** A guess is the riskiest thing Retro says, so it needs two kinds of evidence, or three separate days. */
export function guessProblem(question: string, supports: Numbered[], refused: string[]): string | null {
  const basic = readingProblem(question, supports, refused);
  if (basic) return basic;
  if (!question.trim().endsWith('?')) return 'not a question';
  if (new Set(supports.map((s) => s.source)).size < 2 && daysOf(supports) < 3) return 'too few kinds of evidence';
  return null;
}
