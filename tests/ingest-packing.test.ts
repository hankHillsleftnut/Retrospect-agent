import test from 'node:test';
import assert from 'node:assert/strict';
import { packForFacts, ownWordsFirst, isOwnWords, runPool, serial, withRateLimitRetry, isRateLimited, retryAfterMs } from '../src/pipelines/ingest-packing';
import { splitBatch, chargeUnreadReply } from '../src/pipelines/ingest';
import { JsonReplyError } from '../src/services/anthropic';
import { Trace, costLines } from '../src/pipelines/trace';
import type { DbRawContent } from '../src/types';

/**
 * F341 / B08 (16 Nov 2026): the first real onboarding read 150 mails as 150
 * calls in a row (`content=150 batches=150`), about 4 s each, and the first
 * episode took 18 minutes. These hold the fix: short entries share a call up
 * to a budget, the person's own words go first and alone, calls run a few at
 * a time, and writes stay one at a time.
 */

const row = (id: string, content_type: string, chars: number, extra: Partial<DbRawContent> = {}): DbRawContent => ({
  id, user_id: 'u', content_type, content: 'x'.repeat(chars), created_at: '2026-11-16T14:20:00Z', metadata: {}, ...extra,
} as unknown as DbRawContent);

/** The founder's first sync, in shape: 150 mails of 300 to 2,400 characters. Deterministic. */
export function firstSyncFixture(): DbRawContent[] {
  return Array.from({ length: 150 }, (_, i) => row(`mail-${i}`, 'gmail', 300 + ((i * 37) % 22) * 100, { metadata: { labels: ['INBOX'], from: 'Someone <someone@example.com>' } } as Partial<DbRawContent>));
}

const tokens = (rc: DbRawContent) => Math.ceil(rc.content.length / 4);
const alone = (rc: DbRawContent) => isOwnWords(rc) || rc.content.length > 12_000;

test('150 short mails are no longer 150 calls: packs fill the budget', () => {
  const packs = packForFacts(firstSyncFixture(), { tokens, alone, budgetTokens: 3_000, maxEntries: 12 });
  assert.ok(packs.length <= 25, `expected at most 25 calls for 150 mails, got ${packs.length}`);
  assert.equal(packs.flat().length, 150);
  assert.equal(new Set(packs.flat().map((r) => r.id)).size, 150, 'every entry is read exactly once');
  for (const p of packs) {
    assert.ok(p.length <= 12, 'never more than the entry cap');
    if (p.length > 1) assert.ok(p.reduce((n, r) => n + tokens(r), 0) <= 3_000, 'a shared call stays inside the budget');
  }
  // Most of the budget is used: the average shared call is over half full.
  const fill = packs.reduce((n, p) => n + p.reduce((m, r) => m + tokens(r), 0), 0) / (packs.length * 3_000);
  assert.ok(fill > 0.5, `packs are ${Math.round(fill * 100)}% full`);
});

test('own words are read alone and first; onboarding answers before everything', () => {
  const rows = [
    row('mail-1', 'gmail', 400, { metadata: { labels: ['INBOX'] } } as Partial<DbRawContent>),
    row('journal-1', 'journal_entry', 400),
    row('mail-2', 'gmail', 400, { metadata: { labels: ['INBOX'] } } as Partial<DbRawContent>),
    row('profile', 'onboarding_profile', 900),
  ];
  const ordered = ownWordsFirst(rows);
  assert.deepEqual(ordered.map((r) => r.id), ['profile', 'journal-1', 'mail-1', 'mail-2']);
  const packs = packForFacts(ordered, { tokens, alone, budgetTokens: 3_000 });
  assert.deepEqual(packs.map((p) => p.map((r) => r.id)), [['profile'], ['journal-1'], ['mail-1', 'mail-2']]);
});

test('a long entry is never packed with others (it is read in sections by itself)', () => {
  const packs = packForFacts([row('a', 'gmail', 500), row('long', 'gmail', 20_000), row('b', 'gmail', 500)], { tokens, alone, budgetTokens: 3_000 });
  assert.deepEqual(packs.map((p) => p.map((r) => r.id)), [['a'], ['long'], ['b']]);
});

test('one entry over the budget still gets a call', () => {
  const packs = packForFacts([row('a', 'gmail', 11_000), row('b', 'gmail', 11_000)], { tokens, alone, budgetTokens: 1_000 });
  assert.equal(packs.length, 2);
});

test('the pool never runs more than its limit at once, and finishes everything', async () => {
  let inFlight = 0, peak = 0;
  const done: number[] = [];
  await runPool(Array.from({ length: 23 }, (_, i) => i), 4, async (n) => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight -= 1; done.push(n);
  });
  assert.equal(peak, 4);
  assert.equal(done.length, 23);
});

test('a split puts both halves back on the queue and they are worked', async () => {
  const seen: string[][] = [];
  await runPool([['a', 'b', 'c', 'd']], 2, async (batch, queue) => {
    if (batch.length > 1) { queue.unshift(...splitBatch(batch)); return; }
    seen.push(batch);
  });
  assert.deepEqual(seen.flat().sort(), ['a', 'b', 'c', 'd']);
});

test('a failure stops new work, lets work in flight finish, and is thrown', async () => {
  const finished: number[] = [];
  await assert.rejects(runPool([1, 2, 3, 4, 5, 6, 7, 8], 2, async (n) => {
    if (n === 2) throw new Error('boom');
    await new Promise((r) => setTimeout(r, 5));
    finished.push(n);
  }), /boom/);
  assert.ok(finished.includes(1), 'the call already in flight finished');
  assert.ok(finished.length < 7, 'no new work was taken after the failure');
});

