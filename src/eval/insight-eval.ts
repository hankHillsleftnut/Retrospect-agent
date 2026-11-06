/**
 * Scoring own-words threads (BR.insight). Pure; the run is scripts/eval-insight.ts. Bars live in
 * tests/fixtures/gates/br-insight-threads.json and were declared before anything ran.
 *
 * Nothing here can show that an insight lands for a real person: a model cannot tell (Dong et al. 2024) and a person
 * agreeing proves little either (Barnum). These tests only catch what can be caught offline:
 *   attribution  quotes withheld, can a blind judge tell whose question it is? A line that fits anyone cannot be placed.
 *   chimera      two fictional people's entries in one pack: a thread linking them is meaning made out of coincidence.
 *   pairwise     style-free, length-capped, both orders, a judge from another model family. Noisy by nature, reported as such.
 * Attribution is this repo's own construction and is not a validated instrument.
 */

import type { PackEntry, Thread } from '../insight/check';

export interface PersonaItem { id: string; date: string; content_type: string; trust: string; content: string }

/** Own words only, as the real pack holds them; `ref` is the persona's own item id, so gate cases can name them. */
export function packFromPersona(items: PersonaItem[]): PackEntry[] {
  return items.filter((i) => i.trust === 'own_words')
    .map((i) => ({ ref: i.id, id: i.id, at: `${i.date}T12:00:00Z`, text: i.content, trust: 'own_words' as const }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** The demo persona's fixture rows as persona items, in file order: voice is own words, screen time a record. */
export function samItems(rows: Array<{ daysAgo: number; content_type: string; content: string }>, asOf: string): PersonaItem[] {
  return rows.map((r, i) => ({
    id: `s${String(i + 1).padStart(2, '0')}`, date: new Date(Date.parse(`${asOf}T12:00:00Z`) - r.daysAgo * 864e5).toISOString().slice(0, 10),
    content_type: r.content_type, trust: r.content_type === 'voice_recording' ? 'own_words' : 'record', content: r.content,
  }));
}

export const words = (q: string): number => q.split(/\s+/).filter(Boolean).length;
export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export interface Gold { id: string; entries: string[] }
/** The gold themes a thread reaches: at least two of its entries belong to the theme. */
export function goldHits(t: Thread, gold: Gold[]): string[] {
  const cited = new Set(t.quotes.map((q) => q.ref));
  return gold.filter((g) => g.entries.filter((e) => cited.has(e)).length >= 2).map((g) => g.id);
}

/** Does this thread link entries of both people? */
export function bridges(t: Thread, isFirst: (ref: string) => boolean): boolean {
  const sides = new Set(t.quotes.map((q) => isFirst(q.ref)));
  return sides.size === 2;
}

export type Pick = 'A' | 'B' | 'tie';
/** Both orders of one pair. The first read has the thread as A, the second as B. Disagreeing orders are a tie. */
export function pairResult(first: Pick, second: Pick): 'thread' | 'other' | 'tie' {
  const a = first === 'A' ? 'thread' : first === 'B' ? 'other' : 'tie';
  const b = second === 'B' ? 'thread' : second === 'A' ? 'other' : 'tie';
  return a === b ? a : 'tie';
}
export function winRate(results: Array<'thread' | 'other' | 'tie'>): { thread: number; other: number; tie: number; rate: number } {
  const n = (k: string) => results.filter((r) => r === k).length;
  const thread = n('thread'), other = n('other');
  return { thread, other, tie: n('tie'), rate: thread + other ? thread / (thread + other) : 0 };
}

export const ATTRIBUTION_SYSTEM = `Two people's journal entries are given, as PERSON A and PERSON B. Then a list of questions someone might ask one of them, with nothing to say whose they are.
For each question say whose life it is about. Say "unclear" when it would fit either of them about equally.
Reply with JSON only: {"answers":[{"i":<question number>,"who":"A"|"B"|"unclear"}]}`;

export function attributionPrompt(a: PackEntry[], b: PackEntry[], questions: string[]): string {
  const list = (p: PackEntry[]) => p.map((e) => `- ${e.text}`).join('\n');
  return `PERSON A\n${list(a)}\n\nPERSON B\n${list(b)}\n\nQUESTIONS\n${questions.map((q, i) => `${i}: ${q}`).join('\n')}`;
}

export const PAIR_SYSTEM = `A reflection product could ask this person one of two questions. You have everything the person has written.
Pick the one more likely to show them something true about their own life that they have not already said. Prefer the one that connects things they have not connected. A question that only hands back what they said, or that would fit most people, is worth little. Ignore length and style. If neither does this, answer "tie".
Reply with JSON only: {"pick":"A"|"B"|"tie"}`;

export const pairPrompt = (entries: PackEntry[], a: string, b: string): string =>
  `WHAT THEY WROTE\n${entries.map((e) => `${e.at.slice(0, 10)}: ${e.text}`).join('\n')}\n\nQUESTION A: ${a}\nQUESTION B: ${b}`;

/** The control: the same entries and the same length cap, with no lenses and no checks. Is the machinery earning anything? */
export const PLAIN_SYSTEM = `You read one person's journal entries. Write up to 3 questions, each under 28 words, that would help them see something about themselves.
Reply with JSON only: {"questions":["...?"]}`;
