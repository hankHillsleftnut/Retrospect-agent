/**
 * What may be said out loud (change 14; F78, F115).
 *
 * Two things went wrong in spoken scripts: the host read out the brain's own
 * bookkeeping ("I'm 45% sure of that, from 2 independent sources"), and a
 * script sometimes stopped in the middle of a sentence ("so call it a").
 *
 * The cause is fixed where the writer is briefed: `surenessWords` turns a
 * counted confidence and a source count into plain words from one fixed
 * ladder, so the writer never holds a number it could read out. The checks
 * below are the backstop, in code, run on every sentence and again on the
 * finished script before any voice is paid for. Pure, no model.
 *
 * F261 (W.no-record) adds the same pair for how Retro speaks: the writer is
 * handed lived framing (`patternLines`, `livedPattern`) instead of "a recurring
 * pattern: scheduled — finish (3 times recorded)", a pattern seen too few
 * times is never handed over as a pattern, and `databaseSpeakIssue` is the
 * backstop for "in the record", "has been recorded" and a source speaking.
 *
 * Judged by tests/fixtures/gates/w-script-words.json and w-no-record.json.
 */

// ── How sure, in words ───────────────────────────────────────────────────────

export interface Sureness {
  /** "a guess", "fairly sure", ... or "confirmed" when the person said so themselves. */
  sure: string;
  /** "once", "a few times", ... or null when nothing has been counted. */
  seen: string | null;
  /** One line for the writer's facts; never holds a digit. */
  line: string;
}

/**
 * One ladder, used everywhere a writer is told how sure the brain is. A fixed
 * vocabulary so the same number always gives the same words (listeners read
 * loose probability words very differently from one another; a small fixed
 * set is what keeps them meaning something).
 */
export function surenessWords(confidence: number | string | null | undefined, sources: number | string | null | undefined, confirmed = false): Sureness {
  if (confirmed) return { sure: 'confirmed', seen: null, line: 'They confirmed this themselves, so it can be said plainly.' };
  const c = Number(confidence ?? 0);
  const n = Math.max(0, Math.floor(Number(sources ?? 0)) || 0);
  const sure = !(c >= 0.4) ? 'a loose guess' : c < 0.6 ? 'a guess' : c < 0.8 ? 'a fair read, not certain' : 'fairly sure';
  const seen = n === 0 ? null : n === 1 ? 'once' : n === 2 ? 'a couple of times' : n <= 5 ? 'a few times' : 'many times';
  const how = sure === 'fairly sure' ? 'You can sound fairly sure of this' : `Treat this as ${sure}`;
  // Often seen yet still a guess means the signs don't agree: say both, so the line doesn't read as a slip.
  const join = sure !== 'fairly sure' && n >= 3 ? ', even though it has come up' : '; it has come up';
  const line = `${how}${seen ? `${join} ${seen} in what they have written and done` : ''}. Say how sure you are only in plain words like these.`;
  return { sure, seen, line };
}

// ── Their life, not our records (F261) ───────────────────────────────────────

/**
 * Below this many times, a pattern is not spoken as a pattern. The promoter's
 * bar is 3 (2 for something severe): enough to keep watching, not enough to
 * tell someone "this keeps happening" (F261: "BS patterns number-wise"). At 4
 * or more it is spoken as something that keeps happening; below, only as the
 * moments themselves, if at all, and no "why" is asked about it.
 */
export const SPOKEN_PATTERN_MIN = 4;

/**
 * Record detectors (brain/record-patterns.ts) are stored under the promoter's
 * boring label, "<predicate> — <anchor token>", e.g. "scheduled — finish".
 * A writer handed that says "your calendar keeps showing up in the record"
 * (F261). These are the same behaviours as a person would say them.
 */
const LIVED_RECORD: Record<string, string> = {
  'scheduled — heavy': 'days packed with meetings',
  'scheduled — meeting': 'days packed with meetings',
  'scheduled — finish': 'days that ran late into the evening',
  'scheduled — late': 'days that ran late into the evening',
  'health metric — short': 'short nights of sleep',
  'health metric — sleep': 'short nights of sleep',
  'health metric — sedentary': 'days when they barely moved',
  'health metric — active': 'days on their feet, walking a lot',
  'health metric — exercised': 'days they got a proper workout in',
};

