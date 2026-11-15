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
 * "They" can also mean other people ("Their parents live nearby. They are
 * both retired."). Only a they-form that can mean nobody but the person is
 * rewritten: once the line has named other people, every they-form after
 * that is left as written, and so is one that is plainly a group ("they are
 * both", "both of them"). Wrongly left third person is a voice slip; wrongly
 * turned into "you" changes a fact (#170).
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
/**
 * Other people a later "they" could point back to: people by role or relation, groups, organisations.
 * Matched in the text before a they-form, singular or plural ("their manager left; they were not replaced").
 */
const OTHER_PEOPLE = new RegExp(`\\b(${[
  'parents?', 'mom', 'moms', 'mum', 'mums', 'dad', 'dads', 'mother', 'mothers', 'father', 'fathers', 'sisters?', 'brothers?', 'siblings?',
  'sons?', 'daughters?', 'kids?', 'child', 'children', 'family', 'families', 'grand(parent|mother|father|ma|pa)s?', 'aunts?', 'uncles?',
  'cousins?', 'nieces?', 'nephews?', 'in-laws', 'wife', 'wives', 'husbands?', 'spouses?', 'partners?', 'boyfriends?', 'girlfriends?',
  'fianc[eé]e?s?', 'friends?', '(room|flat|house|team|class|band)mates?', 'neighbou?rs?', 'colleagues?', 'co-?workers?', 'co-?founders?',
  'founders?', 'team', 'teams', 'boss', 'bosses', 'managers?', 'clients?', 'customers?', 'users', 'investors?', 'employees?', 'staff',
  'people', 'folks', 'others', 'everyone', 'everybody', 'someone', 'somebody', 'anyone', 'doctors?', 'therapists?', 'coach', 'coaches',
  'teachers?', 'mentors?', 'landlords?', 'guests?', 'students?', 'readers?', 'audiences?', 'company', 'companies', 'firms?', 'employers?',
  'startups?', 'studios', 'schools', 'bands', 'clubs', 'groups',
].join('|')})\\b`, 'i');
/** Two names joined: "Sam and Priya visit on Sundays; they bring lunch." */
const NAMED_PAIR = /\b[A-Z][a-z]+ (and|&) [A-Z][a-z]+\b/;
/** A they-form that is plainly more than one person: "they are both", "them all", "both of them". */
const GROUP_AFTER = /^\s+((are|were|have|had|will)\s+)?(both|each|all)\b|^'(re|ve|ll)\s+(both|each|all)\b/i;
const GROUP_BEFORE = /\b(both|each|all|either|neither|none|two|three|four) of\s+$/i;

/**
 * The same line, said to the person. Only when nothing in it says "you"
 * already: there, "they" means other people and is left alone. Where the
 * line names other people, a they-form after them may be theirs, so it stays.
 */
export function toSecondPerson(text: string): string {
  if (SECOND_PERSON.test(text)) return text;
  return text.replace(THEY_FORMS, (w: string, _form: string, at: number) => {
    const before = text.slice(0, at), after = text.slice(at + w.length);
    if (OTHER_PEOPLE.test(before) || NAMED_PAIR.test(before)) return w;
    if (GROUP_AFTER.test(after) || GROUP_BEFORE.test(before)) return w;
    return likeCase(w, YOU_FORM[w.toLowerCase()]!);
  });
}
