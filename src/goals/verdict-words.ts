/**
 * Verdict words: a closed list. A line of the read that carries one is dropped, never shown.
 * Copied from contract 04 section 0.3 (no verdict words); the door filters again with its own copy
 * (no drift test between the two, by design: the door re-filters anyway).
 */
export const VERDICT_WORDS = ['on track', 'behind', 'failing', 'failed', 'great job', 'well done', 'keep it up', 'streak'] as const;
export const VERDICT_SYMBOLS = ['%'] as const;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Fold what a model varies without changing the word: width forms, any dash or hyphen, runs of whitespace, case. */
const fold = (t: string) => t.normalize('NFKC').toLowerCase().replace(/[\p{Pd}\u2010-\u2015\u2212_]+/gu, ' ').replace(/\s+/g, ' ');
// Each entry may take a plural "s" (streaks); the next char must not be a letter or digit.
const WORDS = new RegExp(`(?<![\\p{L}\\p{N}])(?:${VERDICT_WORDS.map(esc).join('|')})s?(?![\\p{L}\\p{N}])`, 'iu');

export const hasVerdictWord = (text: string): boolean => {
  const t = fold(text);
  return WORDS.test(t) || VERDICT_SYMBOLS.some((x) => t.includes(x));
};
