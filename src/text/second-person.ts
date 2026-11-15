/**
 * What the brain knows about a person is written TO them: "You work as a
 * product designer", never "They work as..." (change 20, F99).
 *
 * The answer writers were told to write in the third person and call the
 * person "they", and the page that shows those answers is titled "What I know
 * about you". The prompts now ask for "you"; this module is the part held in
 * code: it detects a line that talks about the person from the outside, and
 * rewrites the they-forms. "They" takes the same verbs as "you" ("they work",
 * "you work"), so the rewrite needs no grammar; "he", "she" and "the user" do
 * not, so those are detected and left as written.
 *
 * Pure. Judged by tests/fixtures/gates/w-you-voice.json.
 */

const SECOND_PERSON = /\b(you|your|yours|yourself)\b/i;
const THEY_FORMS = /\b(they|them|their|theirs|themselves|themself)\b/gi;
const OTHER_PRONOUNS = /\b(he|she|him|his|her|hers|himself|herself)\b/i;
const FROM_OUTSIDE = /\b(the user|the listener|the writer|the individual|this person)\b|(^|[.!?]\s+)the person\b/i;

const YOU_FORM: Record<string, string> = { they: 'you', them: 'you', their: 'your', theirs: 'yours', themselves: 'yourself', themself: 'yourself' };

/**
 * Why a line reads as being about the person rather than to them, or null.
 * A line that says "you" may use "they", "he" or "she" for other people.
 */
export function thirdPersonIssue(text: string): string | null {
  if (FROM_OUTSIDE.test(text)) return 'names the person from the outside ("the user", "this person")';
  if (SECOND_PERSON.test(text)) return null;
  THEY_FORMS.lastIndex = 0;
  if (THEY_FORMS.test(text)) return 'calls the person "they"';
  if (OTHER_PRONOUNS.test(text)) return 'calls the person "he" or "she"';
  return null;
}

function likeCase(word: string, to: string): string {
  if (word.length > 1 && word === word.toUpperCase()) return to.toUpperCase();
  return word[0] === word[0]!.toUpperCase() ? to[0]!.toUpperCase() + to.slice(1) : to;
}

/**
 * The same line, said to the person. Only when nothing in it says "you"
 * already: there, "they" means other people and is left alone.
 */
export function toSecondPerson(text: string): string {
  if (SECOND_PERSON.test(text)) return text;
  return text.replace(THEY_FORMS, (w) => likeCase(w, YOU_FORM[w.toLowerCase()]!));
}
