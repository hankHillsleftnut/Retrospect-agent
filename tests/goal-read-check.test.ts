/**
 * BR.goal-read.check: the line check (pure) plus the full run through readGoals on PGlite with a fake model.
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { checkRead, recheck, type PackItem } from '../src/goals/read-check';
import { readGoals, GOAL_READ_SYSTEM, type GoalRead, type ReadDeps } from '../src/goals/read';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

const SENTINEL = 'zq-sentinel-wordsonly';
/** Items that are the person's own words (an excerpt of something they said or typed to us): quotable. */
const pack = (o: Record<string, string>) => new Map<string, PackItem>(Object.entries(o).map(([k, text]) => [k, { kind: 'excerpt', text, own: text }]));
const items = pack({ a: 'I want to run a half marathon by spring', b: 'I feel flat and tired most days', c: 'Is running about your father? (they said no)' });
const read = (lines: GoalRead['lines'], guesses: GoalRead['guesses'] = []): GoalRead => ({ v: 2, lines, guesses });

test('(a) a quote in the cited item keeps the line; one word changed drops it quote_failed', () => {
  const ok = checkRead(read({ wants: { text: 'You said "run a half marathon" and meant it.', cites: ['a'] } }), items);
  assert.equal(ok.kept, 1);
  assert.deepEqual(ok.checked.lines.wants, { text: 'You said "run a half marathon" and meant it.', cites: ['a'], guess: false });
  const bad = checkRead(read({ wants: { text: 'You said "run a full marathon" and meant it.', cites: ['a'] } }), items);
  assert.equal(bad.kept, 0);
  assert.equal(bad.checked.dropped.wants, 'quote_failed');
});

test('(b) only unknown ids: no_cite; mixed ids keep the known ones', () => {
  const none = checkRead(read({ wants: { text: 'You want "half marathon".', cites: ['zzz'] } }), items);
  assert.equal(none.checked.dropped.wants, 'no_cite');
  const mixed = checkRead(read({ wants: { text: 'You want "half marathon".', cites: ['zzz', 'a'] } }), items);
  assert.deepEqual(mixed.checked.lines.wants?.cites, ['a']);
});

test('(c) no quote and not a guess: no_quote; named in guesses: kept with guess true', () => {
  const line = { text: 'You are heading somewhere with running.', cites: ['a'] };
  assert.equal(checkRead(read({ shootingToward: line }), items).checked.dropped.shootingToward, 'no_quote');
  const g = checkRead(read({ shootingToward: line }, ['shootingToward']), items);
  assert.equal(g.checked.lines.shootingToward?.guess, true);
  assert.equal(checkRead(read({ shootingToward: { text: 'x y z', cites: [] } }, ['shootingToward']), items).checked.dropped.shootingToward, 'no_cite');
});

test('(d) a quote found only in an item the line did not cite is dropped', () => {
  const r = checkRead(read({ whereTheyAre: { text: 'You feel "flat and tired".', cites: ['a'] } }), items);
  assert.equal(r.checked.dropped.whereTheyAre, 'quote_failed');
});

test('(e) a verdict word drops the line', () => {
  for (const t of ['You are behind on "half marathon".', 'You are 40% there.', 'Great job on "half marathon".', 'A streak of "half marathon".']) {
    assert.equal(checkRead(read({ wants: { text: t, cites: ['a'] } }, ['wants']), items).checked.dropped.wants, 'verdict', t);
  }
  assert.equal(checkRead(read({ wants: { text: 'You want to go further behindthe-scenes.', cites: ['a'] } }, ['wants']), items).kept, 1);
});

test('couldAchieve needs two different known cites and is always a guess', () => {
  const t = 'You could finish a half marathon.';
  assert.equal(checkRead(read({ couldAchieve: { text: t, cites: ['a', 'a'] } }), items).checked.dropped.couldAchieve, 'no_cite');
  assert.equal(checkRead(read({ couldAchieve: { text: t, cites: ['a', 'zzz'] } }), items).checked.dropped.couldAchieve, 'no_cite');
  const ok = checkRead(read({ couldAchieve: { text: t, cites: ['a', 'b'] } }), items);
  assert.equal(ok.checked.lines.couldAchieve?.guess, true);
});

