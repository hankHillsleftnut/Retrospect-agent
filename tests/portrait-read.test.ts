/**
 * BR.portrait-read: what Retro knows about you, as the portrait's slots, each
 * line dated and with its sources. The route calls buildPortrait unchanged and
 * pairs each line with its fact or pattern and that one's evidence.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { readPortrait, type PortraitItem } from '../src/brain/portrait-read';
import { makePortraitRouter } from '../src/routes/portrait';
import { buildPortrait, PORTRAIT_SLOTS } from '../src/brain/portrait';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

async function one<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T> {
  return (await db.query<T>(sql, params)).rows[0]!;
}

async function person() {
  const user = await insertUser(db);
  const { id: self } = await one<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user]);
  return { user, self };
}

async function entry(user: string, content: string, type = 'journal_entry') {
  const { id } = await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, $2, $3) RETURNING id`, [user, type, content]);
  return id;
}

async function fact(user: string, self: string, predicate: string, text: string, o: { eventTime?: string | null; observedAt?: string; status?: string; validTo?: string | null } = {}) {
  const key = `k-${Math.random().toString(36).slice(2)}`;
  const { id } = await one<{ id: string }>(
    `INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind, status, valid_to, event_time, observed_at)
     VALUES ($1, $2, $3, $4, 0.8, $5, 'observed', $6, $7, $8, $9) RETURNING id`,
    [user, self, predicate, JSON.stringify({ text, normalized: text.toLowerCase() }), key, o.status ?? 'active', o.validTo ?? null, o.eventTime === undefined ? '2026-03-01T00:00:00Z' : o.eventTime, o.observedAt ?? '2026-03-02T00:00:00Z'],
  );
  return id;
}

/** A stated goal the person told Retrospect: the fact plus the journal entry it was read from (SHA-108: only these are "current goals"). */
async function toldGoal(user: string, self: string, text: string, o: Parameters<typeof fact>[4] = {}) {
  const id = await fact(user, self, 'stated_goal', text, o);
  const source = await entry(user, `I want to ${text}`);
  await evidence(user, id, source, text, '2026-03-01T00:00:00Z');
  return { id, source };
}

