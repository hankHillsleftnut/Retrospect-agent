/**
 * Q3 (B95): the first pass runs minutes after the last onboarding answer, before Gmail and Calendar are read,
 * and it ran once per person. It now runs once more, after the first Google sync has settled, once per
 * person. No network: the first pass and the spend gate are injected fakes. Real SQL through PGlite.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeFirstPassRerunStep, firstPassRerunPending, runOnboardingPipeline, FIRST_PASS_RERUN, FIRST_PASS_TRY, RERUN_DOMAINS,
} from '../src/jobs/onboarding-pipeline';
import { QUIET_MS, type AdvanceDeps, type OnboardingFacts } from '../src/onboarding/pipeline';
import { usageLines } from '../src/pipelines/spend-ledger';
import { supabase } from '../src/db/supabase';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  await db.exec(`ALTER TABLE users ADD COLUMN IF NOT EXISTS access TEXT DEFAULT 'member';`);
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const NOW = new Date('2026-11-16T22:30:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;
/** The first pass started 20 minutes ago and left its mark a minute later. */
const FIRST_STARTED = ago(20 * MIN), FIRST_DONE = ago(19 * MIN);

async function connect(user: string, provider: string, lastSuccessAt: string | null, status = 'connected') {
  const { id } = (await db.query<{ id: string }>(`INSERT INTO integration_connections (user_id, provider_id, collection_mode, status) VALUES ($1, $2, 'oauth_api', $3) RETURNING id`, [user, provider, status])).rows[0]!;
  await db.query(`INSERT INTO integration_sync_states (connection_id, last_success_at) VALUES ($1, $2)`, [id, lastSuccessAt]);
  return id;
}
const arrive = (user: string, type: string, at: string, status = 'completed') =>
  db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, $2, 'x', $3, $4)`, [user, type, status, at]);

/** A person whose first pass has run; Gmail and Calendar are connected and (by default) have synced since. */
async function person(opts: { firstPass?: boolean; synced?: boolean } = {}) {
  const user = await insertUser(db);
  if (opts.firstPass !== false) {
    await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model, at) VALUES ($1, $2, 0, NULL, $3), ($1, 'first_pass', 0.21, 'claude-sonnet-5-5', $4)`, [user, FIRST_PASS_TRY, FIRST_STARTED, FIRST_DONE]);
  }
  const gmail = await connect(user, 'gmail', opts.synced === false ? null : ago(10 * MIN));
  await connect(user, 'google_calendar', ago(18 * MIN));
  await arrive(user, 'onboarding_profile', ago(25 * MIN));
  if (opts.synced !== false) await arrive(user, 'gmail', ago(10 * MIN));
  return { user, gmail };
}

function harness(opts: { allowed?: boolean; ambient?: boolean; fail?: boolean; now?: Date } = {}) {
  const calls = { run: 0, spend: 0 };
  const step = makeFirstPassRerunStep({
    db: supabase,
    now: () => opts.now ?? NOW,
    ambientOn: async () => opts.ambient !== false,
    checkSpend: async () => { calls.spend += 1; return { allowed: opts.allowed !== false, message: 'over' }; },
    run: async () => {
      calls.run += 1;
      if (opts.fail) throw new Error('provider said their words back');
      return { poolSize: 40, cost: usageLines([{ model: 'claude-sonnet-5-5', usage: { inputTokens: 90_000, outputTokens: 4_000 } }]) };
    },
  });
  return { step, calls };
}
const ledger = async (user: string, kind: string) => (await db.query<{ model: string | null; usd: string }>(`SELECT model, usd::text FROM spend_ledger WHERE user_id = $1 AND kind = $2 ORDER BY at`, [user, kind])).rows;

test('Q3: once the first Google sync has settled, the first pass runs again, once, and its cost is recorded', async () => {
  const { user } = await person();
  const h = harness();
  assert.equal(await h.step(user), 'ran');
  assert.equal(h.calls.run, 1);
  assert.deepEqual((await ledger(user, FIRST_PASS_RERUN)).map((r) => r.model), ['ran']);
  const cost = await ledger(user, 'first_pass');
  assert.equal(cost.length, 2, 'the first pass and its re-run are both on the ledger, so both count against the cap');
  assert.ok(Number(cost[1]!.usd) > 0);

  // Every tick after that, a later sync, tomorrow: never again.
  await arrive(user, 'gmail', ago(5 * MIN));
  for (const now of [NOW, new Date(NOW.getTime() + 6 * 3600e3), new Date(NOW.getTime() + 48 * 3600e3)]) {
    const again = harness({ now });
    assert.equal(await again.step(user), null);
    assert.equal(again.calls.run + again.calls.spend, 0);
  }
  assert.equal((await ledger(user, FIRST_PASS_RERUN)).length, 1);
});