test('(i) drop codes never carry text', () => {
  const it = pack({ a: `I said ${SENTINEL} once` });
  const r = checkRead(read({ wants: { text: `You said "${SENTINEL} twice".`, cites: ['a'] } }), it);
  assert.equal(r.checked.dropped.wants, 'quote_failed');
  assert.ok(!JSON.stringify(r.checked.dropped).includes(SENTINEL));
});

// ---- full run ----
let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
beforeEach(() => { process.env.ENABLE_GOAL_READ = 'true'; process.env.GOAL_READ_USER_IDS = ''; });

async function seed(): Promise<{ user: string; ids: string[] }> {
  const user = await insertUser(db);
  process.env.GOAL_READ_USER_IDS = user;
  const q = async <T,>(sql: string, p: unknown[]) => (await db.query<T>(sql, p)).rows[0]!;
  const { id: self } = await q<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user]);
  const raw = await q<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, created_at) VALUES ($1, 'journal_entry', 'j', '2026-11-01T08:00:00Z') RETURNING id`, [user]);
  const ids: string[] = [];
  for (const [i, t] of [`I want to run a half marathon ${SENTINEL}`, 'I feel flat', 'I keep putting it off'].entries()) {
    const f = await q<{ id: string }>(
      `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, created_at)
       VALUES ($1, $2, $3, $4, 0.8, $5, 'observed', '2026-10-30T00:00:00Z') RETURNING id`,
      [user, self, i === 0 ? 'stated_goal' : 'felt', JSON.stringify({ raw: t }), `o-${i}`]);
    ids.push(`fact:${f.id}`);
    const e = await q<{ id: string }>(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1, $2, $3, 'supports', $4) RETURNING id`, [user, f.id, raw.id, t]);
    ids.push(`ex:${e.id}`);
  }
  return { user, ids };
}

const deps = (reply: unknown, extra: Partial<ReadDeps> = {}): ReadDeps => ({
  db: supabase, now: new Date('2026-11-03T10:00:00Z'), modelName: 'm', minItems: 3,
  model: async () => ({ data: reply as never, usage: { inputTokens: 1, outputTokens: 1 } }),
  checkSpend: async () => ({ allowed: true as const, spentUsd: 0, capUsd: 15 }),
  recordSpend: async () => 0,
  ...extra,
});
const stored = async (user: string) => (await db.query<{ read: unknown; checked: { lines: Record<string, unknown>; dropped: Record<string, string> } | null; checked_at: string | null }>(
  `SELECT read, checked, checked_at FROM goal_reads WHERE user_id = $1`, [user])).rows[0]!;

test('(g) one good and one bad line: checked has only the good line, checked_at set, read unchanged', async () => {
  const { user, ids } = await seed();
  const reply = { v: 2, lines: {
    wants: { text: 'You said "run a half marathon".', cites: [ids[0]!, ids[1]!] },
    whereTheyAre: { text: 'You feel "bone deep dread".', cites: [ids[2]!] },
  }, guesses: [] };
  const logs: string[] = [];
  const spy = (m: unknown) => logs.push(String(m));
  const [l, w] = [console.log, console.warn]; console.log = spy; console.warn = spy;
  try { await readGoals(user, deps(reply)); } finally { console.log = l; console.warn = w; }
  const row = await stored(user);
  assert.deepEqual(Object.keys(row.checked!.lines), ['wants']);
  assert.equal(row.checked!.dropped.whereTheyAre, 'quote_failed');
  assert.ok(row.checked_at);
  assert.equal(JSON.stringify(row.read), JSON.stringify({ v: 2, lines: reply.lines, guesses: [] }));
  assert.ok(logs.every((x) => !x.includes(SENTINEL) && !x.includes('half marathon') && !x.includes('dread')));
});

