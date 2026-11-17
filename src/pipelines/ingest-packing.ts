/**
 * How one ingest run is cut into model calls, and how many run at once
 * (F341, B08; 16 November 2026).
 *
 * The first real onboarding read 150 mails as 150 calls, one after another,
 * about four seconds each: ten minutes before anything else could start, and
 * the first episode took eighteen. One entry per call was chosen on 18 October
 * because fifteen entries in a call ran the reply past its limit. Both ends
 * were wrong. The fix is a budget on what goes IN, set from what is already
 * measured safe coming OUT:
 *
 *   - One call may hold as much text as one long entry's section already does
 *     (EXTRACTION_SECTION_CHARS, about 3,000 tokens). A full pack therefore
 *     asks for no bigger a reply than a single long journal entry, which the
 *     test bank has run since October.
 *   - A person's own words (journal, voice, onboarding answers) are still read
 *     one entry per call, exactly as measured, and they go FIRST: the first
 *     episode stands on them, not on the inbox.
 *   - A pack whose reply still comes back cut off is halved and tried again,
 *     the same answer the old path had for "too large".
 *   - Calls run a few at a time (INGEST_CONCURRENCY, default 4). Writes stay
 *     one at a time, so two calls can never create the same person twice.
 */

import { envInt } from '../services/token-budget';
import { trustForRow } from '../brain/trust';
import type { DbRawContent } from '../types';

/** Tokens of entry text one facts call may hold (about one long entry's section). */
export const FACTS_PACK_TOKENS = envInt('INGEST_PACK_TOKENS', 3_000);
/** Never more entries than this in one call, however short they are. */
export const FACTS_PACK_MAX_ENTRIES = envInt('INGEST_PACK_MAX_ENTRIES', 12);
/** Model calls in flight at once in one ingest run. */
export const INGEST_CONCURRENCY = envInt('INGEST_CONCURRENCY', 4);

/** The person's own words: read alone, and before anything else. */
export function isOwnWords(rc: DbRawContent): boolean {
  try {
    return trustForRow(rc as Parameters<typeof trustForRow>[0]) === 'own_words';
  } catch {
    return false;
  }
}

/** Onboarding answers first, then the rest of their own words, then everything else; order kept within each. */
export function ownWordsFirst(entries: DbRawContent[]): DbRawContent[] {
  const rank = (rc: DbRawContent) => (rc.content_type === 'onboarding_profile' || rc.content_type === 'onboarding_answer' ? 0 : isOwnWords(rc) ? 1 : 2);
  return entries.map((rc, i) => ({ rc, i, r: rank(rc) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.rc);
}

/**
 * The calls a facts-mode run makes. Pure.
 *
 * `alone(entry)` is true for an entry that must have a call to itself: the
 * person's own words, and anything long enough to be read in sections.
 */
export function packForFacts(
  entries: DbRawContent[],
  options: { tokens: (rc: DbRawContent) => number; alone: (rc: DbRawContent) => boolean; budgetTokens?: number; maxEntries?: number },
): DbRawContent[][] {
  const budget = Math.max(1, options.budgetTokens ?? FACTS_PACK_TOKENS);
  const maxEntries = Math.max(1, options.maxEntries ?? FACTS_PACK_MAX_ENTRIES);
  const packs: DbRawContent[][] = [];
  let current: DbRawContent[] = [];
  let currentTokens = 0;
  const close = () => {
    if (current.length > 0) packs.push(current);
    current = [];
    currentTokens = 0;
  };
  for (const entry of entries) {
    if (options.alone(entry)) {
      // Kept in arrival order relative to the pack being filled.
      close();
      packs.push([entry]);
      continue;
    }
    const size = options.tokens(entry);
    if (current.length > 0 && (currentTokens + size > budget || current.length >= maxEntries)) close();
    current.push(entry);
    currentTokens += size;
  }
  close();
  return packs;
}

/**
 * Work a queue a few items at a time. A worker may put more work on the queue
 * (a pack split in two). The first failure stops new work being taken; work
 * already in flight is allowed to finish, then that failure is thrown.
 */
export async function runPool<T>(queue: T[], concurrency: number, work: (item: T, queue: T[]) => Promise<void>): Promise<void> {
  let failed = false;
  let failure: unknown;
  let inFlight = 0;
  await new Promise<void>((resolve) => {
    const next = () => {
      while (!failed && inFlight < Math.max(1, concurrency) && queue.length > 0) {
        const item = queue.shift()!;
        inFlight += 1;
        work(item, queue).then(
          () => {},
          (err) => { if (!failed) { failed = true; failure = err; } },
        ).finally(() => {
          inFlight -= 1;
          next();
        });
      }
      if (inFlight === 0 && (failed || queue.length === 0)) resolve();
    };
    next();
  });
  if (failed) throw failure;
}

/** Run one thing at a time, in the order asked. */
export function serial(): <R>(fn: () => Promise<R>) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve();
  return <R>(fn: () => Promise<R>) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

/** Tries one pack gets when the provider says "slow down" or "overloaded", before the read fails. */
export const RATE_LIMIT_TRIES = envInt('INGEST_RATE_LIMIT_TRIES', 5);
/** The first wait; doubled each time, never past RATE_LIMIT_MAX_WAIT_MS. A retry-after from the provider wins. */
export const RATE_LIMIT_BASE_MS = 2_000;
export const RATE_LIMIT_MAX_WAIT_MS = 60_000;

/** "Slow down" (429) or "overloaded" (529, 503): worth waiting for. Never "too large", which waiting cannot fix. */
export function isRateLimited(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; status?: unknown; message?: unknown };
  if (e.name === 'RequestTooLargeError') return false;
  if (e.status === 429 && /request too large|reduce the length|maximum context length/i.test(String(e.message ?? ''))) return false;
  return e.status === 429 || e.status === 529 || e.status === 503 || e.name === 'RateLimitError' || /overloaded_error|rate_limit_error/i.test(String(e.message ?? ''));
}

/** The provider's retry-after, in ms, when it sent one (seconds, or `retry-after-ms`). */
export function retryAfterMs(err: unknown): number | null {
  const h = (err as { headers?: unknown } | null)?.headers;
  if (!h || typeof h !== 'object') return null;
  const get = (k: string): unknown => (typeof (h as { get?: unknown }).get === 'function' ? (h as { get: (k: string) => unknown }).get(k) : (h as Record<string, unknown>)[k]);
  const ms = Number(get('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return ms;
  const s = Number(get('retry-after'));
  return Number.isFinite(s) && s > 0 ? s * 1000 : null;
}

/**
 * One pack's model call, tried again when the provider is rate-limiting or overloaded (PR #173
 * thread): with four calls at once a single 429 used to end the whole read and hand every entry
 * back. Now only that pack waits (the provider's retry-after, else 2 s doubling, at most a minute)
 * while the others carry on; the read fails only after RATE_LIMIT_TRIES. Any other error is thrown at once.
 */
export async function withRateLimitRetry<R>(call: () => Promise<R>, options: { tries?: number; baseMs?: number; sleep?: (ms: number) => Promise<void>; onWait?: (attempt: number, waitMs: number) => void } = {}): Promise<R> {
  const tries = Math.max(1, options.tries ?? RATE_LIMIT_TRIES);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (!isRateLimited(err) || attempt >= tries) throw err;
      const wait = Math.min(RATE_LIMIT_MAX_WAIT_MS, retryAfterMs(err) ?? (options.baseMs ?? RATE_LIMIT_BASE_MS) * 2 ** (attempt - 1));
      options.onWait?.(attempt, wait);
      await sleep(wait);
    }
  }
}
