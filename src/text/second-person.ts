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
 * both retired."). A line is rewritten only when every they-form in it can
 * mean nobody but the person; any other line is left exactly as written.
 * Wrongly left third person is a voice slip; wrongly turned into "you"
 * changes a fact (#170).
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
/*
 * Fail safe (#170, second round). A they-form is only turned into "you" when the
 * line has room for no one else: nothing before it could be the person or thing
 * it points to. This is an allow-shape, not a list of other-people words, because
 * a list never knows every recruiter, designer or Sam. Anything outside the shape
 * leaves the WHOLE line exactly as written, so it still reads as third person and
 * `thirdPersonIssue` still flags it for the writer to say in the second person.
 *
 * The scan, word by word, left to right:
 * - closed words (auxiliaries, adverbs, determiners, prepositions, conjunctions,
 *   "it") never name anyone;
 * - the one verb slot after a they-subject (or "it") is a verb, not a noun;
 * - after "they are" / "they're" / "they work as", the words up to the next
 *   preposition or punctuation describe the person ("a product designer");
 * - any other word (a noun, a name, any capitalised word, "he", "she", the word
 *   after "their") could be someone, and every they-form after it is unsafe.
 * Two more shapes are never the reader: a plain group ("they are both", "both of
 * them"), and a "them" in the same clause as a they-subject ("they report to them";
 * the reader would be "themselves").
 */
const THEY_WORD = /^(they|them|their|theirs|themselves|themself)$/;
const MODALS = new Set(['will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must', "'ll", "'d", 'not', "n't"]);
const HAVE = new Set(['have', 'has', 'had', "'ve"]);
const COPULA = new Set(['am', 'is', 'are', 'was', 'were', 'be', 'been', 'being', "'re", 'become', 'becomes', 'became']);
const ADVERBS = new Set(['never', 'always', 'often', 'usually', 'sometimes', 'rarely', 'still', 'also', 'just', 'only', 'really', 'now', 'then',
  'already', 'mostly', 'mainly', 'largely', 'more', 'most', 'less', 'very', 'quite', 'rather', 'even', 'ever', 'too', 'again', 'soon', 'later', 'once']);
const DETERMINERS = new Set(['a', 'an', 'the', 'this', 'that', 'these', 'those', 'some', 'any', 'each', 'every', 'no', 'all', 'both', 'many', 'few',
  'several', 'its', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'there']);
const JOINERS = new Set(['and', 'or', 'but', 'so', 'yet', 'nor', 'because', 'since', 'although', 'though', 'while', 'when', 'where', 'whether', 'if',
  'until', 'unless', 'after', 'before', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'off', 'on', 'onto', 'out', 'over', 'through', 'to', 'toward',
  'towards', 'under', 'up', 'upon', 'with', 'within', 'without', 'about', 'against', 'among', 'around', 'between', 'during', 'except', 'like', 'near',
  'per', 'than', 'via', 'which', 'who', 'whom', 'whose', 'what', 'why', 'how', 'do', 'does', 'did']);
const PARTICIPLE = /(ed|en)$|^(said|been|done|made|got|gone|told|known|kept|felt|left|built|spent|thought|found|had|run|come|become|begun|seen|taught|brought|bought|held|lost|met|paid|sent|set|put|read|won)$/;
const GROUP_AFTER = /^\s+((are|were|have|had|will)\s+)?(both|each|all)\b|^'(re|ve|ll)\s+(both|each|all)\b/i;
const GROUP_BEFORE = /\b(both|each|all|either|neither|none|two|three|four) of\s+$/i;

/** True when every they-form in the line can only mean the reader (see the scan above). */
export function onlyTheReader(text: string): boolean {
  const tokens = [...text.matchAll(/[A-Za-z]+(?:['’][A-Za-z]+)?|[.,;:!?()—–-]/g)];
  let someoneElse = false;
  let subject: 'they' | 'it' | null = null;
  let verbSlot = false, describing = false, afterHave = false, theyInClause = false;
  for (const m of tokens) {
    const raw = m[0], at = m.index!;
    if (/^[.,;:!?()—–-]$/.test(raw)) { verbSlot = describing = afterHave = false; subject = null; theyInClause = false; continue; }
    const [base, suffix] = raw.toLowerCase().replace('’', "'").split("'") as [string, string | undefined];
    const tail = suffix === undefined ? null : `'${suffix}`;
    if (THEY_WORD.test(base)) {
      if (someoneElse) return false;
      if (GROUP_AFTER.test(text.slice(at + base.length)) || GROUP_BEFORE.test(text.slice(0, at))) return false;
      if (base === 'them' && theyInClause) return false;
      afterHave = false; describing = false;
      if (base === 'they') {
        subject = 'they'; theyInClause = true;
        if (tail && COPULA.has(tail)) { verbSlot = false; describing = true; }
        else { verbSlot = true; afterHave = !!tail && HAVE.has(tail); }
      } else { verbSlot = false; subject = null; }
      continue;
    }
    const w = base;
    if (w === 'it') { subject = 'it'; verbSlot = true; describing = false; continue; }
    if (verbSlot && (MODALS.has(w) || ADVERBS.has(w) || tail === "n't")) continue;
    if (verbSlot && HAVE.has(w)) { afterHave = true; continue; }
    if (verbSlot && COPULA.has(w)) { verbSlot = false; describing = subject === 'they'; continue; }
    if (verbSlot && afterHave) {
      if (PARTICIPLE.test(w)) { if (w === 'been') { verbSlot = false; describing = subject === 'they'; } continue; }
      // "they have designers": "have" was the verb, and this is a noun.
      verbSlot = false; afterHave = false;
      if (!DETERMINERS.has(w) && !JOINERS.has(w) && !ADVERBS.has(w)) someoneElse = true;
      continue;
    }
    if (verbSlot && !DETERMINERS.has(w) && !JOINERS.has(w)) {
      // The verb itself. "As" after it ("they work as a designer") describes the person.
      verbSlot = false;
      continue;
    }
    if (w === 'as' && subject === 'they' && !verbSlot) { describing = true; continue; }
    if (JOINERS.has(w) || w === 'as') { verbSlot = false; describing = false; afterHave = false; continue; }
    if (MODALS.has(w) || ADVERBS.has(w) || HAVE.has(w) || COPULA.has(w) || DETERMINERS.has(w)) { verbSlot = false; continue; }
    if (describing) continue;
    someoneElse = true;
    verbSlot = false;
  }
  return true;
}

/**
 * The same line, said to the person. Only when nothing in it says "you"
 * already (there, "they" means other people), and only when every they-form
 * can mean nobody but the person. Otherwise the line is returned exactly as
 * written: a voice slip the check still flags, never a changed fact.
 */
export function toSecondPerson(text: string): string {
  if (SECOND_PERSON.test(text)) return text;
  if (!onlyTheReader(text)) return text;
  return text.replace(THEY_FORMS, (w) => likeCase(w, YOU_FORM[w.toLowerCase()]!));
}
