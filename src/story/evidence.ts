/**
 * What a reading of a person may stand on: dated things they said, did or saved.
 *
 * Everything in this folder is reached only for the people listed in STORY_USERS
 * (see enabled.ts). With that list empty, nothing here runs.
 */

/** Who the item speaks for. 'other' is mail, newsletters and anyone else's words: shown to nobody, evidence of nothing. */
export type Who = 'said' | 'did' | 'saved' | 'other';

export interface Evidence {
  id: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Where it came from, in a plain word: journal, session, calendar, health, watched, docs, chat, saved, answer. */
  source: string;
  who: Who;
  text: string;
  url?: string | null;
  /** Every day it happened, when the same thing repeats. */
  dates?: string[];
}

/** What an earlier call was about, and the step it left them with. Newest first. */
export interface PastCall { date: string; about: string; step: string | null }

/** A guess Retro already made, and what the person did with it. */
export interface PastGuess { text: string; reaction: 'confirmed' | 'declined' | 'ignored' }

export interface Person {
  asOf: string;
  name?: string | null;
  /** How they asked to be spoken to, in their own words. */
  wantsToBeSpokenTo?: string | null;
  evidence: Evidence[];
  /** Every question they have ever said no to, from any part of Retro. */
  refused?: string[];
  guesses?: PastGuess[];
  calls?: PastCall[];
}

export interface Numbered extends Evidence { n: number }

/** The most items one reading is shown; the newest are kept, and their own words are seated first. */
export const MAX_ITEMS = 160, OWN_WORDS_FIRST = 90;
const MAX_CHARS = 600;

const same = (t: string) => t.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Pure: a class every Saturday is one line that says how often, not twenty lines that crowd out a journal entry. */
export function foldRepeats(items: Evidence[]): Evidence[] {
  const seen = new Map<string, Evidence>(), out: Evidence[] = [];
  for (const e of items) {
    const key = e.who === 'did' ? `${e.source}:${same(e.text)}` : null;
    const first = key && same(e.text) ? seen.get(key) : undefined;
    if (first) { if (!first.dates!.includes(e.date)) first.dates!.push(e.date); if (e.date > first.date) first.date = e.date; continue; }
    const copy = { ...e, dates: e.dates ?? [e.date] };
    if (key) seen.set(key, copy);
    out.push(copy);
  }
  return out;
}

/** Pure: usable items, oldest first, numbered from 1. Other people's words are dropped before a model sees them. */
export function numbered(p: Person): Numbered[] {
  const usable = p.evidence.filter((e) => e.who !== 'other' && e.text.trim() && e.date <= p.asOf);
  const byDate = (a: Evidence, b: Evidence) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
  const all = foldRepeats(usable).sort(byDate);
  // A busy calendar must not push out what they said themselves.
  const own = new Set(all.filter((e) => e.who === 'said').slice(-OWN_WORDS_FIRST));
  const rest = all.filter((e) => !own.has(e)).slice(-(MAX_ITEMS - own.size));
  return [...own, ...rest].sort(byDate)
    .map((e, i) => ({ ...e, text: e.text.length > MAX_CHARS ? `${e.text.slice(0, MAX_CHARS)}…` : e.text, n: i + 1 }));
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** The weekday is given, because a model asked to work it out gets it wrong. */
const day = (date: string) => DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? '';

export const evidenceLine = (e: Numbered): string => `[${e.n}] ${day(e.date)} ${e.date} · ${e.source} · ${e.who === 'said' ? 'their words' : e.who === 'saved' ? 'saved, for later' : e.source === 'calendar' ? 'on their calendar (planned, not proof it happened)' : 'what they did'}: ${e.text}${often(e)}`;
/** "5 times since 2026-09-20" for something that repeats; empty for something that happened once. */
const often = (e: Evidence): string => (e.dates && e.dates.length > 1 ? ` (${e.dates.length} times, first ${[...e.dates].sort()[0]})` : '');

/** The same item as a fact for the sentence check: no number, so a citation can't be mistaken for a fact. */
export const factLine = (e: Numbered): string => `${day(e.date)} ${e.date} (${e.source}): ${e.text}${often(e)}`;
