/**
 * Dreaming (change 48, F243 E1, F260 "live from their sources"): while the
 * first episode is made, the getting-ready page shows Retro thinking aloud,
 * one short line at a time, and every line comes from the first real read of
 * the person's connected calendar and mail, as it happens. Nothing is made up:
 * when the read has nothing safe to say, the page gets no line.
 *
 * Where a line comes from:
 *   1. code reads the calendar and mail rows the read has stored so far
 *      (raw_content, content_type 'calendar' / 'gmail') and counts shapes:
 *      days, one-on-ones, mornings, repeats, a long stretch alone, mail that is
 *      automated, mail the person wrote. Each count becomes one candidate line
 *      plus the evidence sentence it rests on. No title, subject, name, address
 *      or snippet is ever put in a code line;
 *   2. (removed after review D1/D2, 15 Nov) there is no model-written line: event
 *      titles carry other people's names in forms no check can tell from a word
 *      (only in the title, nicknames, plurals, two letters, accents), so no title
 *      word ever reaches the screen and no writer model is called.
 * Every candidate passes the change 52 teaser checks
 * before it is shown (notifications/teaser.ts), stricter here:
 *   a. the teaser's code check (`teaserIssue`) with names NOT allowed (a no-op on
 *      the code lines' lowercase evidence, kept as a stop), plus this file's own
 *      private topics the teaser list misses (review D3): shape,
 *      lowercase, no hype, nothing internal, no contact detail, no private
 *      subject by word or phrase, every meaningful word and every number from
 *      the evidence; plus no word that is part of another person's name or
 *      address in the rows read (attendees, senders), even written lowercase;
 *   b. the teaser's privacy check by a model (PRIVACY_SYSTEM): anything but a
 *      clear "no" drops the line;
 *   c. the claim guard (writer/claim-guard.ts) against the line's evidence:
 *      only a "supported" line is shown.
 * Fail closed: a check that does not answer, the spend cap, or an error drops
 * the lines of that round. The page then shows what it already had.
 *
 * Logging: counts, dollars and reasons only; never a line, a title, a subject,
 * a name or an id of a row. The rows are read and dropped; what is kept in
 * memory is the shown lines and counts, for an hour at most.
 *
 * Caps (review M1): rounds are marked in the spend ledger (a $0 row, model
 * 'dreaming_round', no content), so 5 rounds and 2 lines a round (10 lines) hold
 * for a person across restarts and instances, not just one process's memory.
 * Rows from a source that is no longer connected are never read (review L3).
 *
 * Local-AI note: the counting is pure code and runs anywhere; the two model
 * checks are the teaser's small calls and can move to the phone with it.
 */

import { createHash } from 'node:crypto';
import { config } from '../config';
import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { usageLines } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { guardSentences, type GuardModel } from '../writer/claim-guard';
import {
  PRIVACY_SYSTEM, FENCE_NOTE, indexSource, teaserIssue, writerThinking, type PrivacyModel,
} from '../notifications/teaser';

export type DreamSource = 'calendar' | 'mail';

/** One stored row of the read, as this file needs it. */
export interface ReadRow {
  id: string;
  content_type: string;
  content: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  /** Calendar rows: the attendee count the connector stored (source_items.normalized_data.attendee_count), not counted from text. */
  attendees?: number | null;
}

/** A candidate line and the evidence it rests on (both lowercase). */
export interface Candidate {
  /** Stable per fact, so a later round never repeats it. */
  key: string;
  source: DreamSource;
  text: string;
  evidence: string;
}

/** A line the page may show. */
export interface DreamLine {
  id: string;
  text: string;
  source: DreamSource;
}

export const DREAM_LIMITS = {
  /** A hero line: two or three lines at the inviting title size. */
  chars: 72,
  /** Lines one person is ever shown. */
  lines: 10,
  /** Rounds of checks per person, ever (marked in the spend ledger); each is up to `perRound` privacy calls and one guard call. */
  rounds: 5,
  /** So `rounds` × `perRound` is the line cap, whatever memory holds. */
  perRound: 2,
  /** Rows read per round, newest first: enough to count a fortnight of calendar and a few hundred mails. */
  rows: 600,
} as const;