test('(h) a throwing check stores the row with checked NULL', async () => {
  const { user, ids } = await seed();
  const reply = { v: 2, lines: { wants: { text: 'You said "run a half marathon".', cites: [ids[0]!] } }, guesses: [] };
  const w = console.warn; const warns: string[] = []; console.warn = (m: unknown) => warns.push(String(m));
  try { await readGoals(user, deps(reply, { check: () => { throw new Error(`boom ${SENTINEL}`); } })); } finally { console.warn = w; }
  const row = await stored(user);
  assert.equal(row.checked, null);
  assert.equal(row.checked_at, null);
  assert.equal(warns.length, 1);
  assert.ok(!warns[0]!.includes(SENTINEL));
});

test('recheck reloads the evidence and matches the stored check; writes nothing', async () => {
  const { user, ids } = await seed();
  const reply = { v: 2, lines: { wants: { text: 'You said "run a half marathon".', cites: [ids[0]!, ids[1]!] }, whereTheyAre: { text: 'You feel "dread".', cites: [ids[2]!] } }, guesses: [] };
  await readGoals(user, deps(reply));
  const { id } = (await db.query<{ id: string }>(`SELECT id FROM goal_reads WHERE user_id = $1`, [user])).rows[0]!;
  const before = await stored(user);
  const r = await recheck(supabase, id);
  assert.deepEqual(r.checked, before.checked);
  assert.deepEqual(Object.keys(r.checked.lines), ['wants'], 'the line quoting their excerpt is kept by both');
  assert.deepEqual(await stored(user), before);
});

// ---- SHA-108: "You said" carries only the person's own words ----

test('(sha108-a) a quote is verified against own words only: a goal title, a model-written description, a fact\'s text and an answer are cited, never quoted', () => {
  const it = new Map<string, PackItem>([
    ['goal:1', { kind: 'goal_title', text: 'Run a half marathon — You want to finish a race before you turn forty.' }],
    ['fact:1', { kind: 'stated_goal', text: 'run a half marathon by spring' }],
    ['ans:1', { kind: 'answer_want', text: 'You want to run a half marathon by spring.' }],
    ['hyp:1', { kind: 'hypothesis', text: 'Is running about your father? (they said no)' }],
    ['ex:1', { kind: 'excerpt', text: 'I want to run a half marathon by spring', own: 'I want to run a half marathon by spring' }],
  ]);
  for (const [cite, quote] of [['goal:1', 'Run a half marathon'], ['goal:1', 'finish a race before you turn forty'], ['fact:1', 'run a half marathon by spring'], ['ans:1', 'run a half marathon by spring'], ['hyp:1', 'Is running about your father?']] as const) {
    const r = checkRead(read({ wants: { text: `You said "${quote}".`, cites: [cite] } }), it);
    assert.equal(r.checked.dropped.wants, 'quote_failed', `${cite} is not their words`);
  }
  // The same words, quoted from their own excerpt, pass; the note may still be cited beside it.
  const ok = checkRead(read({ wants: { text: 'You said "run a half marathon by spring".', cites: ['fact:1', 'ex:1', 'goal:1'] } }), it);
  assert.deepEqual(ok.checked.lines.wants?.cites, ['fact:1', 'ex:1', 'goal:1']);
  // A note alone can still back a line that says it is a guess, with no quotation.
  assert.equal(checkRead(read({ shootingToward: { text: 'You are heading toward a race.', cites: ['goal:1'] } }, ['shootingToward']), it).kept, 1);
});

test('(sha108-b) an excerpt read from mail or a document is background: never quoted, and never what wants rests on', () => {
  const it = new Map<string, PackItem>([
    ['ex:mail', { kind: 'excerpt_background', text: 'I want to move to Lisbon next year' }],
    ['fact:mail', { kind: 'stated_goal_background', text: 'move to Lisbon next year' }],
    ['goal:mail', { kind: 'goal_title_background', text: 'move to Lisbon next year' }],
    ['ex:own', { kind: 'excerpt', text: 'I feel settled here', own: 'I feel settled here' }],
  ]);
  const r = checkRead(read({
    wants: { text: 'You said "move to Lisbon next year".', cites: ['ex:mail', 'fact:mail', 'goal:mail'] },
    shootingToward: { text: 'You are heading to Lisbon.', cites: ['fact:mail'] },
    whereTheyAre: { text: 'You said "I want to move to Lisbon".', cites: ['ex:mail', 'ex:own'] },
    couldAchieve: { text: 'You could weigh a move against feeling settled.', cites: ['fact:mail', 'ex:own'] },
  }, ['shootingToward']), it).checked;
  assert.equal(r.dropped.wants, 'no_cite', 'nothing they told us backs it');
  assert.equal(r.dropped.shootingToward, 'no_cite', 'not even as a guess');
  assert.equal(r.dropped.whereTheyAre, 'quote_failed', 'mail is cited there, but its words are never "You said"');
  assert.ok(r.lines.couldAchieve, 'a guess may lean on background');
});

