/**
 * One holder at a time, across instances (performance audit C5, B204).
 *
 * Render keeps the old instance running while a new one starts, and both fire
 * the same crons. The in-process guards (a Set, a flag) cannot see the other
 * instance, so during every deploy two first passes and two first episodes
 * could run for one person, and the weekly episode could be made twice.
 *
 * A lease is a row in job_leases with an expiry (migration 166), not a Postgres
 * advisory lock: the service talks to the database through PostgREST, where
 * each call is its own pooled transaction, so a session lock cannot be held
 * between calls. The holder renews while it works and deletes the row when
 * done; a holder that died is replaced once its expiry passes.
 *
 * Fails open: when the lease cannot be asked for (the migration is not applied
 * yet, the database is unreachable), the work runs unguarded, as it did before
 * leases existed. A missed weekly episode is worse than the rare double.
 */
import { randomUUID } from 'crypto';
import { supabase } from '../db/supabase';

/** How long a lease lasts without a renewal: a dead holder is replaced after this. */
export const LEASE_TTL_SECONDS = 180;

export interface LeaseApi {
  /** True when taken, false when someone holds it; throws when it could not be asked. */
  take(job: string, holder: string, ttlSeconds: number): Promise<boolean>;
  /** False when the lease is no longer this holder's. */
  renew(job: string, holder: string, ttlSeconds: number): Promise<boolean>;
  release(job: string, holder: string): Promise<void>;
}

async function call(db: typeof supabase, fn: string, args: Record<string, unknown>): Promise<boolean> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn} failed code=${error.code ?? 'unknown'}`);
  return data === true;
}

export function leasesInDb(db: typeof supabase = supabase): LeaseApi {
  return {
    take: (job, holder, ttl) => call(db, 'try_job_lease', { p_job: job, p_holder: holder, p_ttl_seconds: ttl }),
    renew: (job, holder, ttl) => call(db, 'renew_job_lease', { p_job: job, p_holder: holder, p_ttl_seconds: ttl }),
    release: async (job, holder) => { await call(db, 'release_job_lease', { p_job: job, p_holder: holder }); },
  };
}

/** This process, as the logs and the lease table name it. */
export const INSTANCE = process.env.RENDER_INSTANCE_ID ?? process.env.HOSTNAME ?? 'local';

export type LeaseOutcome<T> = { ran: true; value: T; guarded: boolean } | { ran: false };

export interface WithLeaseOptions {
  api?: LeaseApi;
  ttlSeconds?: number;
  /** How often a running holder renews; a third of the lease by default. */
  renewMs?: number;
  instance?: string;
  log?: (line: string) => void;
}

/** Leases this process holds right now: released on shutdown so the next instance need not wait them out. */
const held = new Map<string, { job: string; holder: string; api: LeaseApi }>();
let warnedUnguarded = false;

/**
 * Run `work` holding `job`'s lease, or not at all when someone else holds it.
 * Each call is its own holder, so two overlapping calls in one process exclude
 * each other too.
 */
export async function withLease<T>(job: string, work: () => Promise<T>, options: WithLeaseOptions = {}): Promise<LeaseOutcome<T>> {
  const api = options.api ?? leasesInDb();
  const ttl = options.ttlSeconds ?? LEASE_TTL_SECONDS;
  const log = options.log ?? ((line: string) => console.warn(line));
  const holder = `${options.instance ?? INSTANCE}:${randomUUID()}`;

  let taken: boolean;
  try {
    taken = await api.take(job, holder, ttl);
  } catch (err) {
    // Said once per process, not once a minute.
    if (!warnedUnguarded) {
      warnedUnguarded = true;
      log(`[lease] ${job}: could not ask for the lease (${err instanceof Error ? err.message : String(err)}); running unguarded. Is migration 166 applied?`);
    }
    return { ran: true, value: await work(), guarded: false };
  }
  if (!taken) return { ran: false };

  held.set(holder, { job, holder, api });
  const timer = setInterval(() => {
    api.renew(job, holder, ttl).then(
      (kept) => { if (!kept) log(`[lease] ${job}: lease lost while still working (it expired and was taken)`); },
      () => { /* a missed renewal is retried on the next beat; the expiry is three beats away */ },
    );
  }, options.renewMs ?? Math.max(1000, Math.floor((ttl * 1000) / 3)));
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return { ran: true, value: await work(), guarded: true };
  } finally {
    clearInterval(timer);
    held.delete(holder);
    await api.release(job, holder).catch(() => { /* it expires on its own */ });
  }
}

/** How many leases this process holds (tests, and the shutdown log). */
export function heldLeases(): number {
  return held.size;
}

/** Shutdown: give back whatever is still held, so the new instance can start at once. Never throws. */
export async function releaseHeldLeases(): Promise<number> {
  const all = [...held.values()];
  held.clear();
  await Promise.all(all.map((l) => l.api.release(l.job, l.holder).catch(() => {})));
  return all.length;
}