/** How long a person's state lives in memory after its last poll. */
export const DREAM_TTL_MS = 60 * 60 * 1000;
/** Between two rounds for one person: the page asks every 10 s, a round runs at most this often. */
export const ROUND_EVERY_MS = 20 * 1000;
/** A new round needs at least this many rows it has not counted yet (the first round needs only some). */
export const NEW_ROWS_FOR_ROUND = 10;

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
const HOUR_WORDS = ['midnight', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'noon'];

// MARK: - Reading the rows (pure)

/** One calendar event as the lines may use it: when, how long, how many others, whether it repeats. Never what, who or where. */
export interface ReadEvent {
  /** Local wall-clock date, YYYY-MM-DD, in the event's own offset. */
  day: string;
  weekday: (typeof DAYS)[number];
  /** The event's UTC offset in minutes (null for all-day): the person's own time zone, as their calendar writes it. */
  offset: number | null;
  /** Local start hour and minute; null for all-day events. */
  hour: number | null;
  minute: number | null;
  minutes: number | null;
  /** Other people at it, from the connector's count; -1 when unknown. */
  others: number;
  repeats: boolean;
}

/** One mail as the line writer may use it: labels and thread only. */
export interface ReadMail {
  thread: string | null;
  labels: string[];
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Pure: "When: 2026-11-17T09:00:00-08:00 to 2026-11-17T09:30:00-08:00" read in the event's own offset. */
export function parseWhen(line: string): { day: string; hour: number | null; minute: number | null; minutes: number | null; allDay: boolean; offset: number | null } | null {
  const m = /^When:\s*(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?(?:\s+to\s+(\S+))?(\s+\(all day\))?/u.exec(line.trim());
  if (!m) return null;
  const allDay = Boolean(m[6]);
  const start = Date.parse(`${m[1]}T${m[2]}:${m[3]}:00${m[4] ?? 'Z'}`);
  const end = m[5] ? Date.parse(m[5]) : NaN;
  const minutes = Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 60000) : null;
  let offset: number | null = null;
  if (!allDay && m[4]) {
    if (m[4] === 'Z') offset = 0;
    else {
      const o = /^([+-])(\d{2}):?(\d{2})$/.exec(m[4]);
      if (o) offset = (o[1] === '-' ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3]));
    }
  }
  return { day: m[1]!, hour: allDay ? null : Number(m[2]), minute: allDay ? null : Number(m[3]), minutes: allDay ? null : minutes, allDay, offset };
}

/** Pure: a weekday from a YYYY-MM-DD date. */
export function weekdayOf(day: string): (typeof DAYS)[number] {
  const [y, mo, d] = day.split('-').map(Number);
  return DAYS[new Date(Date.UTC(y!, mo! - 1, d!)).getUTCDay()]!;
}

/** Pure: a calendar row's event, from its stored text (google-calendar.ts writes it). Null when it can't be read. */
export function readEvent(row: ReadRow): ReadEvent | null {
  if (row.content_type !== 'calendar' || !row.content) return null;
  const lines = row.content.split('\n');
  const when = lines.map(parseWhen).find(Boolean);
  if (!when) return null;
  // The connector's own count (review L2): a display name like "Chen, Sarah" is one person, not two. A row without
  // it says nothing about who was there, so it never counts as a one-on-one.
  const others = typeof row.attendees === 'number' && Number.isFinite(row.attendees) ? row.attendees : -1;
  return {
    day: when.day,
    weekday: weekdayOf(when.day),
    offset: when.offset,
    hour: when.hour,
    minute: when.minute,
    minutes: when.minutes,
    others,
    repeats: lines.some((l) => l.trim() === 'Repeats'),
  };
}

/** Pure: a mail row's labels and thread. */
export function readMail(row: ReadRow): ReadMail | null {
  if (row.content_type !== 'gmail') return null;
  const md = row.metadata ?? {};
  const labels = Array.isArray(md.labels) ? md.labels.filter((l): l is string => typeof l === 'string') : [];
  return { thread: typeof md.thread_id === 'string' ? md.thread_id : null, labels };
}