test('writes go one at a time, in order, even when one fails', async () => {
  const one = serial();
  const order: string[] = [];
  let busy = false;
  const job = (name: string, fail = false) => one(async () => {
    assert.equal(busy, false, 'two writes at once');
    busy = true; await new Promise((r) => setTimeout(r, 2)); busy = false;
    order.push(name);
    if (fail) throw new Error(name);
  });
  const results = await Promise.allSettled([job('a'), job('b', true), job('c')]);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
});

/**
 * Before / after on the first-sync fixture with a stand-in for the model: a
 * call costs a fixed 1.5 s plus 2.5 s per entry in it (so a pack is NOT
 * assumed to be free: reading ten mails in one call costs ten mails of
 * writing). Time is simulated at 1 ms per second. The numbers printed here are
 * the ones in pipeline/state/workers-16nov/w3.md.
 */
test('first sync, simulated: one-per-call in a row against packed and four at a time', async () => {
  const fixture = firstSyncFixture();
  const callSeconds = (n: number) => 1.5 + 2.5 * n;
  const simulate = async (batches: DbRawContent[][], concurrency: number) => {
    let clock = 0;
    const lanes = Array.from({ length: concurrency }, () => 0);
    // Deterministic: each call goes to the lane that frees up first.
    for (const b of batches) {
      const lane = lanes.indexOf(Math.min(...lanes));
      lanes[lane]! += callSeconds(b.length);
    }
    clock = Math.max(...lanes);
    return { calls: batches.length, seconds: Math.round(clock) };
  };
  const before = await simulate(fixture.map((r) => [r]), 1);
  const after = await simulate(packForFacts(fixture, { tokens, alone, budgetTokens: 3_000, maxEntries: 12 }), 4);
  console.log(`[F341 fixture] before: ${before.calls} calls, ${before.seconds}s; after: ${after.calls} calls, ${after.seconds}s`);
  assert.equal(before.calls, 150);
  assert.equal(before.seconds, 600);
  assert.ok(after.seconds <= before.seconds / 4, `after ${after.seconds}s should be at most a quarter of ${before.seconds}s`);
});

test('#173 finding 3: a cut-off reply that makes a pack split is still charged to the run', () => {
  const trace = Trace.memoryOnly();
  assert.equal(chargeUnreadReply(trace, new JsonReplyError({ inputTokens: 3_000, outputTokens: 16_000 }, 60_000), 'claude-sonnet-5-5'), true);
  assert.equal(chargeUnreadReply(trace, new JsonReplyError({ inputTokens: 1_500, outputTokens: 16_000 }, 60_000), 'claude-sonnet-5-5'), true);
  assert.equal(chargeUnreadReply(trace, new Error('something else'), 'claude-sonnet-5-5'), false);
  const cost = trace.snapshot().cost_breakdown;
  assert.equal(cost.anthropic_tokens_input, 4_500);
  assert.equal(cost.anthropic_tokens_output, 32_000);
  assert.ok(costLines(cost).some((l) => l.usd > 0), 'and it is priced, so the cap counts it');
});

// ── PR #173 thread: one 429 with four calls in flight must not end the whole read ──

const limited = (status = 429, headers: Record<string, string> = {}) => Object.assign(new Error(`${status} rate_limit_error`), { status, headers });

test('#173: a rate-limited pack waits and is tried again; the other packs keep going and the read finishes', async () => {
  const waits: number[] = [];
  const attempts = new Map<number, number>();
  const done: number[] = [];
  await runPool([1, 2, 3, 4, 5, 6], 4, async (n) => {
    await withRateLimitRetry(async () => {
      const k = (attempts.get(n) ?? 0) + 1; attempts.set(n, k);
      if (n === 2 && k <= 2) throw limited(429);
      if (n === 5 && k === 1) throw limited(529);
    }, { sleep: async (ms) => { waits.push(ms); } });
    done.push(n);
  });
  assert.deepEqual([...done].sort(), [1, 2, 3, 4, 5, 6]);
  assert.equal(attempts.get(2), 3);
  assert.deepEqual([...waits].sort((a, b) => a - b), [2_000, 2_000, 4_000], 'back-off doubles per pack');
});

test('#173: retry-after is respected; the read fails only after the last try; other errors are not retried', async () => {
  const waits: number[] = [];
  let calls = 0;
  await assert.rejects(withRateLimitRetry(async () => { calls += 1; throw limited(429, { 'retry-after': '7' }); }, { tries: 3, sleep: async (ms) => { waits.push(ms); } }), /429/);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [7_000, 7_000]);
  assert.equal(retryAfterMs(limited(429, { 'retry-after-ms': '1500' })), 1_500);
  assert.equal(retryAfterMs({ headers: new Headers({ 'retry-after': '3' }) }), 3_000);
  waits.length = 0;
  await assert.rejects(withRateLimitRetry(async () => { throw limited(429, { 'retry-after': '9999' }); }, { tries: 2, sleep: async (ms) => { waits.push(ms); } }));
  assert.deepEqual(waits, [60_000], 'never more than a minute');
  calls = 0;
  await assert.rejects(withRateLimitRetry(async () => { calls += 1; throw new Error('bad json'); }, { sleep: async () => undefined }), /bad json/);
  assert.equal(calls, 1);
  assert.equal(isRateLimited(Object.assign(new Error('Request too large for model'), { status: 429 })), false, 'too large is split, not waited on');
  assert.equal(isRateLimited(Object.assign(new Error('x'), { name: 'RequestTooLargeError' })), false);
  assert.equal(isRateLimited(limited(503)), true);
});
