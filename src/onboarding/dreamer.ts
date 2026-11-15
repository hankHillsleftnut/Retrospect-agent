/**
 * The dreaming lines for one person, as the getting-ready page polls them
 * (GET /onboarding/dreaming/:userId, every 10 s while the page is up).
 *
 * Each poll answers at once from memory. A new round of lines (dreaming.ts) is
 * started in the background only when the read has stored enough new rows,
 * the last round is old enough, the person is under the round cap, and the
 * spend cap allows; one round per person at a time. The page sees the round's
 * lines on its next poll. Nothing is written to the database: the lines live in
 * memory for an hour after the last poll and are gone on a restart (the page
 * then gets them again from the next round, or none: it never needs them).
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { checkDailySpend } from '../pipelines/spend-guard';
import { recordSpend } from '../pipelines/spend-ledger';
import {
  DREAM_LIMITS, DREAM_TTL_MS, NEW_ROWS_FOR_ROUND, ROUND_EVERY_MS,
  calendarCandidates, calendarWindow, checkRound, dreamLogLine, lineId, mailCandidates, peopleWords, readEvent, readMail,
  type DreamLine, type DreamSource, type ReadEvent, type ReadMail, type ReadRow, type RoundModels, type RoundResult,
} from './dreaming';

export interface DreamingAnswer {
  /** Every line shown so far, oldest first. The page shows them in order and keeps its place. */
  lines: DreamLine[];
  /** Which of calendar and mail the read has stored anything from. Empty: nothing connected has arrived (yet). */
  sources: DreamSource[];
  /** The read is still going (integration jobs queued or running). */
  reading: boolean;
}

interface PersonState {
  lines: DreamLine[];
  seen: Set<string>;
  rounds: number;
  rowsCounted: number;
  lastRoundAt: number;
  running: boolean;
  touchedAt: number;
  sources: DreamSource[];
  reading: boolean;
}

export interface DreamerDeps {
  loadRows: (userId: string) => Promise<ReadRow[]>;
  readingNow: (userId: string) => Promise<boolean>;
  checkSpend: (userId: string) => Promise<{ allowed: boolean }>;
  recordSpend: (userId: string, cost: RoundResult['cost']) => Promise<unknown>;
  models?: RoundModels;
  now?: () => number;
  log?: (line: string) => void;
}

export const defaultDreamerDeps: DreamerDeps = {
  loadRows: async (userId) => {
    const { data, error } = await supabase
      .from(Tables.RAW_CONTENT)
      .select('id,content_type,content,metadata,created_at')
      .eq('user_id', userId)
      .in('content_type', ['calendar', 'gmail'])
      .order('created_at', { ascending: false })
      .limit(DREAM_LIMITS.rows);
    if (error) throw new Error(`could not read the rows code=${error.code ?? 'unknown'}`);
    return (data ?? []) as ReadRow[];
  },
  readingNow: async (userId) => {
    const { count, error } = await supabase.from(Tables.INTEGRATION_JOBS).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('status', ['queued', 'leased', 'running']);
    if (error) return false;
    return (count ?? 0) > 0;
  },
  checkSpend: (userId) => checkDailySpend(userId),
  recordSpend: (userId, cost) => recordSpend(userId, 'onboarding_dreaming', cost),
};

/** Pure: whether a new round may start now. */
export function roundDue(s: Pick<PersonState, 'rounds' | 'rowsCounted' | 'lastRoundAt' | 'running' | 'lines'>, rows: number, now: number): boolean {
  if (s.running || s.rounds >= DREAM_LIMITS.rounds || s.lines.length >= DREAM_LIMITS.lines) return false;
  if (rows === 0 || rows <= s.rowsCounted) return false;
  if (s.rounds === 0) return true;
  return rows - s.rowsCounted >= NEW_ROWS_FOR_ROUND && now - s.lastRoundAt >= ROUND_EVERY_MS;
}

export function makeDreamer(deps: DreamerDeps = defaultDreamerDeps) {
  const people = new Map<string, PersonState>();
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((l: string) => console.log(l));

  function sweep(t: number) {
    for (const [id, s] of people) if (!s.running && t - s.touchedAt > DREAM_TTL_MS) people.delete(id);
  }

  async function round(userId: string, s: PersonState, rows: ReadRow[]): Promise<void> {
    const t = now();
    const events = rows.map(readEvent).filter((e): e is ReadEvent => e !== null);
    const mails = rows.map(readMail).filter((m): m is ReadMail => m !== null);
    const at = new Date(t);
    // Calendar first (the week's shape), then mail, so the page opens on the calendar when it has one.
    const candidates = [...calendarCandidates(events, at), ...mailCandidates(mails)];
    const spend = await deps.checkSpend(userId);
    if (!spend.allowed) {
      log('[dreaming] round skipped: over the spending limit');
      return;
    }
    const upcoming = calendarWindow(events, at);
    const result = await checkRound({
      candidates,
      events: upcoming.ahead ? upcoming.events : [],
      people: peopleWords(rows),
      seen: s.seen,
      asOf: at.toISOString().slice(0, 10),
      // the model's title lines once, on the first round with a coming week
      allowTitleLines: upcoming.ahead && ![...s.seen].some((k) => k.startsWith('title.')),
    }, deps.models);
    for (const c of result.lines) {
      if (s.lines.length >= DREAM_LIMITS.lines) break;
      s.seen.add(c.key);
      s.lines.push({ id: lineId(userId, c.key), text: c.text, source: c.source });
    }
    try {
      await deps.recordSpend(userId, result.cost);
    } catch {
      log('[dreaming] cost not recorded');
    }
    log(dreamLogLine(result, s.lines.length));
  }

  /** The page's poll. Answers from memory; may start a round in the background (`settled` waits for it, for tests). */
  async function poll(userId: string): Promise<DreamingAnswer & { settled: Promise<void> }> {
    const t = now();
    sweep(t);
    let s = people.get(userId);
    if (!s) {
      s = { lines: [], seen: new Set(), rounds: 0, rowsCounted: 0, lastRoundAt: 0, running: false, touchedAt: t, sources: [], reading: false };
      people.set(userId, s);
    }
    s.touchedAt = t;
    let settled: Promise<void> = Promise.resolve();
    // Every round used, or every line shown: nothing new can come, so the rows are not read again.
    if (s.rounds >= DREAM_LIMITS.rounds || s.lines.length >= DREAM_LIMITS.lines) {
      return { lines: [...s.lines], sources: s.sources, reading: s.reading, settled };
    }
    const [rows, reading] = await Promise.all([deps.loadRows(userId), deps.readingNow(userId)]);
    s.reading = reading;
    s.sources = [
      ...(rows.some((r) => r.content_type === 'calendar') ? ['calendar' as const] : []),
      ...(rows.some((r) => r.content_type === 'gmail') ? ['mail' as const] : []),
    ];
    if (roundDue(s, rows.length, t)) {
      const state = s;
      state.running = true;
      state.rounds += 1;
      state.lastRoundAt = t;
      state.rowsCounted = rows.length;
      settled = round(userId, state, rows)
        .catch(() => log('[dreaming] round failed'))
        .finally(() => { state.running = false; });
    }
    return { lines: [...s.lines], sources: s.sources, reading: s.reading, settled };
  }

  return { poll, size: () => people.size };
}

export const dreamer = makeDreamer();