/**
 * Pure: every word of other people's names and addresses in these rows (attendees from the event
 * text, senders and recipients from mail), lowercase, three letters or more. A line holding one is
 * refused even when the word is written lowercase ("sync w sarah").
 */
export function peopleWords(rows: ReadRow[]): Set<string> {
  const out = new Set<string>();
  const add = (s: string) => {
    for (const w of s.toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u)) if (w.length >= 3) out.add(w);
  };
  for (const row of rows) {
    const text = row.content ?? '';
    for (const line of text.split('\n')) {
      for (const prefix of ['With: ', 'From: ', 'To: ', 'Cc: ', 'Reply-To: ']) if (line.startsWith(prefix)) add(line.slice(prefix.length));
    }
    const from = row.metadata?.from;
    if (typeof from === 'string') add(from);
  }
  // Mail plumbing, not people: a sender's domain words would otherwise refuse ordinary words.
  for (const w of ['com', 'org', 'net', 'mail', 'gmail', 'googlemail', 'outlook', 'hotmail', 'icloud', 'noreply', 'reply', 'team', 'calendar', 'google', 'the', 'and', 'you', 'your', 'from']) out.delete(w);
  return out;
}

/**
 * Pure: the person's UTC offset in minutes, as their own calendar writes its timed events (the commonest offset;
 * no time zone is stored for them). 0 when there is no timed event (review L4).
 */
export function personOffset(events: ReadEvent[]): number {
  const tally = new Map<number, number>();
  for (const e of events) if (e.offset !== null) tally.set(e.offset, (tally.get(e.offset) ?? 0) + 1);
  let best = 0, most = 0;
  for (const [o, n] of tally) if (n > most) { best = o; most = n; }
  return best;
}

/** Pure: the person's local date, n days from now, YYYY-MM-DD. */
export function localDay(now: Date, offsetMinutes: number, n = 0): string {
  return new Date(now.getTime() + offsetMinutes * 60000 + n * 86400000).toISOString().slice(0, 10);
}

/** Pure: the window the calendar lines speak about: the next seven days when it holds three events, else the last seven. "Today" is the person's own. */
export function calendarWindow(events: ReadEvent[], now: Date): { events: ReadEvent[]; ahead: boolean } {
  const offset = personOffset(events);
  const today = localDay(now, offset);
  const plus = (n: number) => localDay(now, offset, n);
  const ahead = events.filter((e) => e.day >= today && e.day <= plus(6));
  if (ahead.length >= 3) return { events: ahead, ahead: true };
  return { events: events.filter((e) => e.day >= plus(-7) && e.day < today), ahead: false };
}

const count = <T>(xs: T[], f: (x: T) => boolean) => xs.reduce((n, x) => n + (f(x) ? 1 : 0), 0);

