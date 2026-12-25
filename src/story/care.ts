/**
 * When someone has written about hurting themselves, Retro does not analyse them that week.
 * No reading, no guess, no "here's a pattern": the caller falls back to the ordinary episode,
 * and whatever support the app offers stays the only thing that speaks to it.
 */
import type { Evidence } from './evidence';

const NOT_NOW: RegExp[] = [
  /\b(kill|hurt|harm|cut|cutting)(ing)? myself\b/i,
  /\b(end|ending|take|taking) my (own )?life\b/i,
  /\b(end|ending) it all\b/i,
  /\bsuicid(e|al)\b/i,
  /\bself[- ]?harm/i,
  /\b(don'?t|do not|didn'?t) (want to|wanna) (be alive|live|be here any ?more|wake up|exist)\b/i,
  /\b(want|wanted|wanting|ready|wanna) (to )?die\b/i,
  /\bwish i (was|were) (dead|never born|not here)\b/i,
  /\bbetter off (dead|without me)\b/i,
  /\bno (reason|point) (to|in) (go on|going on|live|living|be alive|being alive)\b/i,
];
export const CARE_DAYS = 30;

/** Pure: true when their own words in the last 30 days, typed to an assistant or written to Retro, say this is not a week to be read. */
export function needsCare(evidence: Evidence[], asOf: string): boolean {
  const since = new Date(Date.parse(`${asOf}T00:00:00Z`) - CARE_DAYS * 864e5).toISOString().slice(0, 10);
  return evidence.some((e) => (e.who === 'said' || e.source === 'chat') && e.date >= since && e.date <= asOf && NOT_NOW.some((r) => r.test(e.text.replace(/[‘’]/g, "'"))));
}
