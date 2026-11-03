/**
 * Verdict words: a closed list. A line of the read that carries one is dropped, never shown.
 * Copied from contract 04 section 0.3 (no verdict words); the door filters again with its own copy
 * (no drift test between the two, by design: the door re-filters anyway).
 */
export const VERDICT_WORDS = ['on track', 'behind', 'failing', 'failed', 'great job', 'well done', 'keep it up', 'streak'] as const;
export const VERDICT_SYMBOLS = ['%'] as const;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORDS = new RegExp(`(?<![\\p{L}\\p{N}])(?:${VERDICT_WORDS.map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'iu');

export const hasVerdictWord = (text: string): boolean => WORDS.test(text) || VERDICT_SYMBOLS.some((s) => text.includes(s));