test('a realistic model reply, as the prompt asks for it, passes the check end to end with every line kept', async () => {
  assert.match(GOAL_READ_SYSTEM, /EXACTLY/);
  assert.match(GOAL_READ_SYSTEM, /couldAchieve is always your guess/);
  const { user, ids } = await seed();
  const reply = { v: 2, lines: {
    wants: { text: 'You want to run a race, and said "I want to run a half marathon".', cites: [ids[1]!] },
    shootingToward: { text: 'You are heading toward a race, and said "I keep putting it off" about getting there.', cites: [ids[0]!, ids[5]!] },
    whereTheyAre: { text: 'Right now you describe feeling "I feel flat".', cites: [ids[3]!] },
    couldAchieve: { text: 'You could run that half marathon once the putting off eases.', cites: [ids[1]!, ids[5]!] },
  }, guesses: ['shootingToward', 'couldAchieve'] };
  await readGoals(user, deps(reply));
  const row = await stored(user);
  assert.deepEqual(Object.keys(row.checked!.lines).sort(), ['couldAchieve', 'shootingToward', 'wants', 'whereTheyAre']);
  assert.deepEqual(row.checked!.dropped, {});
});

test('verdict variants (hyphen forms, spacing, plurals, case) are dropped; unbalanced or mixed quotes cannot slip through', () => {
  for (const t of ['You are on-track with "half marathon".', 'You are on\u2011track.', 'You are on   track.', 'You are on\ntrack.', 'Your streaks of "half marathon".', 'ON TRACK now.', 'You are 40\uFF05 there.']) {
    assert.equal(checkRead(read({ wants: { text: t, cites: ['a'] } }, ['wants']), items).checked.dropped.wants, 'verdict', JSON.stringify(t));
  }
  // an unclosed quote on a guess line is dropped, not kept as an unverified quotation
  assert.equal(checkRead(read({ wants: { text: 'You said "run a marathon and more.', cites: ['a'] } }, ['wants']), items).checked.dropped.wants, 'quote_failed');
  // mixed marks around a real span still verify
  assert.equal(checkRead(read({ wants: { text: 'You said \u201crun a half marathon".', cites: ['a'] } }), items).kept, 1);
  // an apostrophe is not a quote
  assert.equal(checkRead(read({ wants: { text: "You don't quit; \"half marathon\".", cites: ['a'] } }), items).kept, 1);
});

test('(nested) a quotation opening inside another is quote_failed; non-nested mixed and German pairs still verify', () => {
  const it = pack({ r: 'I think running is fine, you hate your father' });
  const nested = checkRead(read({ wants: { text: 'You said "I think “you hate your father” is fine".', cites: ['r'] } }), it);
  assert.equal(nested.kept, 0);
  assert.equal(nested.checked.dropped.wants, 'quote_failed');
  // outer curly with an inner straight pair must not split into two verified spans around unverified text
  const outerCurly = checkRead(read({ wants: { text: 'You said \u201cI think "you hate your father" is fine\u201d.', cites: ['r'] } }), it);
  assert.equal(outerCurly.kept, 0);
  assert.equal(outerCurly.checked.dropped.wants, 'quote_failed');
  for (const t of ['You said „I think running“ fine.', 'You said “I think running” fine.', 'You said "I think running” fine.', 'You said “I think running" fine.']) {
    assert.equal(checkRead(read({ wants: { text: t, cites: ['r'] } }), it).kept, 1, t);
  }
});
