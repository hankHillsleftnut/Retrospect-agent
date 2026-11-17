/**
 * New material for someone -> read it, then research it (F3.2).
 *
 * Migration 132 keeps one "material arrived" row per person. Every minute this
 * claims the people who have gone quiet (or waited too long), reads what came
 * in and lets the researcher re-read the questions it bears on. The daily crons
 * stay as the net; F3.3 measures how much still falls through to them.
 *
 * Debounced on purpose: someone pasting ten notes should be read once, after
 * the tenth, not ten times.
 */

import { supabase } from '../db/supabase';

/** Quiet this long and their material is read. */
export const QUIET = '2 minutes';
/** Never wait longer than this, even if they keep sending. */
export const MAX_WAIT = '10 minutes';
/** A claim older than this belonged to a worker that died. */
export const LEASE = '30 minutes';

export interface Claim { user_id: string; claimed_at: string; arrivals: number }
export type Outcome = 'done' | 'more_arrived' | 'released' | 'deferred';

export interface ArrivalDeps {
  /** Up to `limit` people whose material has settled; each is claimed from this moment. */
  claim(limit?: number): Promise<Claim[]>;
  finish(c: Claim, succeeded: boolean): Promise<Outcome>;
  /** False when today's spend cap is reached: the claim is left to lapse and retried later. */
  mayRun(userId: string): Promise<boolean>;
  read(userId: string): Promise<void>;
  research(userId: string): Promise<void>;
}

/** People read at once. Each reading is up to six model calls, so this stays small. */
export const ARRIVALS_CONCURRENCY = 2;
/** People one tick reads at most; the rest are picked up by the next tick, a minute later. */
export const ARRIVALS_PER_TICK = 20;

export interface ArrivalOptions {
  concurrency?: number;
  perTick?: number;
}

type ArrivalResult = { userId: string; outcome: Outcome; error?: string };