/** Pure: the calendar's candidate lines. Day names only; never a title, a person or a place. */
export function calendarCandidates(all: ReadEvent[], now: Date): Candidate[] {
  if (all.length === 0) return [];
  const out: Candidate[] = [];
  const { events, ahead } = calendarWindow(all, now);
  const when = (d: string) => (ahead ? d : `last ${d}`);
  out.push({
    key: 'cal.reading',
    source: 'calendar',
    text: 'reading your calendar…',
    evidence: `retro is reading your calendar right now. ${all.length} events read so far.`,
  });
  if (events.length < 3) return out;
  const byDay = new Map<string, ReadEvent[]>();
  for (const e of events) byDay.set(e.weekday, [...(byDay.get(e.weekday) ?? []), e]);
  const days = [...byDay.entries()].sort((a, b) => b[1].length - a[1].length);

  const oneOnOnes = days.map(([d, es]) => [d, count(es, (e) => e.others === 1)] as const).sort((a, b) => b[1] - a[1])[0];
  if (oneOnOnes && oneOnOnes[1] >= 3) {
    out.push({
      key: `cal.one-on-ones.${oneOnOnes[0]}`,
      source: 'calendar',
      text: `reading ${when(oneOnOnes[0])}'s calendar… a lot of one-on-ones.`,
      evidence: `on ${when(oneOnOnes[0])}'s calendar, ${oneOnOnes[1]} events are one-on-ones: you and exactly one other person. that is a lot of one-on-ones.`,
    });
  }
  const [top, second] = days;
  if (top && top[1].length >= 4 && (!second || top[1].length > second[1].length)) {
    out.push({
      key: `cal.fullest.${top[0]}`,
      source: 'calendar',
      text: `${when(top[0])} is the fullest day. ${top[1].length} things on it.`,
      evidence: `${when(top[0])} has ${top[1].length} things on the calendar, more than any other day: it is the fullest day.`,
    });
  }
  const timed = events.filter((e) => e.hour !== null);
  const mornings = count(timed, (e) => e.hour! < 12);
  if (timed.length >= 5 && mornings / timed.length >= 0.6) {
    out.push({
      key: 'cal.mornings',
      source: 'calendar',
      text: 'most of it happens before noon.',
      evidence: `${mornings} of the ${timed.length} timed events on the calendar start before noon: most of it happens before noon.`,
    });
  }
  const repeats = count(events, (e) => e.repeats);
  if (repeats >= 3 && repeats / events.length >= 0.4) {
    out.push({
      key: 'cal.repeats',
      source: 'calendar',
      text: 'a lot of your calendar repeats.',
      evidence: `${repeats} of the ${events.length} events on your calendar repeat: a lot of your calendar repeats.`,
    });
  }
  const alone = timed.filter((e) => e.others === 0 && (e.minutes ?? 0) >= 90 && (e.minutes ?? 0) <= 300).sort((a, b) => (b.minutes ?? 0) - (a.minutes ?? 0))[0];
  if (alone) {
    out.push({
      key: `cal.alone.${alone.weekday}`,
      source: 'calendar',
      text: `${when(alone.weekday)} has a long stretch with no one else in it.`,
      evidence: `${when(alone.weekday)} has a long stretch with no one else in it: one event of ${alone.minutes} minutes with no other people.`,
    });
  }
  const early = timed.filter((e) => e.hour! >= 5 && e.hour! < 8).sort((a, b) => a.hour! * 60 + a.minute! - (b.hour! * 60 + b.minute!))[0];
  if (early) {
    const at = HOUR_WORDS[early.hour! + 1]!;
    out.push({
      key: `cal.early.${early.weekday}`,
      source: 'calendar',
      text: `${when(early.weekday)} starts early, before ${at}.`,
      evidence: `on ${when(early.weekday)}, the first event starts at ${pad(early.hour!)}:${pad(early.minute!)}, before ${at}: ${when(early.weekday)} starts early.`,
    });
  }
  if (ahead && events.length >= 8) {
    const today = weekdayOf(localDay(now, personOffset(all)));
    const clear = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'].find((d) => d !== today && !byDay.has(d));
    if (clear) {
      out.push({
        key: `cal.clear.${clear}`,
        source: 'calendar',
        text: `${clear} is clear so far.`,
        evidence: `${clear} has no events on the calendar so far: ${clear} is clear so far.`,
      });
    }
  }
  return out;
}

const AUTOMATED = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS']);

/** Pure: the mail's candidate lines. Counts by label and thread only; never a subject, sender or snippet. */
export function mailCandidates(mails: ReadMail[]): Candidate[] {
  if (mails.length === 0) return [];
  const out: Candidate[] = [{
    key: 'mail.reading',
    source: 'mail',
    text: 'reading your mail…',
    evidence: `retro is reading your mail right now. ${mails.length} messages read so far.`,
  }];
  const automated = count(mails, (m) => m.labels.some((l) => AUTOMATED.has(l)));
  if (mails.length >= 10 && automated / mails.length >= 0.5) {
    out.push({
      key: 'mail.automated',
      source: 'mail',
      text: 'most of what lands in your inbox is automated.',
      evidence: `${automated} of the ${mails.length} messages that land in your inbox are automated (labelled promotions, updates, social or forums): most of it is automated.`,
    });
  }
  const sent = count(mails, (m) => m.labels.includes('SENT'));
  if (sent >= 3) {
    out.push({
      key: 'mail.sent',
      source: 'mail',
      text: `${sent} of these you wrote yourself.`,
      evidence: `of the messages read so far, ${sent} are ones you wrote yourself (sent by you).`,
    });
  }
  const threads = new Map<string, number>();
  for (const m of mails) if (m.thread) threads.set(m.thread, (threads.get(m.thread) ?? 0) + 1);
  const longest = Math.max(0, ...threads.values());
  if (longest >= 5) {
    out.push({
      key: 'mail.thread',
      source: 'mail',
      text: `one thread keeps going. ${longest} messages so far.`,
      evidence: `one thread has ${longest} messages so far, more than any other: it keeps going.`,
    });
  }
  return out;
}