test('Q3: it waits while the sync is not settled: a source never synced, a sync job running, mail still being read, mail just in', async () => {
  const neverSynced = await person({ synced: false });
  const h = harness();
  assert.equal(await h.step(neverSynced.user), null, 'Gmail has not finished its first sync');

  const jobRunning = await person();
  await db.query(`INSERT INTO integration_jobs (user_id, connection_id, job_type, status) VALUES ($1, $2, 'initial_backfill', 'running')`, [jobRunning.user, jobRunning.gmail]);
  assert.equal(await h.step(jobRunning.user), null, 'the Gmail backfill is still going');

  const stillReading = await person();
  await arrive(stillReading.user, 'gmail', ago(8 * MIN), 'pending');
  assert.equal(await h.step(stillReading.user), null, 'mail has arrived but has not been read into facts yet');

  const justIn = await person();
  await arrive(justIn.user, 'calendar', ago(QUIET_MS - 1000));
  assert.equal(await h.step(justIn.user), null, 'something arrived less than the quiet time ago');

  assert.equal(h.calls.run, 0);
  for (const p of [neverSynced, jobRunning, stillReading, justIn]) assert.equal((await ledger(p.user, FIRST_PASS_RERUN)).length, 0, 'waiting leaves no mark');

  // The same people, once it settles: each gets their one re-run.
  await db.query(`UPDATE integration_sync_states SET last_success_at = $2 WHERE connection_id = $1`, [neverSynced.gmail, ago(4 * MIN)]);
  await arrive(neverSynced.user, 'gmail', ago(4 * MIN));
  await db.query(`UPDATE integration_jobs SET status = 'completed' WHERE user_id = $1`, [jobRunning.user]);
  await db.query(`UPDATE raw_content SET processing_status = 'completed' WHERE user_id = $1`, [stillReading.user]);
  for (const p of [neverSynced, jobRunning, stillReading]) assert.equal(await h.step(p.user), 'ran');
  assert.equal(await harness({ now: new Date(NOW.getTime() + QUIET_MS) }).step(justIn.user), 'ran');
});

test('Q3: a daily self-test job (reconcile) is not a sync and is not waited for', async () => {
  const p = await person();
  await db.query(`INSERT INTO integration_jobs (user_id, connection_id, job_type, status) VALUES ($1, $2, 'reconcile', 'queued')`, [p.user, p.gmail]);
  assert.equal(await harness().step(p.user), 'ran');
});

test('Q3: never before the first pass has run, and never for someone with no connected Google source', async () => {
  const noFirstPass = await person({ firstPass: false });
  const h = harness();
  assert.equal(await h.step(noFirstPass.user), null);

  const noGoogle = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, at) VALUES ($1, 'first_pass', 0, $2)`, [noGoogle, FIRST_DONE]);
  await connect(noGoogle, 'spotify', ago(10 * MIN));
  await connect(noGoogle, 'gmail', ago(10 * MIN), 'disconnected');
  assert.equal(await h.step(noGoogle), null);
  assert.equal(h.calls.run + h.calls.spend, 0);
  assert.deepEqual([...(await firstPassRerunPending([noFirstPass.user, noGoogle]))], [noFirstPass.user], 'only people with a connected Google source are looked at each tick');
});

test('Q3: if Google had already been read when the first pass started, there is nothing to add: marked, no model call', async () => {
  const user = await insertUser(db);
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, at) VALUES ($1, $2, 0, $3), ($1, 'first_pass', 0.2, $4)`, [user, FIRST_PASS_TRY, FIRST_STARTED, FIRST_DONE]);
  await connect(user, 'gmail', ago(30 * MIN));
  await arrive(user, 'gmail', ago(30 * MIN));
  // Their own entry after the pass is not Google material.
  await arrive(user, 'journal_entry', ago(5 * MIN));
  const h = harness();
  assert.equal(await h.step(user), 'not_needed');
  assert.equal(h.calls.run + h.calls.spend, 0);
  assert.deepEqual((await ledger(user, FIRST_PASS_RERUN)).map((r) => r.model), ['not_needed']);
  assert.equal(await h.step(user), null);
});

