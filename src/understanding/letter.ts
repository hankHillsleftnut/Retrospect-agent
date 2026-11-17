/**
 * The welcome letter: two short paragraphs about who this person is, with
 * nothing said twice (F345, B54; 16 November 2026).
 *
 * The first home's "who you are" card printed every answer in the "who" area,
 * one paragraph each. The answers are written one question at a time from the
 * same few onboarding answers, so four paragraphs said the same two things
 * (building a product, deciding when to raise) in four wordings. The founder:
 * "it has duplicates ... too much text ... a little two paragraph, like a
 * little essay about what we learned about the person."
 *
 * This composes that letter from the answers the brain already holds. No model
 * call, no new claim: every sentence is one an answer already carries, kept
 * whole. A sentence is dropped when most of what it says has been said by the
 * sentences kept before it. Pure.
 */

import { sentencesOf } from '../writer/spoken-check';
import type { AnswerItem } from './read';

export interface WelcomeLetter {
  /** At most LETTER_PARAGRAPHS paragraphs; empty when nothing is known yet. */
  paragraphs: string[];
  /** The answers the kept sentences came from. */
  answerIds: string[];
}

export const LETTER_PARAGRAPHS = 2;
/** Sentences in the whole letter. */
export const LETTER_SENTENCES = 5;
/** Characters in the whole letter: a card to glance at, not a page. */
export const LETTER_CHARS = 560;
/** A sentence whose words are this much covered by what is already kept says nothing new. */
export const REPEAT_SHARE = 0.4;
/** The areas a letter about who someone is draws on, in order. */
export const LETTER_DOMAINS = ['who', 'do', 'want'];

const STOP = new Set(('a an and are as at be been but by for from had has have he her his i if in into is it its just me my of on or our out own ' +
  'right now she so still that the their them then there these they this those to too up us was we were what when where which while who will with would ' +
  'you your youre youve re ve s t one more most very really also about than over may might can could should').split(' '));

/** A crude stem, so "building"/"build" and "picturing"/"picture" count as one word. */
function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3).replace(/(.)\1$/, '$1').replace(/e$/, '');
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2).replace(/e$/, '');
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1).replace(/e$/, '');
  return w.replace(/e$/, '');
}

/** The words of a sentence that carry what it says. Pure. */
export function contentWords(sentence: string): Set<string> {
  return new Set(sentence.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !STOP.has(w)).map(stem));
}

/** How much of `words` is already in `said`: 0 to 1. */
function covered(words: Set<string>, said: Set<string>): number {
  if (words.size === 0) return 1;
  let n = 0;
  for (const w of words) if (said.has(w)) n += 1;
  return n / words.size;
}

/**
 * The sentences of `texts`, in order, without the ones that repeat what was
 * already said. Exported for the test; composeLetter is the door.
 */
export function withoutRepeats(texts: string[], limit = { sentences: LETTER_SENTENCES, chars: LETTER_CHARS }): Array<{ text: string; from: number }> {
  const kept: Array<{ text: string; from: number }> = [];
  const said = new Set<string>();
  let chars = 0;
  texts.forEach((text, from) => {
    for (const s of sentencesOf(text)) {
      const words = contentWords(s);
      // Fewer than three content words is a fragment, not something learned about a person.
      if (words.size < 3 || covered(words, said) >= REPEAT_SHARE) continue;
      if (kept.length >= limit.sentences || chars + s.length > limit.chars) continue;
      kept.push({ text: s, from });
      chars += s.length + 1;
      for (const w of words) said.add(w);
    }
  });
  return kept;
}

/**
 * The letter, from the standing answers. What the brain may state plainly (or
 * the person confirmed) comes first, the "who" area before the rest; a guess
 * is used only when nothing surer exists, so an empty-handed first day still
 * gets its letter. Split into two paragraphs where the source answer changes
 * nearest the middle.
 */
export function composeLetter(answers: AnswerItem[], silentDomains: string[] = []): WelcomeLetter {
  const silent = new Set(silentDomains);
  const rank = (a: AnswerItem) => {
    const d = LETTER_DOMAINS.indexOf(a.domainId);
    return (a.confirmed || a.register === 'stated' ? 0 : 10) + (d === -1 ? LETTER_DOMAINS.length : d);
  };
  const all = answers.filter((a) => !silent.has(a.domainId) && LETTER_DOMAINS.includes(a.domainId) && a.answer.trim())
    .sort((a, b) => rank(a) - rank(b) || b.confidence - a.confidence || a.questionId - b.questionId);
  // A guess is used only when nothing surer exists (PR #173 review, finding 5): a letter is plain
  // statements, so one "asked" answer among stated ones would read as fact.
  const sure = all.filter((a) => a.confirmed || a.register === 'stated');
  const pool = sure.length > 0 ? sure : all;
  const kept = withoutRepeats(pool.map((a) => a.answer.trim()));
  if (kept.length === 0) return { paragraphs: [], answerIds: [] };

  // Break where the source answer changes, as near the middle of the text as possible.
  const total = kept.reduce((n, k) => n + k.text.length, 0);
  let cut = -1, best = Infinity, run = 0;
  for (let i = 1; i < kept.length; i++) {
    run += kept[i - 1]!.text.length;
    const boundary = kept[i]!.from !== kept[i - 1]!.from ? 0 : total; // a break inside one answer only as a last resort
    const score = Math.abs(run - total / 2) + boundary;
    if (score < best) { best = score; cut = i; }
  }
  const paragraphs = (kept.length >= 3 && cut > 0 ? [kept.slice(0, cut), kept.slice(cut)] : [kept]).map((p) => p.map((k) => k.text).join(' '));
  return { paragraphs: paragraphs.slice(0, LETTER_PARAGRAPHS), answerIds: [...new Set(kept.map((k) => pool[k.from]!.id))] };
}