// MARK: - The checks (pure part)

/**
 * Private topics the teaser's list misses in calendar words (review D3, 15 Nov): matched as whole words or phrases on
 * the line. The privacy model stays as the second stop behind this list.
 */
const DREAM_PRIVATE: Array<[string, RegExp]> = [
  ['health', /\b(?:physio\w*|mri|ct\s+scan|x[\s-]?ray|ob[\s/-]*gyn\w*|gyn\w*|obstetric\w*|ultrasound|bloods?\s+test|blood\s+work|smear|counsel+ing|optician|chiropract\w*|osteopath\w*|acupunctur\w*|appt|appointment|clinic\w*|check[\s-]?up)\b/u],
  ['alcohol and drugs', /\baa\b|\bna\s+meeting\b|\bal[\s-]?anon\b|\bsponsor\b|\brecovery\s+meeting\b/u],
  ['family and love', /\b(?:school\s+(?:run|pick[\s-]?ups?|drop[\s-]?offs?)|pick[\s-]?ups?|pick\s+\w+\s+up|drop[\s-]?offs?|nursery|daycare|day\s+care|kindergarten|nanny|babysit\w*|childcare|parents?\s+evening|pta|playdate|play\s+date)\b/u],
];

/** Pure: the private topic a line names in calendar words, or null. */
export function dreamPrivateTopic(text: string): string | null {
  const t = text.normalize('NFKC').toLowerCase();
  return DREAM_PRIVATE.find(([, r]) => r.test(t))?.[0] ?? null;
}

/** A fixed title for the teaser check: its words are added to the evidence, so it never refuses a line. */
const CHECK_TITLE = 'retro is reading';

/**
 * Pure: why this line can't be shown, or null. The teaser's code check with names not allowed, the
 * hero's length, and no word from another person's name or address in the rows read.
 */
export function dreamLineIssue(text: string, evidence: string, people: Set<string> = new Set()): string | null {
  if ([...text].length > DREAM_LIMITS.chars) return `the line is ${[...text].length} characters, and at most ${DREAM_LIMITS.chars} are allowed`;
  const topic = dreamPrivateTopic(text);
  if (topic) return `it names something private (${topic})`;
  const src = indexSource(`${evidence} . ${CHECK_TITLE}`);
  const issue = teaserIssue({ title: CHECK_TITLE, body: text }, src, { allowNames: false });
  if (issue) return issue;
  for (const w of text.toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u)) {
    if (w.length >= 3 && people.has(w)) return 'it names someone';
  }
  return null;
}

// MARK: - A round

/**
 * The most each check may answer with (PR #174 thread; the reply writer's fix, audit C3, applied here).
 * The teaser's own limits (400 and 1000) are sized for its $0.02 bar with the model's thinking left on,
 * and thinking counts against the limit: a check cut off mid-answer does not parse, and one check that
 * does not answer ends the round with no lines, so the page would show nothing. Here:
 *   - the privacy check answers one small object ({"private": false}); it is asked not to think first
 *     (`writerThinking`, the same switch as the teaser's and the reply's writer) and has room if it does;
 *   - the guard weighs each line against its evidence, so it keeps its thinking and gets room for it.
 * Only what is written is billed; a round stays at most `perRound` privacy calls and one guard call.
 */