test('Q3: the spend cap and the ambient switch are kept: refused, it waits unmarked and runs once allowed', async () => {
  const capped = await person();
  const over = harness({ allowed: false });
  assert.equal(await over.step(capped.user), null);
  assert.equal(over.calls.run, 0);
  assert.equal((await ledger(capped.user, FIRST_PASS_RERUN)).length, 0);
  assert.equal(await harness().step(capped.user), 'ran');

  const off = await person();
  const ambientOff = harness({ ambient: false });
  assert.equal(await ambientOff.step(off.user), null);
  assert.equal(ambientOff.calls.run + ambientOff.calls.spend, 0, 'ambient off: connected data is not read, so no re-run and no spend check');
});

test('Q3: a re-run that fails is not tried again (one re-run, whatever happens), and logs no words', async () => {
  const { user } = await person();
  const lines: string[] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    assert.equal(await harness({ fail: true }).step(user), 'ran');
  } finally { console.error = realError; }
  assert.ok(lines.some((l) => l.includes('not tried again')));
  assert.ok(!lines.some((l) => l.includes('their words')), 'a provider error can carry the person\'s words');
  const again = harness();
  assert.equal(await again.step(user), null);
  assert.equal(again.calls.run, 0);
});

test('Q3: fail closed: if the mark cannot be written the pass does not run; if anything cannot be read it waits', async () => {
  const { user } = await person();
  const h = { run: 0 };
  const unwritable = new Proxy(supabase, { get: (t, k) => (k === 'from' ? (name: string) => {
    const q = t.from(name);
    return name === 'spend_ledger' ? Object.assign(q, { insert: async () => ({ error: { code: '42501' } }) }) : q;
  } : Reflect.get(t, k)) });
  const step = makeFirstPassRerunStep({ db: unwritable, now: () => NOW, ambientOn: async () => true, checkSpend: async () => ({ allowed: true }), run: async () => { h.run += 1; return { poolSize: 1, cost: [] }; } });
  assert.equal(await step(user), null);
  assert.equal(h.run, 0);

  const unreadable = { from: () => ({ select: () => ({ eq: () => ({ in: () => ({ order: () => ({ limit: async () => ({ data: null, error: { code: '57014' } }) }) }) }) }) }) } as unknown as typeof supabase;
  assert.equal(await makeFirstPassRerunStep({ db: unreadable, run: async () => { h.run += 1; return { poolSize: 1, cost: [] }; } })(user), null);
  assert.equal(h.run, 0);
  assert.equal((await firstPassRerunPending(['a'], {} as unknown as typeof supabase)).size, 0);
});

function facts(over: Partial<OnboardingFacts> = {}): OnboardingFacts {
  return {
    outstandingJobs: 0, outstandingRows: 0, lastArrivalAt: null, startedAt: new Date(Date.now() - 3600_000).toISOString(),
    answers: 0, firstPassRuns: 0, episodesReady: 0, episodeRunning: false, firstEpisodeQuiet: false, firstEpisodeTries24h: 0, access: 'member', ...over,
  };
}

test('Q3: the tick offers the re-run to settled people too (their episode is long ready by the time mail lands), never to someone still answering', async () => {
  const settled = await person(), answering = await person(), done = await person();
  await db.query(`INSERT INTO spend_ledger (user_id, kind, usd, model) VALUES ($1, $2, 0, 'ran')`, [done.user, FIRST_PASS_RERUN]);
  const everyone = [settled.user, answering.user, done.user];
  assert.deepEqual([...(await firstPassRerunPending(everyone))].sort(), [settled.user, answering.user].sort());

  const offered: string[] = [];
  const deps: AdvanceDeps = { loadFacts: async () => facts({ access: 'approved' }), firstPass: async () => null, makeEpisode: async () => null, mayMakeEpisode: async () => false };
  await runOnboardingPipeline(deps, {
    people: async () => everyone,
    settled: async () => new Set([settled.user, done.user]),
    goalsPending: async () => new Set(),
    rerun: async (id) => { offered.push(id); return 'ran'; },
  });
  assert.deepEqual(offered, [settled.user]);
});

