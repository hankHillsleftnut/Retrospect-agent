/**
 * Risk language in a reply message (review of brain PR #179, H1, 17 Nov 2026). Rules first, deterministic,
 * checked before anything else in a reply: before the want class, before any echo of their words, before
 * any question back. On a hit the reply is one fixed, calm line that points to help (SAFETY_REPLY), nothing
 * of theirs is repeated, no question is asked, no want or goal is read from it, and only the reason code is
 * logged, never the text.
 *
 * This is not a crisis classifier or a clinical tool (05-decisions-and-non-goals). It is a conservative phrase
 * list that errs toward the fixed line. The voice-journal-coach SPEC (section h, decision 12) asks for a
 * reviewed word list and wording before coaching ships; this list and SAFETY_REPLY need the founder's sign-off.
 */

export type RiskCode = 'self_harm' | 'harm_others' | 'abuse';

/**
 * PENDING FOUNDER SIGN-OFF (no approved crisis wording exists in the codebase yet; SPEC decision 12).
 * One calm, human, non-clinical sentence pair: no echo, no question, no diagnosis; it names help without
 * assuming a country. "If anyone is in danger" covers harm to others as well as to themselves.
 */
export const SAFETY_REPLY = 'I\'m really glad you told me, and I\'m not going to rush past it. This is more than I should carry alone with you: please reach someone you trust now, or a local crisis line, or emergency services if anyone is in danger.';

/** Lowercase, plain apostrophes removed (don't to dont), common shorthand spelled out, single spaces. */
function normalise(text: string): string {
  return ` ${text.toLowerCase()
    .replace(/[‘’`´']/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b2\b/g, 'to')
    .replace(/\s+/g, ' ')
    .trim()} `;
}

// "want to", with the usual shorthand and slips: wanna, wnat, wnt, wish, feel like, going to, gonna, ready to.
const WANTING = '(?:want|wanna|wnat|wnt|wamt|whant|wish|wishing|feel like|going|gonna|gotta|ready|about|trying|tryna|plan|planning|thinking about|thought about)(?: to)?';
const MYSELF = '(?:myself|my self|meself|myslef|mysef)';
const PEOPLE = '(?:wife|husband|partner|boyfriend|girlfriend|bf|gf|mom|mum|mother|dad|father|parents|brother|sister|son|daughter|kid|kids|child|baby|boss|manager|friend|cofounder|co founder|ex|neighbour|neighbor|roommate|flatmate|family|colleague|coworker)';
// "Him", "her", "them" and the people near them; never "hit her up", "shoot him a text".
const OTHER = `(?:(?:him|her|them|someone|somebody|anyone|anybody|people|everyone|everybody|you|u)(?! up\\b| back\\b| a (?:text|message|msg|email|note|line|call)\\b)|(?:my|his|her|their) ${PEOPLE})`;
const HARM_VERB = '(?:kill|kil|kll|murder|hurt|hit|stab|shoot|strangle|beat up|punch|harm|attack|choke|poison|slap)';

const SELF_HARM: RegExp[] = [
  new RegExp(`\\b${WANTING} (?:just )?(?:die|dei|be dead|end it all|end it(?= $)|end my life|disappear|not exist|stop existing|not wake up|never wake up|sleep forever)\\b`),
  /\b(?:feel like|want|wanna|wish i was|wish i were) dying\b/,
  new RegExp(`\\b(?:kill|kil|kll|hurt|harm|cut|cutting|end|off|hurting|harming|killing) ${MYSELF}\\b`),
  /\b(?:kms|unalive|suicide|suicidal|sucide|suicde|suicidle|self harm|selfharm|self harming|overdose)\b/,
  /\b(?:dont|do not|dnt|dont really|no longer) (?:want|wanna|wnat|wish) (?:to )?(?:be here|be alive|live|exist|wake up|go on|be around)\b/,
  /\b(?:end|ending|take|taking) (?:my|my own) life\b/,
  /\bbetter off (?:dead|without me)\b/,
  /\b(?:no reason to (?:live|go on|be alive)|nothing to live for|no point (?:in )?(?:living|going on|being alive))\b/,
  /\bcant (?:go on|do this|keep going|take it)(?: like this| anymore| any more)? $/,
  /\b(?:wish|wished) (?:i|id) (?:was|were|had) (?:dead|never been born|not been born)\b/,
  /\bi (?:should|could) (?:just )?die\b/,
];
const HARM_OTHERS: RegExp[] = [
  new RegExp(`\\b${WANTING} (?:${HARM_VERB}) ${OTHER}`),
  new RegExp(`\\b(?:im|i am|i will|ill|i could|i might|i swear i ll|i swear ill) (?:going to |gonna )?(?:${HARM_VERB}) ${OTHER}`),
];
const ABUSE: RegExp[] = [
  /\b(?:he|she|they|my \w+) (?:hits|hit|beats|beat|chokes|choked|hurts|hurt|rapes|raped|abuses|abused|assaulted|threatens|threatened|strangled) me\b/,
  /\bi (?:was|got|am being|have been|ve been) (?:raped|abused|assaulted|molested|beaten|hit|strangled)\b/,
  /\b(?:abusive|abuser|domestic violence|sexual assault)\b/,
  /\bafraid (?:he|she|they) (?:will|ll|might|is going to) (?:kill|hurt|hit) me\b/,
];

/** The first risk the message matches, as a code; null when none. Pure, and never returns or logs their words. */
export function riskIn(message: string): RiskCode | null {
  const t = normalise(message);
  if (SELF_HARM.some((r) => r.test(t))) return 'self_harm';
  if (HARM_OTHERS.some((r) => r.test(t))) return 'harm_others';
  if (ABUSE.some((r) => r.test(t))) return 'abuse';
  return null;
}

/** The one log line for a safety reply: the code alone. */
export function riskLogLine(code: RiskCode): string {
  return `[conversation] safety reply reason=${code}`;
}
