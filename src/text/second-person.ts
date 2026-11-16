/**
 * Answers are written TO the person, as "you" (change 20, F99).
 * The prompts request second person; this module detects third-person voice.
 * It never rewrites pronouns: even a simple "they" may mean someone else,
 * and turning it into "you" can change a cited fact about the reader (#170).
 *
 * Pure. Judged by tests/fixtures/gates/w-you-voice.json.
 */

const SECOND_PERSON = /\b(you|your|yours|yourself)\b/i;
const THEY_FORMS = /\b(they|them|their|theirs|themselves|themself)\b/i;
const OTHER_PRONOUNS = /\b(he|she|him|his|her|hers|himself|herself)\b/i;
const FROM_OUTSIDE = /\b(the user|the listener|the writer|the individual|this person)\b|(^|[.!?]\s+)the person\b/i;

/**
 * Why a line reads as being about the person rather than to them, or null.
 * A line that says "you" may use "they", "he" or "she" for other people.
 */
export function thirdPersonIssue(text: string): string | null {
  if (FROM_OUTSIDE.test(text)) return 'names the person from the outside ("the user", "this person")';
  if (SECOND_PERSON.test(text)) return null;
  if (THEY_FORMS.test(text)) return 'calls the person "they"';
  if (OTHER_PRONOUNS.test(text)) return 'calls the person "he" or "she"';
  return null;
}

/**
 * Compatibility entry point for answer writers and readers. Automatic
 * they-to-you conversion is disabled: leave the whole text as written so
 * thirdPersonIssue can flag it without guessing who a pronoun refers to.
 */
export function toSecondPerson(text: string): string {
  return text;
}