test('H1 (PR #176 review): the real re-run asks only who / do, so what mail and documents brought in never rewrites a want', async () => {
  assert.deepEqual([...RERUN_DOMAINS], ['who', 'do']);
  const { user } = await person();
  const DOC = 'Plan for the year. I want to move to Lisbon and I want to write a book about my father. I work as a baker and I open the shop six days a week.';
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'google_docs', $2, 'completed', $3)`, [user, DOC, ago(9 * MIN)]);
  // The first pass's want answer, from what they said in onboarding.
  const said = (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, processing_status, created_at) VALUES ($1, 'onboarding_profile', 'I want to run a marathon before I am forty.', 'completed', $2) RETURNING id`, [user, ago(26 * MIN)])).rows[0]!;
  const wants = () => db.query<{ id: string; question_id: number; answer: string; updated: string }>(
    `SELECT a.id, a.question_id, a.answer, a.last_moved_at::text AS updated FROM question_answers a JOIN canonical_questions q ON q.id = a.question_id WHERE a.user_id = $1 AND q.domain_id IN ('want', 'in_the_way') ORDER BY a.question_id`, [user]).then((r) => r.rows);
  await db.query(
    `WITH a AS (INSERT INTO question_answers (user_id, question_id, answer, derived_by, derivation_key) VALUES ($1, 6, 'You want to run a marathon before you are forty.', 'first_pass', 'first_pass:q6') RETURNING id)
     INSERT INTO answer_evidence (user_id, answer_id, stance, raw_content_id, kind_id, source_key, observed_at, excerpt) SELECT $1, a.id, 'supports', $2, 'onboarding', 'k-h1', now(), 'I want to run a marathon' FROM a`, [user, said.id]);
  const before = await wants();
  assert.equal(before.length, 1);

  // No `run` is injected: this is the real first pass, with only the model under it faked. The model does its
  // worst and answers EVERY question it can see from the document, quoting it.
  const asked: string[] = [];
  const step = makeFirstPassRerunStep({
    db: supabase, now: () => NOW, ambientOn: async () => true, checkSpend: async () => ({ allowed: true }),
    model: async (_system, prompt) => {
      asked.push(prompt.split('\n')[0]!);
      const handle = /(E\d+) · [^\n]*\nPlan for the year/.exec(prompt)?.[1];
      const ids = [...prompt.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      return { data: { answers: ids.map((question) => ({ question, answer: 'You want to move to Lisbon.', evidence: handle ? [{ handle, quote: 'I want to move to Lisbon' }] : [] })) }, usage: { inputTokens: 1000, outputTokens: 50 } };
    },
  });
  assert.equal(await step(user), 'ran');
  assert.equal(asked.length, 2, 'two domains are asked, not all of them');
  assert.deepEqual(await wants(), before, 'the want answer is exactly what it was, and the document added no other want or in_the_way answer');
  const written = (await db.query<{ domain_id: string }>(`SELECT DISTINCT q.domain_id FROM question_answers a JOIN canonical_questions q ON q.id = a.question_id WHERE a.user_id = $1 AND a.answer = 'You want to move to Lisbon.'`, [user])).rows.map((r) => r.domain_id).sort();
  assert.deepEqual(written, ['do', 'who'], 'the re-run did write, and only to the background domains');
});

test('M2 (PR #176 review): when the ambient switch cannot be read the re-run does not start: no model call, no mark, and it runs once the switch reads again', async (t) => {
  const { user } = await person();
  const logged = t.mock.method(console, 'error', () => {});
  let broken = true;
  const flaky = new Proxy(supabase, { get: (target, k) => (k === 'from' ? (name: string) => (name === 'users' && broken
    ? { select: () => ({ in: async () => ({ data: null, error: { code: '57014', message: 'timeout' } }) }) }
    : target.from(name)) : Reflect.get(target, k)) });
  let runs = 0;
  // The real switch is used (no `ambientOn` injected).
  const step = makeFirstPassRerunStep({ db: flaky, now: () => NOW, checkSpend: async () => ({ allowed: true }), run: async () => { runs += 1; return { poolSize: 1, cost: [] }; } });
  assert.equal(await step(user), null, 'a failed read of the switch is "off", not "on"');
  assert.equal(runs, 0, 'no paid first pass for someone whose switch could not be read');
  assert.deepEqual(await ledger(user, FIRST_PASS_RERUN), [], 'and nothing is marked, so it is not lost for good');
  assert.ok(logged.mock.calls.some((c) => /\[ambient\] switch could not be read .* code=57014/.test(String(c.arguments[0]))), 'the failure is logged');

  broken = false;
  assert.equal(await step(user), 'ran');
  assert.equal(runs, 1);
});