async function evidence(user: string, assertion: string, rawContentId: string, excerpt: string, createdAt: string) {
  await db.query(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt, created_at) VALUES ($1, $2, $3, 'supports', $4, $5)`, [user, assertion, rawContentId, excerpt, createdAt]);
}

async function pattern(user: string, label: string, o: { status?: string; lastSeen?: string | null; facts?: string[]; counterFacts?: string[] } = {}) {
  const { id } = await one<{ id: string }>(
    `INSERT INTO behavior_patterns (user_id, slug, label, status, confidence, grouping_key, promoter_version, last_seen_at) VALUES ($1, $2, $3, $4, 0.8, $5, 'v1', $6) RETURNING id`,
    [user, label.toLowerCase().replace(/\s+/g, '_'), label, o.status ?? 'live', `g-${Math.random().toString(36).slice(2)}`, o.lastSeen === undefined ? '2026-03-05T00:00:00Z' : o.lastSeen],
  );
  for (const f of o.facts ?? []) await db.query(`INSERT INTO behavior_pattern_facts (pattern_id, assertion_id, user_id) VALUES ($1, $2, $3)`, [id, f, user]);
  for (const f of o.counterFacts ?? []) await db.query(`INSERT INTO behavior_pattern_facts (pattern_id, assertion_id, user_id, role) VALUES ($1, $2, $3, 'counter_evidence')`, [id, f, user]);
  return id;
}

const items = (r: Awaited<ReturnType<typeof readPortrait>>, slot: string): PortraitItem[] => r.slots[slot as keyof typeof r.slots].items;

test('(a) facts and a pattern land in the right slots, text is the buildPortrait line, dated, with sources', async () => {
  const { user, self } = await person();
  const e1 = await entry(user, 'I want to run a half marathon in spring, I keep saying it');
  const e2 = await entry(user, 'Signed up for the half marathon today', 'voice_journal');
  const g1 = await fact(user, self, 'stated_goal', 'run a half marathon', { eventTime: '2026-02-20T00:00:00Z', observedAt: '2026-03-02T00:00:00Z' });
  const g2 = await fact(user, self, 'stated_goal', 'read more', { eventTime: null, observedAt: '2026-03-03T00:00:00Z' });
  const felt = await fact(user, self, 'felt', 'tired but hopeful');
  await evidence(user, g1, e1, 'run a half marathon in spring', '2026-03-01T00:00:00Z');
  await evidence(user, g1, e2, 'Signed up for the half marathon', '2026-03-02T00:00:00Z');
  await evidence(user, felt, e1, 'tired but hopeful', '2026-03-01T00:00:00Z');
  await evidence(user, g2, e1, 'I keep saying it', '2026-03-01T00:00:00Z');
  const p = await pattern(user, 'Plans then postpones', { facts: [g1] });

  const r = await readPortrait(user, supabase);
  const built = await buildPortrait(user);
  assert.ok(typeof r.builtAt === 'string');
  assert.deepEqual(Object.keys(r.slots).sort(), [...PORTRAIT_SLOTS].sort());

  const goals = items(r, 'current_goals');
  assert.deepEqual(goals.map((i) => i.text), built.blocks.current_goals.lines, 'one rule for what a line says');
  assert.deepEqual(goals.map((i) => i.id), built.blocks.current_goals.sourceAssertionIds);
  const half = goals.find((i) => i.id === g1)!;
  assert.equal(half.kind, 'fact');
  assert.equal(half.at, '2026-02-20T00:00:00.000Z', 'event_time first');
  assert.equal(goals.find((i) => i.id === g2)!.at, '2026-03-03T00:00:00.000Z', 'observed_at when event_time is null');
  assert.equal(half.sources.length, 2);
  assert.deepEqual(half.sources.map((s) => s.id), [e2, e1], 'newest first');
  assert.deepEqual(half.sources.map((s) => s.kind), ['raw_content', 'raw_content']);
  assert.deepEqual(half.sources.map((s) => s.contentType), ['voice_journal', 'journal_entry']);
  assert.equal(half.sources[1]!.excerpt, 'run a half marathon in spring');
  assert.equal(half.sources[0]!.at, '2026-03-02T00:00:00.000Z', 'the evidence row\'s created_at');

  const state = items(r, 'current_state');
  assert.deepEqual(state.map((i) => i.text), built.blocks.current_state.lines);
  assert.equal(state[0]!.id, felt);
  assert.equal(state[0]!.sources[0]!.excerpt, 'tired but hopeful');

  const tensions = items(r, 'live_tensions');
  assert.deepEqual(tensions.map((i) => i.text), built.blocks.live_tensions.lines);
  assert.equal(tensions[0]!.kind, 'pattern');
  assert.equal(tensions[0]!.id, p);
  assert.equal(tensions[0]!.at, '2026-03-05T00:00:00.000Z', 'last_seen_at');
  assert.deepEqual(tensions[0]!.sources.map((s) => s.id), [e2, e1], 'a pattern\'s sources are the evidence of the facts it rests on');
  assert.equal(r.slots.live_tensions.populated, true);
  assert.deepEqual(r.emptySlots.sort(), ['open_threads', 'self_talk_now', 'significant_people', 'what_changed']);
  assert.equal(items(r, 'significant_people').length, 0);
  assert.equal(items(r, 'what_changed').length, 0);
});

test('(b) a superseded fact and a retired pattern do not appear; a live pattern cites only its live, supporting facts', async () => {
  const { user, self } = await person();
  await fact(user, self, 'stated_goal', 'learn to sail', { status: 'superseded', validTo: '2026-03-01T00:00:00Z' });
  await toldGoal(user, self, 'learn to row');
  await pattern(user, 'Old loop', { status: 'retired' });
  await pattern(user, 'Rejected loop', { status: 'user_rejected' });
  const r = await readPortrait(user, supabase);
  assert.deepEqual(items(r, 'current_goals').map((i) => i.text), ['learn to row']);
  assert.equal(items(r, 'live_tensions').length, 0);
  assert.ok(r.emptySlots.includes('live_tensions'));

  // A live pattern still linked (behavior_pattern_facts is never unlinked) to a
  // fact the person rejected, a superseded one, and a counter_evidence one:
  // only the active, supporting fact's evidence is its sources.
  const p2 = await person();
  const eLive = await entry(p2.user, 'I keep starting things on Sunday night');
  const eRetired = await entry(p2.user, 'the words of the rejected fact');
  const eSuperseded = await entry(p2.user, 'the words of the superseded fact');
  const eCounter = await entry(p2.user, 'the words of the counter fact');
  const live = await fact(p2.user, p2.self, 'felt', 'restless on Sundays');
  const retired = await fact(p2.user, p2.self, 'felt', 'calm on Sundays', { status: 'retired' });
  const superseded = await fact(p2.user, p2.self, 'felt', 'bored on Sundays', { status: 'superseded', validTo: '2026-03-01T00:00:00Z' });
  const counter = await fact(p2.user, p2.self, 'felt', 'finished things on Sunday');
  await evidence(p2.user, live, eLive, 'starting things on Sunday night', '2026-03-01T00:00:00Z');
  await evidence(p2.user, retired, eRetired, 'rejected words', '2026-03-03T00:00:00Z');
  await evidence(p2.user, superseded, eSuperseded, 'superseded words', '2026-03-04T00:00:00Z');
  await evidence(p2.user, counter, eCounter, 'counter words', '2026-03-05T00:00:00Z');
  const p = await pattern(p2.user, 'Sunday night starts', { facts: [live, retired, superseded], counterFacts: [counter] });
  const r2 = await readPortrait(p2.user, supabase);
  const tension = items(r2, 'live_tensions').find((i) => i.id === p)!;
  assert.ok(tension, 'the live pattern is still shown');
  assert.deepEqual(tension.sources.map((s) => s.id), [eLive], 'only the active, supporting fact\'s evidence');
  const text = JSON.stringify(r2);
  assert.ok(!text.includes('rejected words') && !text.includes(eRetired), 'a rejected fact\'s evidence is nowhere');
  assert.ok(!text.includes('superseded words') && !text.includes(eSuperseded), 'a superseded fact\'s evidence is nowhere');
  // The counter fact is live, so it is its own current_state item; it is just not the pattern's source.
  assert.ok(items(r2, 'current_state').some((i) => i.id === counter && i.sources[0]?.id === eCounter));
});

test('(b2) evidence past PostgREST\'s 1,000-row page is still read', async () => {
  const { user, self } = await person();
  const busy = await fact(user, self, 'stated_goal', 'write every day');
  const quiet = await fact(user, self, 'stated_goal', 'swim once a week');
  const eQuiet = await entry(user, 'swam');
  // 1,000 newer rows (one per entry) for the busy fact fill the first page; the quiet fact's one older row is on the second.
  await db.query(
    `WITH e AS (
       INSERT INTO raw_content (user_id, content_type, content)
       SELECT $1, 'journal_entry', 'wrote again ' || g FROM generate_series(1, 1000) g RETURNING id, content)
     INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt, created_at)
     SELECT $1, $2, e.id, 'supports', 'wrote again', '2026-03-02T00:00:00Z'::timestamptz + (substring(e.content from '[0-9]+$') || ' seconds')::interval FROM e`,
    [user, busy],
  );
  await evidence(user, quiet, eQuiet, 'swam', '2026-03-01T00:00:00Z');
  const r = await readPortrait(user, supabase);
  const goals = items(r, 'current_goals');
  assert.deepEqual(goals.find((i) => i.id === quiet)!.sources.map((s) => s.id), [eQuiet], 'the older row past the first page');
  assert.equal(goals.find((i) => i.id === busy)!.sources.length, 5);
});

test('(c) a fact with no evidence is returned with sources: [], never dropped', async () => {
  const { user, self } = await person();
  const id = await fact(user, self, 'said_about_self', 'I am not a morning person');
  const r = await readPortrait(user, supabase);
  const talk = items(r, 'self_talk_now');
  assert.equal(talk.length, 1);
  assert.equal(talk[0]!.id, id);
  assert.equal(talk[0]!.text, '"I am not a morning person"');
  assert.deepEqual(talk[0]!.sources, []);
});

test('(d) another person\'s facts and entries never appear', async () => {
  const a = await person();
  const b = await person();
  const ea = await entry(a.user, 'mine');
  const fa = await fact(a.user, a.self, 'stated_goal', 'climb a mountain');
  await evidence(a.user, fa, ea, 'mine', '2026-03-01T00:00:00Z');
  const { id: fb, source: eb } = await toldGoal(b.user, b.self, 'bake bread');
  await pattern(b.user, 'B loop', { facts: [fb] });
  const ra = await readPortrait(a.user, supabase);
  const rb = await readPortrait(b.user, supabase);
  assert.deepEqual(items(ra, 'current_goals').map((i) => i.text), ['climb a mountain']);
  assert.equal(items(ra, 'live_tensions').length, 0);
  assert.deepEqual(items(rb, 'current_goals').map((i) => i.text), ['bake bread']);
  assert.deepEqual(items(rb, 'current_goals')[0]!.sources.map((s) => s.id), [eb], 'b\'s goal cites b\'s entry only');
  assert.ok(!JSON.stringify(rb).includes(ea), 'a\'s entry id is nowhere in b\'s portrait');
  assert.ok(!JSON.stringify(rb).includes('mine'));
});

test('(e) nothing live -> seven empty slots', async () => {
  const { user } = await person();
  const r = await readPortrait(user, supabase);
  assert.deepEqual(r.emptySlots.sort(), [...PORTRAIT_SLOTS].sort());
  for (const s of PORTRAIT_SLOTS) {
    assert.equal(r.slots[s].slot, s);
    assert.equal(r.slots[s].populated, false);
    assert.deepEqual(r.slots[s].items, []);
  }
});

test('(f) the module never constructs the model client', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'brain', 'portrait-read.ts'), 'utf8');
  assert.ok(!/claudeJsonCompletion|services\/anthropic|services\/openai/.test(src));
  const route = readFileSync(join(__dirname, '..', 'src', 'routes', 'portrait.ts'), 'utf8');
  assert.ok(!/claudeJsonCompletion|services\/anthropic|services\/openai/.test(route));
});

test('(g) route: bad uuid -> 400; valid -> 200 with the same body as readPortrait; a failure -> 500 with no row content', async () => {
  const { user, self } = await person();
  const e = await entry(user, 'the secret words of the entry');
  const f = await fact(user, self, 'stated_goal', 'write a book');
  await evidence(user, f, e, 'the secret words', '2026-03-01T00:00:00Z');

  const app = express();
  app.use('/portrait', makePortraitRouter());
  const broken = express();
  broken.use('/portrait', makePortraitRouter({ readPortrait: async () => { throw new Error('row: the secret words of the entry'); } }));
  const server = app.listen(0);
  const brokenServer = broken.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const bad = await fetch(`http://127.0.0.1:${port}/portrait/not-a-uuid`);
    assert.equal(bad.status, 400);
    const ok = await fetch(`http://127.0.0.1:${port}/portrait/${user}`);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as Awaited<ReturnType<typeof readPortrait>>;
    const direct = await readPortrait(user, supabase);
    assert.deepEqual({ ...body, builtAt: null }, { ...JSON.parse(JSON.stringify(direct)), builtAt: null });
    assert.equal(items(body, 'current_goals')[0]!.sources[0]!.excerpt, 'the secret words');

    const { port: bp } = brokenServer.address() as AddressInfo;
    const fail = await fetch(`http://127.0.0.1:${bp}/portrait/${user}`);
    assert.equal(fail.status, 500);
    const text = await fail.text();
    assert.ok(!text.includes('secret words'), 'no row content in a failure');
  } finally {
    server.close();
    brokenServer.close();
  }
});