export const DREAM_MAX_TOKENS = { privacy: 1000, guard: 3000 } as const;
/** Pure: the privacy check's request settings for this model. */
export function dreamPrivacyOptions(model: string): { model: string; maxTokens: number; thinking?: { type: string } } {
  const thinking = writerThinking(model);
  return { model, maxTokens: DREAM_MAX_TOKENS.privacy, ...(thinking ? { thinking } : {}) };
}
/** Pure: the guard's request settings for this model (its thinking is left as the model's default). */
export function dreamGuardOptions(model: string): { model: string; maxTokens: number } {
  return { model, maxTokens: DREAM_MAX_TOKENS.guard };
}
export const dreamPrivacy: PrivacyModel = (s, p) => claudeJsonCompletion<{ private?: unknown }>(s, p, dreamPrivacyOptions(config.anthropic.guardModel));
/** The teaser guard's prompt, unchanged; only the limit differs. */
export const dreamGuard: GuardModel = (s, p) => claudeJsonCompletion(`${s}\n${FENCE_NOTE}`, p, dreamGuardOptions(config.anthropic.guardModel));

export interface RoundModels { privacy?: PrivacyModel; guard?: GuardModel }
export interface RoundResult { lines: Candidate[]; cost: CostLine[]; refused: number; reason: string | null; calls: { privacy: number; guard: number } }

/**
 * One round: candidates in, shown lines out. Code check first (free), then the privacy model per
 * line, then one guard call over the survivors. Any check that does not answer ends the round with
 * no lines. `seen` keys are skipped.
 */
export async function checkRound(input: { candidates: Candidate[]; people: Set<string>; seen: Set<string>; asOf: string }, models: RoundModels = {}): Promise<RoundResult> {
  const privacy = models.privacy ?? dreamPrivacy;
  const guard = models.guard ?? dreamGuard;
  const checkUsage: ClaudeUsage = { inputTokens: 0, outputTokens: 0 };
  const calls = { privacy: 0, guard: 0 };
  let refused = 0;
  const cost = () => usageLines([
    { model: config.anthropic.guardModel, usage: checkUsage, calls: Math.max(1, calls.privacy + calls.guard) },
  ]);
  const done = (lines: Candidate[], reason: string | null): RoundResult => ({ lines, cost: cost(), refused, reason, calls });

  let pool = input.candidates.filter((c) => !input.seen.has(c.key));
  const passed: Candidate[] = [];
  for (const c of pool) {
    if (dreamLineIssue(c.text, c.evidence, input.people)) refused++;
    else passed.push(c);
  }
  pool = passed.slice(0, DREAM_LIMITS.perRound);
  if (pool.length === 0) return done([], null);

  const verdicts = await Promise.all(pool.map(async (c) => {
    calls.privacy++;
    try {
      const p = await privacy(PRIVACY_SYSTEM, `<line>\n${c.text}\n</line>`);
      checkUsage.inputTokens += p.usage.inputTokens;
      checkUsage.outputTokens += p.usage.outputTokens;
      return p.data?.private === false;
    } catch {
      return null;
    }
  }));
  if (verdicts.some((v) => v === null)) return done([], 'the privacy check did not answer');
  const privateOk = pool.filter((_, i) => verdicts[i] === true);
  refused += pool.length - privateOk.length;
  if (privateOk.length === 0) return done([], null);

  try {
    calls.guard++;
    const g = await guardSentences(privateOk.map((c) => ({ text: c.text, register: 'stated' as const, evidence: [c.evidence] })), guard, input.asOf);
    checkUsage.inputTokens += g.usage.inputTokens;
    checkUsage.outputTokens += g.usage.outputTokens;
    const lines = privateOk.filter((_, i) => g.results[i]?.verdict === 'supported');
    refused += privateOk.length - lines.length;
    return done(lines, null);
  } catch {
    return done([], 'the guard did not answer');
  }
}

/** Pure: one log line, counts and dollars only. */
export function dreamLogLine(r: RoundResult, shown: number): string {
  const usd = r.cost.reduce((s, l) => s + (l.inputTokens * l.pricePerMTokIn + l.outputTokens * l.pricePerMTokOut) / 1_000_000, 0);
  return `[dreaming] new_lines=${r.lines.length} shown=${shown} refused=${r.refused} privacy_calls=${r.calls.privacy} guard_calls=${r.calls.guard} usd=${usd.toFixed(6)}${r.reason ? ` reason=${r.reason}` : ''}`;
}

/** Pure: a shown line's id: stable for the person and the fact, carrying neither. */
export function lineId(userId: string, key: string): string {
  return createHash('sha256').update(`${userId}\u0000${key}`).digest('hex').slice(0, 16);
}
