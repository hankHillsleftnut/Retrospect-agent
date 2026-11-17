/**
 * The dreaming lines for one person, as the getting-ready page polls them
 * (GET /onboarding/dreaming/:userId, every 10 s while the page is up).
 *
 * Each poll answers at once from memory. A new round of lines (dreaming.ts) is
 * started in the background only when the read has stored enough new rows,
 * the last round is old enough, the person is under the round cap, and the
 * spend cap allows; one round per person at a time. The page sees the round's
 * lines on its next poll. The lines live in memory for an hour after the last
 * poll. The round cap does not (review M1): each round is claimed first in the
 * spend ledger ($0, model 'dreaming_round', no content) by insert-then-count
 * (`claimRoundIn`), so a restart, parallel instances or an hour's gap never give
 * a person more than `DREAM_LIMITS.rounds` rounds. A mark that
 * can't be read or written stops the round (fail closed). Line ids are stable
 * per person and fact, so a line made again after a restart is the same line
 * to the app, never a second one.
 *
 * Only rows whose source is still connected are read (review L3), and calendar
 * rows carry the connector's own attendee count (review L2).
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { checkDailySpend } from '../pipelines/spend-guard';
import { recordSpend } from '../pipelines/spend-ledger';
import { chunks } from '../db/paged';

/** The ledger mark each round leaves before it runs (review M1): $0, no content, counted for the per-person cap. */
export const ROUND_MARK = 'dreaming_round';
import {
  DREAM_LIMITS, DREAM_TTL_MS, NEW_ROWS_FOR_ROUND, ROUND_EVERY_MS,
  calendarCandidates, checkRound, localDay, personOffset, dreamLogLine, lineId, mailCandidates, peopleWords, readEvent, readMail,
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

/** Pure: which of calendar and mail these rows hold anything from. */
export function sourcesOf(rows: ReadRow[]): DreamSource[] {
  return [
    ...(rows.some((r) => r.content_type === 'calendar') ? ['calendar' as const] : []),
    ...(rows.some((r) => r.content_type === 'gmail') ? ['mail' as const] : []),
  ];
}

export interface Glance { rows: number; sources: DreamSource[] }

/**
 * Counts only (no row, no text): one exact count per kind. Counts every stored row, connected or not; whether a
 * source is still connected is checked when the rows are read for a round (`loadConnectedRows`).
 */
export async function glanceRows(db: Db, userId: string): Promise<Glance> {
  const count = async (type: 'calendar' | 'gmail') => {
    const { count: n, error } = await db.from(Tables.RAW_CONTENT).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('content_type', type);
    if (error) throw new Error(`could not count the rows code=${error.code ?? 'unknown'}`);
    return n ?? 0;
  };
  const [calendar, mail] = await Promise.all([count('calendar'), count('gmail')]);
  return { rows: calendar + mail, sources: [...(calendar > 0 ? ['calendar' as const] : []), ...(mail > 0 ? ['mail' as const] : [])] };
}

export interface DreamerDeps {
  loadRows: (userId: string) => Promise<ReadRow[]>;
  /**
   * What has arrived, without reading it: how many calendar and mail rows are stored, and from which. Asked on every
   * poll, so it must be counts only. Left out (tests), it is worked out from `loadRows`.
   */
  glance?: (userId: string) => Promise<Glance>;
  readingNow: (userId: string) => Promise<boolean>;
  checkSpend: (userId: string) => Promise<{ allowed: boolean }>;
  recordSpend: (userId: string, cost: RoundResult['cost']) => Promise<unknown>;
  /** Rounds this person has ever been given (ledger marks). Throws when it can't be read. */
  roundsUsed: (userId: string) => Promise<number>;
  /**
   * Claims one round, atomically against other instances (review f299): true only if this round is within the cap.
   * Throws when the ledger can't be written or read.
   */
  claimRound: (userId: string) => Promise<boolean>;
  models?: RoundModels;
  now?: () => number;
  log?: (line: string) => void;
}

export const defaultDreamerDeps: DreamerDeps = {
  loadRows: (userId) => loadConnectedRows(supabase, userId),
  glance: (userId) => glanceRows(supabase, userId),
  readingNow: async (userId) => {
    const { count, error } = await supabase.from(Tables.INTEGRATION_JOBS).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('status', ['queued', 'leased', 'running']);
    if (error) return false;
    return (count ?? 0) > 0;
  },
  checkSpend: (userId) => checkDailySpend(userId),
  recordSpend: (userId, cost) => recordSpend(userId, 'onboarding_dreaming', cost),
  roundsUsed: async (userId) => {
    const { count, error } = await supabase.from(Tables.SPEND_LEDGER).select('id', { count: 'exact', head: true })
      .eq('user_id', userId).eq('kind', 'onboarding_dreaming').eq('model', ROUND_MARK);
    if (error) throw new Error(`could not count the rounds code=${error.code ?? 'unknown'}`);
    return count ?? 0;
  },
  claimRound: (userId) => claimRoundIn(supabase, userId),
};

type Db = typeof supabase;

/**
 * The rows the read has stored, from connected sources only, with attendee counts. The source items are looked up
 * in chunks of 100 ids (db/paged.ts): a full read is 600 rows, and 300 or more ids in one request is refused (414)
 * by the API in front of the database, which would leave a full inbox with no line at all (review f299).
 */
export async function loadConnectedRows(db: Db, userId: string): Promise<ReadRow[]> {
  const { data, error } = await db
    .from(Tables.RAW_CONTENT)
    .select('id,content_type,content,metadata,created_at,source_item_id')
    .eq('user_id', userId)
    .in('content_type', ['calendar', 'gmail'])
    .order('created_at', { ascending: false })
    .limit(DREAM_LIMITS.rows);
  if (error) throw new Error(`could not read the rows code=${error.code ?? 'unknown'}`);
  const rows = (data ?? []) as Array<ReadRow & { source_item_id: string | null }>;
  const itemIds = [...new Set(rows.map((r) => r.source_item_id).filter((x): x is string => Boolean(x)))];
  if (itemIds.length === 0) return [];
  type Item = { id: string; connection_id: string; normalized_data: Record<string, unknown> | null };
  const [itemParts, connections] = await Promise.all([
    Promise.all(chunks(itemIds).map(async (ids) => {
      const r = await db.from(Tables.SOURCE_ITEMS).select('id,connection_id,normalized_data').in('id', ids);
      if (r.error) throw new Error(`could not read the items code=${r.error.code ?? 'unknown'}`);
      return (r.data ?? []) as Item[];
    })),
    db.from(Tables.INTEGRATION_CONNECTIONS).select('id,status').eq('user_id', userId),
  ]);
  if (connections.error) throw new Error(`could not read the connections code=${connections.error.code ?? 'unknown'}`);
  return connectedRows(rows, itemParts.flat(), (connections.data ?? []) as Array<{ id: string; status: string }>);
}

/**
 * Claims a round for the person (review M1, f299): insert this round's mark first, then count every mark. The claim
 * holds only if the count, this mark included, is within the cap; otherwise the mark is taken back and no round runs.
 * Under read committed this is a sound cap without a lock or a new SQL function: each claim counts after its own
 * insert is committed, so every claim that holds is seen by every later count, and no more than `rounds` claims can
 * ever hold, however many instances race. (Racers may both refuse; that only means fewer lines. A database function
 * or an advisory lock would need a migration, which this bite does not add.)
 */
export async function claimRoundIn(db: Db, userId: string): Promise<boolean> {
  const mark = await db.from(Tables.SPEND_LEDGER)
    .insert({ user_id: userId, kind: 'onboarding_dreaming', usd: 0, model: ROUND_MARK })
    .select('id')
    .single();
  if (mark.error || !mark.data) throw new Error(`could not mark the round code=${mark.error?.code ?? 'unknown'}`);
  const { count, error } = await db.from(Tables.SPEND_LEDGER).select('id', { count: 'exact', head: true })
    .eq('user_id', userId).eq('kind', 'onboarding_dreaming').eq('model', ROUND_MARK);
  if (error || count === null) throw new Error(`could not count the rounds code=${error?.code ?? 'unknown'}`);
  if (count <= DREAM_LIMITS.rounds) return true;
  // over the cap: take this mark back (best effort; a mark left behind only makes the cap stricter)
  await db.from(Tables.SPEND_LEDGER).delete().eq('id', (mark.data as { id: string }).id);
  return false;
}

/**
 * Pure: the rows whose source item belongs to a connection that is still connected (review L3), each calendar row
 * with the connector's attendee count (review L2). A row without its item or connection is left out.
 */
export function connectedRows(
  rows: Array<ReadRow & { source_item_id?: string | null }>,
  items: Array<{ id: string; connection_id: string; normalized_data: Record<string, unknown> | null }>,
  connections: Array<{ id: string; status: string }>,
): ReadRow[] {
  const live = new Set(connections.filter((c) => c.status === 'connected').map((c) => c.id));
  const byId = new Map(items.map((i) => [i.id, i]));
  const out: ReadRow[] = [];
  for (const { source_item_id: itemId, ...row } of rows) {
    const item = itemId ? byId.get(itemId) : undefined;
    if (!item || !live.has(item.connection_id)) continue;
    const count = item.normalized_data?.attendee_count;
    out.push(row.content_type === 'calendar' ? { ...row, attendees: typeof count === 'number' ? count : null } : row);
  }
  return out;
}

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
  const glance = deps.glance ?? (async (userId: string): Promise<Glance> => { const rows = await deps.loadRows(userId); return { rows: rows.length, sources: sourcesOf(rows) }; });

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
    const result = await checkRound({
      candidates,
      people: peopleWords(rows),
      seen: s.seen,
      asOf: localDay(at, personOffset(events)),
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
      // the cap is the ledger's, not this memory's: a person met again after a restart starts where they were
      try {
        s.rounds = await deps.roundsUsed(userId);
      } catch {
        s.rounds = DREAM_LIMITS.rounds;
        log('[dreaming] rounds unreadable: no round this hour');
      }
    }
    s.touchedAt = t;
    let settled: Promise<void> = Promise.resolve();
    // Every ask is cheap (PR #174 thread): one count for `reading` and two for what has arrived (`glance`),
    // never the rows. The rows (up to 600, with their text) are read only when a round is really due.
    // A failed count keeps the last answer instead of failing the ask.
    const [reading, seen] = await Promise.all([
      deps.readingNow(userId).catch(() => s!.reading),
      glance(userId).catch(() => null),
    ]);
    s.reading = reading;
    if (seen) s.sources = seen.sources;
    // Every round used, or every line shown: no new line can come, so no round starts and nothing is paid for.
    // `reading` and `sources` above are still the database's (PR #174 review M2): a cap reached while the read
    // was going must not leave the page on "still reading" for good, and a person met again after a restart
    // with every round used must not look as if nothing is connected.
    if (!seen || s.rounds >= DREAM_LIMITS.rounds || s.lines.length >= DREAM_LIMITS.lines || !roundDue(s, seen.rows, t)) {
      return { lines: [...s.lines], sources: s.sources, reading: s.reading, settled };
    }
    // A round is due by the counts: now the rows, from connected sources only. `running` is set first, so a
    // second ask that arrives while the rows are being read does not start a second round.
    s.running = true;
    let rows: ReadRow[];
    try {
      rows = await deps.loadRows(userId);
    } catch {
      s.running = false;
      log('[dreaming] rows unreadable: no round this ask');
      return { lines: [...s.lines], sources: s.sources, reading: s.reading, settled };
    }
    // The counts are remembered either way, so rows that give no round (a source since disconnected) are not read again every ask.
    s.rowsCounted = seen.rows;
    if (rows.length === 0) {
      s.running = false;
      return { lines: [...s.lines], sources: s.sources, reading: s.reading, settled };
    }
    {
      const state = s;
      state.rounds += 1;
      state.lastRoundAt = t;
      settled = (async () => {
        // claim the round in the ledger first: another instance may be running one too
        if (!(await deps.claimRound(userId))) {
          state.rounds = DREAM_LIMITS.rounds;
          return;
        }
        await round(userId, state, rows);
      })()
        .catch(() => log('[dreaming] round failed'))
        .finally(() => { state.running = false; });
    }
    return { lines: [...s.lines], sources: s.sources, reading: s.reading, settled };
  }

  return { poll, size: () => people.size };
}

export const dreamer = makeDreamer();