// ── SHA-108 (F391): "current goals" are what the person told Retrospect, or confirmed ──

import { patchDocument } from '../src/brain/portrait';
import { goalsVsBehavior } from '../src/brain/pulls';

test('(sha108) a goal found only in sent mail or a Google Doc is not a current goal, is not handed to the app as an active goal, and is not "what they said they want"; a yes makes it one', async () => {
  const { user, self } = await person();
  const { id: said } = await toldGoal(user, self, 'learn to sail');
  const mail = await fact(user, self, 'stated_goal', 'move to Lisbon by spring');
  const sent = (await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'gmail', 'I want to move to Lisbon by spring', '{"labels":["SENT"]}') RETURNING id`, [user])).id;
  await evidence(user, mail, sent, 'move to Lisbon by spring', '2026-03-01T00:00:00Z');
  const doc = await fact(user, self, 'stated_goal', 'write a book about my father');
  await evidence(user, doc, await entry(user, 'Book plan: write a book about my father', 'google_docs'), 'write a book about my father', '2026-03-01T00:00:00Z');
  const bare = await fact(user, self, 'stated_goal', 'a goal with no source at all');
  const quitMail = await fact(user, self, 'stated_goal', 'join the board', { status: 'superseded', validTo: '2026-03-01T00:00:00Z' });
  await evidence(user, quitMail, sent, 'join the board', '2026-03-01T00:00:00Z');

  const built = await buildPortrait(user);
  assert.deepEqual(built.blocks.current_goals.sourceAssertionIds, [said], 'only what they told Retrospect');
  assert.deepEqual([...built.guessedGoalFactIds!].sort(), [mail, doc, bare].sort(), 'the rest are named as guesses, by id only');
  assert.deepEqual(items(await readPortrait(user, supabase), 'current_goals').map((i) => i.id), [said]);

  // The understanding document the app's onboarding reads: a connector goal an earlier run put there is taken back out.
  const prior = { active_goals: [
    { goal_id: 'g-mail', title: 'move to Lisbon by spring', what_its_really_about: '', source_assertion_id: mail },
    { goal_id: 'g-said', title: 'learn to sail', what_its_really_about: 'freedom', source_assertion_id: said },
  ] };
  const patched = patchDocument(prior, built) as { active_goals: Array<{ goal_id: string | null; source_assertion_id: string }> };
  assert.deepEqual(patched.active_goals.map((g) => [g.goal_id, g.source_assertion_id]), [['g-said', said]]);
  // Also when nothing they told us is left: the guess still goes, their other entries stay as they were.
  const onlyGuesses = { ...built, blocks: { ...built.blocks, current_goals: { ...built.blocks.current_goals, populated: false, lines: [], sourceAssertionIds: [] } } };
  const kept = patchDocument({ active_goals: [prior.active_goals[0], { goal_id: 'g-app', title: 'made in the app', what_its_really_about: '' }] }, onlyGuesses) as { active_goals: Array<{ goal_id: string }> };
  assert.deepEqual(kept.active_goals.map((g) => g.goal_id), ['g-app']);

  const vs = await goalsVsBehavior(user);
  assert.deepEqual(vs.stated.map((f) => f.id), [said]);
  assert.deepEqual(vs.abandonedGoals.map((f) => f.id), [], 'a goal from mail is never set against what they did as something they said');

  // Their yes on the suggestion makes it theirs.
  await db.query(`INSERT INTO goal_suggestions (user_id, title, source, source_label, origin_key, assertion_id, source_raw_content_id, status) VALUES ($1, 'move to Lisbon by spring', 'gmail', 'a guess from your email', $2, $3, $4, 'accepted')`, [user, `fact:${mail}`, mail, sent]);
  assert.deepEqual([...(await buildPortrait(user)).blocks.current_goals.sourceAssertionIds].sort(), [said, mail].sort());
});

test('(sha108-L4) twenty newer guesses from mail never push a goal they told us out of "current goals": guesses are filtered before the cut to 20', async () => {
  const { user, self } = await person();
  const { id: said } = await toldGoal(user, self, 'learn to sail', { observedAt: '2026-01-01T00:00:00Z' });
  const sent = (await one<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'gmail', 'plans', '{"labels":["SENT"]}') RETURNING id`, [user])).id;
  for (let i = 0; i < 25; i++) {
    const g = await fact(user, self, 'stated_goal', `mail goal ${i}`, { observedAt: `2026-03-${String(i + 1).padStart(2, '0')}T00:00:00Z` });
    await evidence(user, g, sent, `mail goal ${i}`, '2026-03-01T00:00:00Z');
  }
  const built = await buildPortrait(user);
  assert.deepEqual(built.blocks.current_goals.sourceAssertionIds, [said]);
  assert.equal(built.guessedGoalFactIds!.length, 25);
});
