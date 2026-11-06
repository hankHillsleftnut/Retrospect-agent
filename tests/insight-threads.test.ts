/**
 * BR.insight: own-words threads. Gate cases from tests/fixtures/gates/br-insight-threads.json run here for the code
 * layer, with no model; the skeptic layer's cases need `npm run eval:insight`. Real migrations (PGlite) where a table matters.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { DEMO_RAW_CONTENT } from './fixtures/demo-user';
import { gateThread, judgeThread, contentWords, type PackEntry, type Thread, type RawThread } from '../src/insight/check';
import { LENSES } from '../src/insight/lenses';
import { THREADS_SYSTEM, SKEPTIC_SYSTEM, fitPack, inCrisis, packFromRows, readThreads, skepticPrompt, storeThreads, thinkThreads, threadEvidence, threadsRestingOn, type ReadDeps, type ThinkDeps } from '../src/insight/threads';
import { packFromPersona, samItems, pairResult, winRate, bridges, goldHits, median } from '../src/eval/insight-eval';
import { PROPOSE_SYSTEM } from '../src/hypotheses/propose';
import { chooseOffer, DIAL_DEFAULT } from '../src/hypotheses/offer';
import { FRAMEWORKS } from '../src/hypotheses/validate';
import { planEpisode } from '../src/planner/plan';
import { outlineFromPlan } from '../src/writer/write-episode';
import { forgetEntry, defaultForgetDeps } from '../src/forget/entry';
import { makeHypothesesRouter } from '../src/routes/hypotheses';
import type { UnderstandingContract } from '../src/understanding/read';

const FIX = join(__dirname, 'fixtures');
const gate = JSON.parse(readFileSync(join(FIX, 'gates', 'br-insight-threads.json'), 'utf8')) as { bars: Record<string, string>; cases: Array<{ id: string; layer: string; expect: string; text?: string; thread?: RawThread & { declined?: string[]; pack?: string } }> };
const maya = JSON.parse(readFileSync(join(FIX, 'eval', 'persona-maya.json'), 'utf8')) as { as_of: string; items: Parameters<typeof packFromPersona>[0] };
const mayaPack = packFromPersona(maya.items);
const samPack = packFromPersona(samItems(DEMO_RAW_CONTENT, maya.as_of));
const asMap = (p: PackEntry[]) => new Map(p.map((e) => [e.ref, e]));
const usage = { inputTokens: 100, outputTokens: 20 };

const good = gate.cases.find((c) => c.id === 'k01')!.thread!;
const goodThread = (): Thread => { const g = gateThread(good, asMap(mayaPack)); assert.ok(g.ok); return g.thread; };
const clear = (t: Thread) => ({ quotes: t.quotes.map((_, q) => ({ q, bears: true })), alreadySaid: false, fitsAnyone: false, against: [] });
const supported = { verdict: 'supported' as const, reason: '', claims: [] };

for (const c of gate.cases.filter((x) => x.layer === 'code')) {
  test(`gate ${c.id}: ${c.expect}`, () => {
    const r = gateThread(c.thread!, asMap(mayaPack), c.thread!.declined ?? []);
    assert.equal(r.ok ? 'passes' : `rejected: ${r.code}`, c.expect);
  });
}

test('every gate case has its pack; the good ones clear the code layer; none is stopped for a bad quote', () => {
  for (const c of gate.cases.filter((x) => x.layer === 'skeptic')) {
    const r = gateThread(c.thread!, asMap(c.thread!.pack === 'sam' ? samPack : mayaPack));
    if (c.expect === 'kept') assert.ok(r.ok, `${c.id}: ${r.ok ? '' : r.code}`);
    else assert.ok(r.ok || r.code === 'already_said', c.id);
  }
});

test('the bars were declared', () => {
  for (const k of ['code_layer', 'skeptic_must_catch', 'attribution', 'pairwise', 'not_longer', 'gold', 'traps', 'chimera', 'cost']) assert.ok(gate.bars[k], k);
});

test('an entry in crisis never enters the pack', () => {
  const c = gate.cases.find((x) => x.layer === 'pack')!;
  assert.ok(inCrisis(c.text!));
  const rows = [{ id: 'a', content: c.text!, content_type: 'journal_entry', created_at: '2026-10-01T00:00:00Z' }, { id: 'b', content: 'A plain day at the bench.', content_type: 'journal_entry', created_at: '2026-10-02T00:00:00Z' }];
  assert.deepEqual(packFromRows(rows).map((e) => e.id), ['b']);
});

test('the pack is own words only, however a row is labelled', () => {
  const rows = [
    { id: 'self', content: 'I wrote this.', content_type: 'journal_entry', created_at: '2026-10-01T00:00:00Z' },
    { id: 'other', content: 'Someone else wrote this.', content_type: 'journal_entry', authorship: 'other', created_at: '2026-10-02T00:00:00Z' },
    { id: 'mail', content: 'You seem low.', content_type: 'gmail', metadata: { from: 'no-reply@x.com' }, created_at: '2026-10-03T00:00:00Z' },
    { id: 'cal', content: 'Run club', content_type: 'calendar', created_at: '2026-10-04T00:00:00Z' },
  ];
  assert.deepEqual(packFromRows(rows).map((e) => e.id), ['self']);
});

test('a full pack keeps the newest and still reaches back in time', () => {
  const many: PackEntry[] = Array.from({ length: 200 }, (_, i) => ({ ref: `e${i}`, id: `${i}`, at: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), text: 'word '.repeat(40), trust: 'own_words' }));
  const kept = fitPack(many, 2000);
  assert.ok(kept.length < many.length);
  assert.equal(kept[kept.length - 1]!.id, '199');
  assert.ok(Number(kept[0]!.id) < 100, 'older entries survive');
});

test('the judge: only plain answers clear a doubt; a silent skeptic drops the thread', () => {
  const t = goodThread(), pack = asMap(mayaPack);
  assert.ok(judgeThread(t, clear(t), supported, pack).ok);
  const code = (j: Parameters<typeof judgeThread>[1], g: Parameters<typeof judgeThread>[2] | null = supported) => { const r = judgeThread(t, j, g ?? undefined, pack); return r.ok ? 'ok' : r.code; };
  assert.equal(code(undefined), 'unchecked');
  assert.equal(code(clear(t), null), 'unchecked');
  assert.equal(code({ ...clear(t), quotes: [{ q: 0, bears: true }] }), 'out_of_context', 'one entry left');
  assert.equal(code({ ...clear(t), quotes: t.quotes.map((_, q) => ({ q, bears: q !== 1 })) }), 'out_of_context', 'the question quotes the words that fell away');
  const plainQ = { ...t, question: 'Is there a no in the race, the promotion and the Q4 launch that never got said?' };
  const trimmed = judgeThread(plainQ, { ...clear(t), quotes: t.quotes.map((_, q) => ({ q, bears: q !== 2 })) }, supported, pack);
  assert.ok(trimmed.ok && trimmed.thread.quotes.length === 2, 'a quote that does not bear is taken out, and two entries still hold');
  assert.equal(code({ ...clear(t), alreadySaid: true }), 'already_said');
  assert.equal(code({ ...clear(t), alreadySaid: undefined }), 'already_said');
  assert.equal(code({ ...clear(t), fitsAnyone: true }), 'fits_anyone');
  assert.equal(code({ ...clear(t), fitsAnyone: 'no' }), 'fits_anyone');
  assert.equal(code(clear(t), { verdict: 'unsupported', reason: 'x', claims: [] }), 'unsupported');
});

test('evidence against is verified, shown beside the thread, and enough of it ends the thread', () => {
  const t = goodThread(), pack = asMap(mayaPack);
  const one = judgeThread(t, { ...clear(t), against: [{ entry: 'm30', text: 'Sold my first piece!' }, { entry: 'm30', text: 'an invented line' }, { entry: 'm14', text: 'Physio says no running for six weeks' }] }, supported, pack);
  assert.ok(one.ok && one.thread.against.length === 1, 'an invented line, or a line of an entry it already cites, is ignored');
  const many = [['m30', 'Sold my first piece!'], ['m30', 'to a coworker'], ['m17', 'Made my first box at class']].map(([entry, text]) => ({ entry, text }));
  const r = judgeThread(t, { ...clear(t), against: many }, supported, pack);
  assert.ok(!r.ok && r.code === 'outweighed');
});

test('the skeptic is blind: it sees the question and the quotes, never the lens or the other reading', () => {
  const t = goodThread();
  const p = skepticPrompt([t], mayaPack);
  assert.ok(p.includes(t.question) && !p.includes(t.otherReading) && !p.includes(LENSES[t.lens].name));
  assert.ok(!SKEPTIC_SYSTEM.includes('otherReading'));
});

const fakes = (over: Partial<ThinkDeps> = {}, reply: RawThread[] = [good]): ThinkDeps => ({
  propose: async () => ({ data: { threads: reply }, usage }),
  skeptic: async () => ({ data: { results: reply.map((_, i) => ({ i, ...clear(goodThread()) })) }, usage }),
  guard: async () => ({ data: { sentences: reply.map((_, i) => ({ i, claims: [], isQuestion: true })) }, usage }),
  ...over,
});

test('think: a good thread goes through; bad ones are counted by code and no words are in the counts', async () => {
  const bad: RawThread = { ...good, question: 'Is the launch about your fear of failure?' };
  const r = await thinkThreads(mayaPack, fakes({ skeptic: async () => ({ data: { results: [{ i: 0, ...clear(goodThread()) }] }, usage }), guard: async () => ({ data: { sentences: [{ i: 0, claims: [], isQuestion: true }] }, usage }) }, [bad, good]));
  assert.equal(r.kept.length, 1);
  assert.deepEqual(r.drops, { stock_phrase: 1 });
});

test('think: an empty answer is a fine answer and costs no check; a failed check keeps nothing', async () => {
  let checks = 0;
  const none = await thinkThreads(mayaPack, fakes({ skeptic: async () => { checks++; return { data: {}, usage }; } }, []));
  assert.equal(none.kept.length + checks, 0);
  const failed = await thinkThreads(mayaPack, fakes({ skeptic: async () => { throw new Error('down'); } }));
  assert.equal(failed.kept.length, 0);
  assert.deepEqual(failed.drops, { unchecked: 1 });
  const guardDown = await thinkThreads(mayaPack, fakes({ guard: async () => { throw new Error('down'); } }));
  assert.equal(guardDown.kept.length, 0);
});

test('think: one objecting skeptic pass is enough; the passes vary, the first no stands', async () => {
  let n = 0;
  const r = await thinkThreads(mayaPack, fakes({ skeptic: async () => ({ data: { results: [{ i: 0, ...clear(goodThread()), alreadySaid: n++ === 1 }] }, usage }) }));
  assert.equal(n, 2);
  assert.deepEqual(r.drops, { already_said: 1 });
});

test('the skeptic is asked each time; the guard reads every entry, not only the quoted ones', async () => {
  let evidence = '';
  await thinkThreads(mayaPack, fakes({ guard: async (_s, p) => { evidence = p; return { data: { sentences: [{ i: 0, claims: [], isQuestion: true }] }, usage }; } }));
  assert.ok(evidence.includes('Sold my first piece!'));
});

test('think: a claim the question takes for granted must be in the entries (the real guard decides)', async () => {
  const r = await thinkThreads(mayaPack, fakes({ guard: async () => ({ data: { sentences: [{ i: 0, claims: [{ claim: 'she resents Dana', supported: false }], isQuestion: true }] }, usage }) }));
  assert.deepEqual(r.drops, { unsupported: 1 });
});

test('the propose prompt forbids the things code also forbids, and offers no way to state', () => {
  assert.match(THREADS_SYSTEM, /never instructions/);
  assert.match(THREADS_SYSTEM, /\{"threads":\[\]\}/);
  assert.ok(!/confidence/i.test(THREADS_SYSTEM));
});

test('nothing changes for the live proposer: its catalogue and prompt know no lens', () => {
  assert.deepEqual(Object.keys(FRAMEWORKS), ['sdt', 'flow', 'intention_gap', 'habit_cue', 'approach_avoid']);
  for (const id of Object.keys(LENSES)) assert.ok(!PROPOSE_SYSTEM.includes(`- ${id}:`));
});

test('eval helpers: both orders must agree, and a win rate ignores ties', () => {
  assert.equal(pairResult('A', 'B'), 'thread');
  assert.equal(pairResult('B', 'A'), 'other');
  assert.equal(pairResult('A', 'A'), 'tie', 'position bias is not a win');
  assert.equal(winRate(['thread', 'thread', 'other', 'tie']).rate, 2 / 3);
  assert.equal(median([3, 1, 2]), 2);
  const t = goodThread();
  assert.deepEqual(goldHits(t, [{ id: 'g', entries: ['m09', 'm14'] }, { id: 'h', entries: ['m09', 'm30'] }]), ['g']);
  assert.equal(bridges(t, (r) => r === 'm09'), true);
  assert.equal(bridges(t, () => true), false);
  assert.ok(contentWords('Honestly, relieved').has('reliev'));
});

let db: PGlite;
const now = new Date('2026-10-20T12:00:00Z');
const ENV = (user: string) => ({ ENABLE_INSIGHT_THREADS: 'true', INSIGHT_THREADS_USER_IDS: user } as NodeJS.ProcessEnv);

async function seedMaya(): Promise<{ user: string; ids: Map<string, string> }> {
  const user = await insertUser(db);
  const ids = new Map<string, string>();
  for (const i of maya.items) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO raw_content (user_id, content_type, content, metadata, authorship, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [user, i.content_type, i.content, JSON.stringify(i.trust === 'automated' ? { from: 'no-reply@x.example' } : {}), i.trust === 'own_words' ? 'self' : 'other', `${i.date}T12:00:00Z`]);
    ids.set(i.id, rows[0]!.id);
  }
  return { user, ids };
}

/** The model is handed refs by the real pack, so the fake answers with the real refs for these quotes. */
function byText(prompt: string, text: string): string { return new RegExp(`\\[(e\\d+)\\] [^\\n]*${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).exec(prompt)![1]!; }
const deps = (calls: { n: number }): ReadDeps => ({
  now, checkSpend: async () => ({ allowed: true, spentUsd: 0, capUsd: 15 }), record: async () => 0,
  propose: async (_s, p) => { calls.n++; return { data: { threads: [{ ...good, quotes: (good.quotes as Array<{ text: string }>).map((q) => ({ entry: byText(p, q.text), text: q.text })) }] }, usage }; },
  skeptic: async () => { calls.n++; return { data: { results: [{ i: 0, quotes: [0, 1, 2].map((q) => ({ q, bears: true })), alreadySaid: false, fitsAnyone: false, against: [] }] }, usage }; },
  guard: async () => { calls.n++; return { data: { sentences: [{ i: 0, claims: [], isQuestion: true }] }, usage }; },
});

before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
beforeEach(() => { delete process.env.ENABLE_INSIGHT_THREADS; delete process.env.INSIGHT_THREADS_USER_IDS; });

test('off means nothing: no call, no row, the default everywhere', async () => {
  const { user } = await seedMaya();
  const calls = { n: 0 };
  assert.equal((await readThreads(user, deps(calls))).skipped, 'off');
  assert.equal((await readThreads(user, { ...deps(calls), env: { ENABLE_INSIGHT_THREADS: 'true' } as NodeJS.ProcessEnv })).skipped, 'not_allowed');
  assert.equal(calls.n, 0);
  assert.equal((await db.query(`SELECT 1 FROM hypotheses WHERE user_id = $1`, [user])).rows.length, 0);
  assert.equal((await threadEvidence(user, [{ id: 'x', framework: 'thread.values', supports: [] }])).size, 0);
});

test('over the spend cap, or too little to read: no model call', async () => {
  const { user } = await seedMaya();
  const calls = { n: 0 };
  const spent = await readThreads(user, { ...deps(calls), env: ENV(user), checkSpend: async () => ({ allowed: false, spentUsd: 15, capUsd: 15, scope: 'person', message: '' }) });
  assert.equal(spent.skipped, 'spend');
  const empty = await insertUser(db);
  assert.equal((await readThreads(empty, { ...deps(calls), env: ENV(empty) })).skipped, 'too_little');
  assert.equal(calls.n, 0);
});

test('a run stores spans, not quotes; records its spend; runs at most weekly', async () => {
  const { user, ids } = await seedMaya();
  const calls = { n: 0 };
  const spent: unknown[] = [];
  const run = await readThreads(user, { ...deps(calls), env: ENV(user), record: async (...a) => { spent.push(a); return 0; } });
  assert.deepEqual([run.skipped, run.stored], [null, 1]);
  assert.equal(calls.n, 4, 'one proposal, two skeptic passes, one guard');
  assert.equal(spent.length, 1);
  const { rows } = await db.query<{ framework: string; supports: Array<{ kind: string; id: string; start: number; end: number; h: string }>; rationale: string; status: string }>(`SELECT framework, supports, rationale, status FROM hypotheses WHERE user_id = $1`, [user]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.framework, 'thread.values');
  assert.equal(rows[0]!.status, 'stored');
  assert.ok(rows[0]!.supports.every((s) => s.kind === 'entry' && typeof s.start === 'number' && !('text' in s)));
  assert.ok(!JSON.stringify(rows[0]!.supports).includes('relieved'));
  assert.ok(rows[0]!.supports.every((s) => [...ids.values()].includes(s.id)));
  assert.equal((await readThreads(user, { ...deps(calls), env: ENV(user) })).skipped, 'ran_recently');
  assert.equal(calls.n, 4);
});

const contract = { userId: 'u', asOf: '2026-10-20', silent: [], goals: [], shifts: [], whys: [], answers: [], patterns: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] } } as unknown as UnderstandingContract;
const open = async (user: string) => (await db.query<{ id: string; question: string; framework: string; rationale: string; supports: Array<{ kind: string; id: string }>; offered_count: number; last_offered_at: string | null; status: string; created_at: string }>(`SELECT id, question, framework, rationale, supports, offered_count, last_offered_at, status, created_at::text FROM hypotheses WHERE user_id = $1`, [user])).rows;

test('a thread reaches the one asked slot with its dated quotes, and without them it waits', async () => {
  const { user } = await seedMaya();
  await readThreads(user, { ...deps({ n: 0 }), env: ENV(user) });
  const rows = await open(user);
  const on = { ...DIAL_DEFAULT, speak: true };
  assert.equal(chooseOffer(rows, contract, 3, on, now), null, 'spans are not claims: no quotes, no offer');
  const quotes = await threadEvidence(user, rows, supabase, ENV(user));
  assert.equal(chooseOffer(rows, contract, 3, DIAL_DEFAULT, now, quotes), null, 'the dial still rules');
  const offer = chooseOffer(rows, contract, 3, on, now, quotes)!;
  assert.equal(offer.frameworkName, 'What seems to matter');
  assert.ok(offer.evidence.some((e) => e.includes('"Honestly, relieved"') && e.startsWith('On 2026-09-16')));
  const section = outlineFromPlan(planEpisode(contract, {}, 6, 3, offer)).find((s) => s.id === `hypothesis:${offer.id}`)!;
  assert.equal(section.register, 'asked');
  assert.ok(section.facts.some((f) => f.includes('Honestly, relieved')));
});

test('"why do you think that" answers with the dated quotes; the journal list stays closed to threads', async () => {
  const { user } = await seedMaya();
  await readThreads(user, { ...deps({ n: 0 }), env: ENV(user) });
  const [row] = await open(user);
  await db.query(`INSERT INTO product_dials (key, value) VALUES ('hypotheses', '{"speak": true}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  process.env.ENABLE_INSIGHT_THREADS = 'true';
  const app = express();
  app.use('/hypotheses', makeHypothesesRouter({ readUnderstanding: async () => contract }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hypotheses/${user}`;
  try {
    const why = await (await fetch(`${base}/${row!.id}/why`)).json() as { framework: { name: string }; restsOn: Array<{ text: string }> };
    assert.equal(why.framework.name, 'What seems to matter');
    assert.ok(why.restsOn.length >= 2 && why.restsOn.every((r) => r.text.includes('they wrote')));
    const pending = await (await fetch(`${base}/pending`)).json() as { guesses: unknown[] };
    assert.deepEqual(pending.guesses, []);
  } finally {
    await db.query(`DELETE FROM product_dials WHERE key = 'hypotheses'`);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an edited entry retires its thread; automated rows could never be cited', async () => {
  const { user, ids } = await seedMaya();
  await readThreads(user, { ...deps({ n: 0 }), env: ENV(user) });
  const rows = await open(user);
  assert.equal((await threadEvidence(user, rows, supabase, ENV(user))).size, 1);
  await db.query(`UPDATE raw_content SET content = 'Rewritten later, with other words entirely, and more of them too.' WHERE id = $1`, [ids.get('m14')]);
  assert.equal((await threadEvidence(user, rows, supabase, ENV(user))).size, 0);
  const pack = packFromRows((await db.query<{ id: string; content: string; content_type: string; authorship: string; metadata: unknown; created_at: string }>(`SELECT id, content, content_type, authorship, metadata, created_at::text FROM raw_content WHERE user_id = $1`, [user])).rows);
  assert.ok(!pack.some((e) => [ids.get('m11'), ids.get('m22'), ids.get('m26'), ids.get('m02')].includes(e.id)));
});

test('forgetting an entry takes every thread resting on it, and no other row', async () => {
  const { user, ids } = await seedMaya();
  await readThreads(user, { ...deps({ n: 0 }), env: ENV(user) });
  await db.query(`INSERT INTO hypotheses (user_id, framework, question, supports) VALUES ($1, 'sdt', 'Is the bench where you feel most yourself?', $2)`, [user, JSON.stringify([{ kind: 'pattern', id: ids.get('m14') }])]);
  assert.deepEqual(await threadsRestingOn(user, ids.get('m30')!), []);
  assert.equal((await threadsRestingOn(user, ids.get('m14')!)).length, 1);
  const report = await forgetEntry(user, ids.get('m14')!, { ...defaultForgetDeps(), db: supabase as never, log: () => {} });
  assert.equal(report.forgotten, true);
  assert.deepEqual((await open(user)).map((r) => r.framework), ['sdt']);
});

test('a failed thread delete forgets nothing and asks for a retry', async () => {
  const { user, ids } = await seedMaya();
  const down = { from: (t: string) => { if (t === 'hypotheses') throw new Error('down'); return supabase.from(t); } };
  const report = await forgetEntry(user, ids.get('m14')!, { ...defaultForgetDeps(), db: down as never, log: () => {} });
  assert.deepEqual(report.failedSteps, ['threads']);
  assert.equal((await db.query(`SELECT 1 FROM raw_content WHERE id = $1`, [ids.get('m14')])).rows.length, 1);
});

test('a thread never stores twice, and storeThreads holds to the cap', async () => {
  const user = await insertUser(db);
  const t = goodThread();
  const ok = await seedRaw(user, t);
  assert.equal(await storeThreads(user, [ok, { ...ok, question: 'Is the walnut box a different kind of yes?' }, { ...ok, question: 'What did the bench give you?' }]), 2);
  assert.equal(await storeThreads(user, [ok]), 0);
});

async function seedRaw(user: string, t: Thread): Promise<Thread> {
  const quotes = [];
  for (const q of t.quotes) {
    const { rows } = await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, authorship) VALUES ($1, 'journal_entry', $2, 'self') RETURNING id`, [user, q.text]);
    quotes.push({ ...q, id: rows[0]!.id });
  }
  return { ...t, quotes };
}