/** Reads one person. A failure is not released here: the caller does that when the tick ends. */
async function handleOne(c: Claim, deps: ArrivalDeps): Promise<ArrivalResult | { failed: string }> {
  if (!(await deps.mayRun(c.user_id))) return { userId: c.user_id, outcome: 'deferred' };
  try {
    await deps.read(c.user_id);
    await deps.research(c.user_id);
    return { userId: c.user_id, outcome: await deps.finish(c, true) };
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Read and research for everyone whose material has settled.
 *
 * A person is claimed only when a reader is free to start on them (audit C10,
 * B213). Before, 20 people were claimed at once and read one after another:
 * the last waited for the other 19, and since a claim older than LEASE counts
 * as abandoned, people still waiting in that queue were claimed again by the
 * next tick and read twice. Now `concurrency` readers each claim one person,
 * read them, and claim the next, up to `perTick` people.
 *
 * A failed reading keeps its claim until the tick ends and is released then
 * (review of #175). Released at once, the person went straight back to the
 * head of the queue, every reader claimed them, gave them back and stopped,
 * and one person who kept failing cut a tick from 20 people to about 2. Held,
 * the queue cannot hand them out again and the readers go on to the next
 * person. Migration 166 then makes the released person wait before the next
 * try (2 minutes, doubling), so they are not first in line every minute.
 *
 * Someone this tick already finished who is handed out again (more arrived
 * while they were read) is held the same way and left for a later tick.
 */
export async function handleArrivals(deps: ArrivalDeps, options: ArrivalOptions = {}): Promise<ArrivalResult[]> {
  const concurrency = Math.max(1, options.concurrency ?? ARRIVALS_CONCURRENCY);
  const perTick = Math.max(1, options.perTick ?? ARRIVALS_PER_TICK);
  const results: ArrivalResult[] = [];
  const seen = new Set<string>();
  const active = new Set<string>();
  /** Claims to give back when the tick ends: failed readings (with their place in the answer) and repeats. */
  const held: Array<{ claim: Claim; slot?: ArrivalResult }> = [];
  let failure: unknown = null;
  // A stop for a queue that never runs dry of repeats (a test double; the database cannot hand a held claim out).
  let repeats = 0;

  const reader = async () => {
    while (failure === null && seen.size < perTick && repeats < perTick * 2) {
      let claims: Claim[];
      try {
        claims = await deps.claim(1);
      } catch (err) {
        failure = err;
        return;
      }
      if (claims.length === 0) return;
      const fresh: Claim[] = [];
      for (const c of claims) {
        if (!seen.has(c.user_id)) { seen.add(c.user_id); active.add(c.user_id); fresh.push(c); continue; }
        repeats += 1;
        // Still being read by a reader here (a reading that outlasted LEASE): the new claim is left in
        // place, so nobody else starts on them meanwhile. Otherwise it is held to the end of the tick.
        if (!active.has(c.user_id)) held.push({ claim: c });
      }
      for (const c of fresh) {
        try {
          const result = await handleOne(c, deps);
          if ('failed' in result) {
            // Its place in the answer is kept; the outcome is filled in when the claim is released.
            const slot: ArrivalResult = { userId: c.user_id, outcome: 'deferred', error: result.failed };
            results.push(slot);
            held.push({ claim: c, slot });
          } else results.push(result);
        } finally {
          active.delete(c.user_id);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, reader));

  for (const h of held) {
    // Releasing can fail too; that must not stop everyone after this person
    // (their claim then lapses after LEASE and is retried; review, 19 Oct).
    const outcome = await deps.finish(h.claim, false).catch(() => 'deferred' as const);
    if (h.slot) h.slot.outcome = outcome;
  }
  // Nobody was read and the queue could not be asked: the caller hears about it, as before.
  if (failure !== null && results.length === 0) throw failure;
  return results;
}

export const claimFromDb = async (db: typeof supabase = supabase, limit = 20): Promise<Claim[]> => {
  const { data, error } = await db.rpc('claim_material_arrivals', { p_quiet: QUIET, p_max_wait: MAX_WAIT, p_lease: LEASE, p_limit: limit });
  if (error) throw new Error(`claim_material_arrivals: ${error.message}`);
  return (data ?? []) as Claim[];
};

export const finishInDb = async (c: Claim, succeeded: boolean, db: typeof supabase = supabase): Promise<Outcome> => {
  const { data, error } = await db.rpc('finish_material_arrival', { p_user: c.user_id, p_claimed_at: c.claimed_at, p_succeeded: succeeded });
  if (error) throw new Error(`finish_material_arrival: ${error.message}`);
  return data as Outcome;
};

/** F3.3: how fast new material is read, and what started the reading. */
export interface ReadingLatency {
  read: number;
  pending: number;
  p50Minutes: number | null;
  p90Minutes: number | null;
  /** The F3 gate: read within 10 minutes. */
  within10Min: number;
  runsBy: Record<string, number>;
}

export function summariseLatency(
  rows: Array<{ created_at: string; processed_at: string | null }>,
  runs: Array<{ triggered_by: string }>,
): ReadingLatency {
  const mins = rows.filter((r) => r.processed_at)
    .map((r) => (new Date(r.processed_at!).getTime() - new Date(r.created_at).getTime()) / 60_000)
    .sort((a, b) => a - b);
  const pct = (p: number) => (mins.length ? Math.round(mins[Math.min(mins.length - 1, Math.floor(p * mins.length))]! * 10) / 10 : null);
  return {
    read: mins.length,
    pending: rows.length - mins.length,
    p50Minutes: pct(0.5),
    p90Minutes: pct(0.9),
    within10Min: mins.length ? Math.round((mins.filter((m) => m <= 10).length / mins.length) * 100) / 100 : 0,
    runsBy: runs.reduce<Record<string, number>>((t, r) => ({ ...t, [r.triggered_by]: (t[r.triggered_by] ?? 0) + 1 }), {}),
  };
}