/** The promoter's predicates and families, as a behaviour a person would name. */
const LIVED_FAMILY: Record<string, (thing: string) => string> = {
  avoidance: (t) => `skipping or putting off ${t}`,
  'skipped or avoided': (t) => `skipping or putting off ${t}`,
  'quit or stopped': (t) => `stopping ${t}`,
  participation: (t) => `going to ${t}`,
  attended: (t) => `going to ${t}`,
  social: (t) => `time with ${t}`,
  'communicated with': (t) => `being in touch with ${t}`,
  'mentioned person': (t) => `talking about ${t}`,
  // No form for 'self talk' / 'said about self' (F347): the anchor is one bare token, and "how they
  // talk about themselves around channel" was read out in the founder's first episode. Not spoken.
  affect: (t) => `feeling ${t}`,
  felt: (t) => `feeling ${t}`,
};

/** The promoter's own label shape: "<predicate> — <anchor token>". */
const MACHINE_LABEL = /^([a-z ]+) — (.+)$/;
const labelKey = (label: string) => String(label ?? '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/_/g, ' ').replace(/\s+[—–]\s+|\s+--?\s+/, ' — ');

/**
 * A pattern's label as a person would say it, or null when there is no such
 * way (F347). The founder's first episode said "something that keeps showing
 * up in your life: building channel": the promoter's label "building —
 * channel" had no lived form, so the predicate and the token were simply
 * joined. A machine label is now spoken only through LIVED_RECORD or
 * LIVED_FAMILY; anything else is null and is never handed to a writer. A
 * label that is already plain words ("skips the gym") is kept as it is. Pure.
 */
export function speakablePattern(label: string): string | null {
  const raw = String(label ?? '').trim().replace(/\s+/g, ' ');
  if (!raw) return null;
  const key = labelKey(raw);
  if (LIVED_RECORD[key]) return LIVED_RECORD[key]!;
  const m = MACHINE_LABEL.exec(key);
  if (!m) return /[—–]|--|_/.test(raw) ? null : raw;
  const family = LIVED_FAMILY[m[1]!.trim()];
  return family ? family(m[2]!.trim()) : null;
}

/**
 * A pattern's label as part of someone's life: never the promoter's
 * "<predicate> — <token>", never a data source as the subject, and never the
 * two halves of a machine label joined ("building channel", F347): a label
 * with no lived form comes back as the neutral "something they keep coming
 * back to", so no caller can read the raw words out. Callers that can leave a
 * pattern out altogether should ask speakablePattern first. Pure.
 */
export function livedPattern(label: string): string {
  return speakablePattern(label) ?? 'something they keep coming back to';
}

/** Words only, the same for a sentence and for a label, so punctuation on either side cannot hide a match. */
const plainWords = (text: string) => String(text ?? '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The raw words of a machine label, in the forms they have leaked in: its two
 * halves joined ("building channel"), as plain words. Anchors with punctuation
 * ("acme.com", "side-project", "r&d") are compared as their words, the same
 * way the sentence is (PR #173 review, finding 4). Empty for a label that is
 * plain words or has a lived form. Pure.
 */
export function rawLabelForms(label: string): string[] {
  const key = labelKey(label);
  const m = MACHINE_LABEL.exec(key);
  if (!m || LIVED_RECORD[key]) return [];
  const verb = plainWords(m[1]!), thing = plainWords(m[2]!);
  if (!verb || !thing) return [];
  // A known family is spoken through its lived form, which may hold the same words ("feeling tired").
  return LIVED_FAMILY[m[1]!.trim()] ? [] : [`${verb} ${thing}`];
}

/** Why a line reads out a pattern's machine label, or null (F347). `labels` are the plan's pattern labels. */
export function rawLabelIssue(text: string, labels: string[]): string | null {
  // The label written out with its dash ("building — channel") is machine text whatever the family.
  const lowered = ` ${String(text ?? '').toLowerCase().replace(/\s+/g, ' ')} `;
  const t = ` ${plainWords(text)} `;
  for (const label of labels) {
    const key = labelKey(label);
    if (MACHINE_LABEL.test(key) && lowered.includes(key)) return 'reads out a pattern\'s machine label, which is ours, not theirs (F347)';
    for (const form of rawLabelForms(label)) {
      if (t.includes(` ${form} `)) return 'reads out a pattern\'s machine label, which is ours, not theirs (F347)';
    }
  }
  return null;
}

/** How often, in the ladder's words ("once", "a few times"...). Never a digit. */
export function timesWords(n: number | string | null | undefined): string {
  return surenessWords(0, n).seen ?? 'not yet';
}

/**
 * What the writer is told about one pattern (F261): lived framing, no counts,
 * no "recorded". A pattern seen fewer than SPOKEN_PATTERN_MIN times is handed
 * over as moments, with an instruction not to call it a habit; its trajectory
 * is left out, since that few times can't show a change anyway. Pure.
 */
export function patternLines(f: { label: string; instances: number | string; trajectory?: string | null; counts?: { prior: number; recent: number } | null }): { lines: string[]; spokenAsPattern: boolean } {
  const lived = livedPattern(f.label);
  const n = Math.max(0, Math.floor(Number(f.instances ?? 0)) || 0);
  if (n < SPOKEN_PATTERN_MIN) {
    return { spokenAsPattern: false, lines: [
      `Something that has happened ${timesWords(n)} lately: ${lived}.`,
      'That is too few times to call it a habit: if you mention it, say what happened, never that it keeps happening or that they always do it.',
    ] };
  }
  // No "it has come up many times" (F347): a writer handed a count line padded it into "Not once, not
  // twice, but over and over." That it keeps happening is the fact; how often stays ours.
  const lines = [`Something that keeps happening in their life: ${lived}.`];
  if (f.counts && f.trajectory === 'strengthening') lines.push('It has been happening more often lately than in the month before.');
  else if (f.counts && f.trajectory === 'weakening') lines.push('It has been happening less often lately than in the month before.');
  return { spokenAsPattern: true, lines };
}

/**
 * Talk that sounds like a database reading its own logs (F261: "Your calendar
 * keeps showing up in the record. Pattern has been recorded."). Retro speaks
 * about what happened in someone's life, never about what was stored.
 */
const DATABASE_SPEAK: Array<[RegExp, string]> = [
  [/\b(in|into|from|on|off) (the|your|our|my) (records?|logs?|data(base)?|system)\b/i, '"in the record"'],
  [/\b(my|our) (records?|logs?|data(base)?)\b/i, '"our records"'],
  [/\b(has|have|had|is|are|was|were|been|being|gets?|got)\s+(been\s+)?(recorded|logged|tracked|captured|registered|detected|flagged|stored)\b/i, '"has been recorded"'],
  [/\b(times?|nights?|entries|events?) (recorded|logged|tracked|detected)\b/i, '"times recorded"'],
  // Only in a database context (#170): "you kept showing up at the gym" is their life, not our records.
  [/\b(keeps?|kept|keeping) (showing|popping|turning|cropping) up (in|on|across) (the|your|our|my) (data(base)?|records?|logs?|system|entries|history)\b/i, '"keeps showing up"'],
  [/\b(shows?|showed|showing|pops?|popped|turns?|turned) up in (the|your|our|my) (data|records?|logs?|calendar|inbox|e-?mails?|mail|messages|health|history)\b/i, '"showing up in your data"'],
  [/\bpatterns?\s+((has|have|had)\s+)?((been|was|were|is|are)\s+)?(recorded|detected|found|identified|logged|flagged|registered|noted|confirmed|emerged|emerging|formed|forming)\b/i, '"pattern has been recorded"'],
  [/\b(recorded|detected|identified|logged|flagged|registered|found|confirmed)\s+(a|the|this|that|one|another)?\s*(new\s+|recurring\s+|clear\s+)?pattern\b/i, '"detected a pattern"'],
  [/\b(recurring|behaviou?ral) pattern\b/i, '"a recurring pattern"'],
  [/\bdata ?points?\b|\binstances\b|\b(an|one|another) instance of\b/i, '"data points"'],
  [/\b(the )?data (shows?|showed|says?|said|suggests?|tells?|told|points?|indicates?|reveals?)\b/i, '"the data shows"'],
];

/**
 * A data source used as the speaker ("your calendar keeps", "your inbox
 * shows"). People do things; their calendar doesn't. The source may still be
 * where something happened ("dinner with friends on your calendar", "nothing
 * on your calendar this week") or be described ("your calendar was packed"):
 * only a source that tells, shows, knows or keeps doing something is blocked.
 */
const SOURCE = String.raw`(?:your|the|my|our)\s+(?:google\s+|apple\s+|work\s+)?(?:calendar|inbox|e-?mails?|mail|health(?:\s+(?:app|data))?|watch|steps?\s+data|sleep\s+data|screen\s+time|journal|notes|messages|texts|data|history|activity\s+data|feed|youtube(?:\s+history)?)`;
const SOURCE_VERB = String.raw`(?:says?|said|saying|shows?|showed|showing|shown|keeps?|kept|keeping|tells?|told|telling|suggests?|suggested|reveals?|revealed|notes?|noted|noticed|knows?|knew|thinks?|reports?|reported|indicates?|indicated|confirms?|confirmed|points?\s+to|remembers?|mentions?|mentioned|claims?|agrees?|is\s+(?:telling|showing|saying)|has\s+been\s+(?:telling|showing|saying))`;
const SOURCE_SPEAKS = new RegExp(String.raw`\b${SOURCE}\s+(?:(?:also|still|really|clearly|just|again|now)\s+)?${SOURCE_VERB}\b|\baccording\s+to\s+${SOURCE}\b`, 'i');

/** Why a line sounds like a database instead of a person, or null (F261). */
export function databaseSpeakIssue(text: string): string | null {
  for (const [re, what] of DATABASE_SPEAK) if (re.test(text)) return `sounds like a database (${what}); say what happened in their life (F261)`;
  if (SOURCE_SPEAKS.test(text)) return 'makes a data source the speaker ("your calendar says"); say what they did (F261)';
  return null;
}

// ── Counting out loud, and announcing the outline (F347) ─────────────────────

/**
 * Lines the founder heard in his first episode and asked "what does that even
 * mean?": counting filler ("It has come up many times. Not once, not twice,
 * but over and over."), the outline read aloud ("Here's a second thing that
 * keeps happening.", "Now, a quieter one"), and the pattern frame itself
 * ("something that keeps showing up in your life"). True of anyone, so they
 * say nothing about this person.
 */
const TEMPLATED: Array<[RegExp, string]> = [
  [/\bnot once,?\s+(and\s+)?not twice\b/i, '"not once, not twice"'],
  [/\b(but|just|again)\s+over and over\b|\bover and over( again)?[.!]?$/i, '"over and over"'],
  [/\b(has|have|had|'s|keeps?|kept)\s+(come|coming|shown|showing|turned|popped|cropped)\s+up\s+(so\s+)?(many|several|a few|a couple of|a number of|countless)\s+times\b/i, '"it has come up many times"'],
  [/\b(here'?s|here is|there'?s|there is|and|now for)\s+(a|the|one)\s+(second|third|fourth|next|another|last|final)\s+(thing|one|pattern)\b(\s+that\s+keeps)?/i, '"here\'s a second thing"'],
  [/^(and\s+)?now,?\s+(a|the|one)\s+(quieter|smaller|bigger|louder|softer|harder|lighter|heavier|different|last|final)\s+one\b/i, '"now, a quieter one"'],
  [/\b(something|a thing|one thing|things?)\s+that\s+(keeps?|kept)\s+(showing|coming|turning|popping|cropping)\s+up\s+in\s+your\s+life\b/i, '"something that keeps showing up in your life"'],
  [/\blet'?s\s+(start|begin)\s+with\s+(something|a thing|the thing|one thing)\s+that\s+keeps\b/i, '"let\'s start with something that keeps..."'],
];

/** Why a line is canned filler instead of something about this person, or null (F347). */
export function templatedIssue(text: string): string | null {
  const t = text.trim();
  for (const [re, what] of TEMPLATED) if (re.test(t)) return `canned filler (${what}); say the thing itself (F347)`;
  return null;
}

// ── Internals that must never be spoken ──────────────────────────────────────

const INTERNALS: Array<[RegExp, string]> = [
  [/\d\s*(%|percent|per cent)\s*(sure|certain|confident|confidence|likely|chance|probab)/i, 'a percentage of sureness'],
  // A number given as the confidence (#170), not a confident person who did something 3 times.
  [/\bconfidence\b(?:\s+(?:score|level|rating|here|now|is|was|of|at|sits|stands|about|around|roughly|just|only|over|under))*\s*[:=]?\s*\d/i, 'a confidence number'],
  [/\bconfident\b\s*(?:[:=]\s*|(?:at|of)\s+(?:about\s+|around\s+)?)\d/i, 'a confidence number'],
  [/\d*\.\d+\s+confiden(ce|t)\b/i, 'a confidence number'],
  [/\bindependent\s+sources?\b/i, '"independent sources"'],
  [/\b\d+\s+sources?\b(?!\s+of\b)/i, 'a count of sources'],
  [/\b\d+\s+before,\s*\d+\s+recent/i, 'raw counts'],
  [/\b(asked|stated)\s+register\b/i, 'a register name'],
  [/\b(trust class|evidence (weight|kind)|claim guard|outline section)\b/i, 'the brain\'s own vocabulary'],
  [/\b[a-z]{2,}(_[a-z]{2,})+\b/, 'a code name'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, 'an id'],
  [/\b(pattern|answer|shift|why|hypothesis|inbox|saved|question):[\w-]{2,}/i, 'a section id'],
];

/** Why a line can't be spoken as written, or null. */
export function internalsIssue(text: string): string | null {
  for (const [re, what] of INTERNALS) if (re.test(text)) return `reads out ${what}, which is ours, not theirs (change 14)`;
  // F261: database-speak is internals too, so every path that drops or refuses
  // internals (writer, brief, older episode, brief audio) drops it the same way.
  return databaseSpeakIssue(text);
}

// ── Stopping mid-sentence ────────────────────────────────────────────────────

/** Ends on . ! ? or an ellipsis, with any closing quote or bracket after it. */
const ENDS_WHOLE = /[.!?…]["'”’)\]]*$/;

/** True when the text stops before its sentence does. An empty text has no sentence to break. */
export function endsMidSentence(text: string): boolean {
  // A closing delivery tag ("[pause]") is a direction to the voice, not a word.
  const t = text.trim().replace(/(\s*\[[^\]\n]{1,40}\])+$/, '').trim();
  return t.length > 0 && !ENDS_WHOLE.test(t);
}

/** Why one written sentence is cut before it reaches the script, or null. */
export function spokenIssue(sentence: string): string | null {
  return internalsIssue(sentence) ?? templatedIssue(sentence) ?? (endsMidSentence(sentence) ? 'stops mid-sentence (change 14)' : null);
}

// ── The finished script ──────────────────────────────────────────────────────

export interface ScriptIssue { kind: 'internals' | 'mid_sentence'; detail: string }

/** Sentences as spoken: split after . ! ? … when a space follows (so 10:30 and 6.1 stay whole). */
export function sentencesOf(script: string): string[] {
  return script.split(/(?<=[.!?…]["'”’)\]]*)\s+/).map((s) => s.trim()).filter(Boolean);
}

/** Everything that makes a script unfit to speak. Empty means it may go to the voice. */
export function scriptIssues(script: string): ScriptIssue[] {
  const issues: ScriptIssue[] = [];
  for (const s of sentencesOf(script)) {
    const why = internalsIssue(s);
    if (why) issues.push({ kind: 'internals', detail: why });
  }
  if (endsMidSentence(script)) issues.push({ kind: 'mid_sentence', detail: 'the script stops mid-sentence' });
  return issues;
}

/**
 * A script from a writer that isn't checked line by line (the older episode
 * path): sentences that read out internals are dropped, and so is a last
 * sentence that never finishes. Paragraph breaks are kept. What was removed is
 * returned so the caller can count it.
 */
export function fitToSpeak(script: string): { script: string; removed: string[] } {
  const removed: string[] = [];
  const paragraphs = script.split(/\n\s*\n/).map((p) => sentencesOf(p).filter((s) => {
    if (!internalsIssue(s)) return true;
    removed.push(s);
    return false;
  }));
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const p = paragraphs[i]!;
    if (!p.length) continue;
    if (endsMidSentence(p[p.length - 1]!)) removed.push(p.pop()!);
    break;
  }
  return { script: paragraphs.map((p) => p.join(' ')).filter(Boolean).join('\n\n'), removed };
}

/** Thrown before any voice call; the message never carries the script's words. */
export class ScriptNotFitToSpeak extends Error {
  constructor(readonly issues: ScriptIssue[]) {
    super(`script not fit to speak: ${[...new Set(issues.map((i) => i.kind))].join(', ')} (${issues.length})`);
    this.name = 'ScriptNotFitToSpeak';
  }
}

/** The gate in front of the voice: throws unless the script is clean. */
export function assertFitToSpeak(script: string): void {
  const issues = scriptIssues(script);
  if (issues.length) throw new ScriptNotFitToSpeak(issues);
}
