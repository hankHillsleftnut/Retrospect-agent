/** The story call, part 3: real database rows in, a remembered guess out, and nothing at all when it is off. */
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { runPodcastV2, type PodcastV2Deps } from '../src/pipelines/podcast-v2';
import { answerHypothesis } from '../src/hypotheses/offer';
import express from 'express';
import { forgetEntry } from '../src/forget/entry';
import { makeHypothesesRouter } from '../src/routes/hypotheses';
import { JsonReplyError } from '../src/services/anthropic';
import { storyOn } from '../src/story/enabled';
import { gatherPerson, rememberGuess, toEvidence, whoFor } from '../src/story/gather';
import { asEpisode, askedGuess, counted, type StoryWeek } from '../src/story/weekly-call';
import type { Numbered } from '../src/story/evidence';

const u = { inputTokens: 1, outputTokens: 1 };
let db: PGlite;
before(async () => { ({ db } = await freshDatabase()); const f = supabaseOnPglite(db); Object.assign(supabase, { from: f.from, rpc: f.rpc }); });
afterEach(() => { delete process.env.STORY_USERS; });

const NOW = new Date('2026-10-20T12:00:00Z');
const add = async (user: string, type: string, text: string, date: string, authorship = 'self', metadata = {}) =>
  (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, content_date, created_at, authorship, metadata) VALUES ($1,$2,$3,$4,$4,$5,$6) RETURNING id`, [user, type, text, `${date}T12:00:00Z`, authorship, JSON.stringify(metadata)])).rows[0]!.id;

test('off for everyone unless listed by id; there is no "everyone"', () => {
  assert.equal(storyOn('a', {}), false);
  assert.equal(storyOn('a', { STORY_USERS: '' }), false);
  assert.equal(storyOn('a', { STORY_USERS: 'b, a' }), true);
  assert.equal(storyOn('a', { STORY_USERS: '*' }), false);
  assert.equal(storyOn('a', { STORY_USERS: 'true' }), false);
});

test('whose words an item is comes from its trust class; mail and other people are left out', () => {
  assert.equal(whoFor('own_words', 'journal_entry'), 'said');
  assert.equal(whoFor('record', 'calendar'), 'did');
  assert.equal(whoFor('reference', 'twitter_bookmarks'), 'saved');
  assert.equal(whoFor('own_material', 'claude'), 'did');
  assert.equal(whoFor('own_material', 'resume'), null);
  assert.equal(whoFor('third_party', 'gmail'), null);
  assert.equal(whoFor('automated', 'gmail'), null);
  assert.equal(toEvidence({ id: '1', content: '  ', content_type: 'journal_entry', content_date: null, created_at: '2026-10-01', authorship: 'self', metadata: null }), null);
});

test('gather reads one person only, by the day it happened, without the future or anyone else', async () => {
  const me = await insertUser(db), other = await insertUser(db);
  const j = await add(me, 'journal_entry', 'Said yes to the launch. Again.', '2026-10-08');
  await add(me, 'calendar', 'Woodworking class', '2026-10-10');
  await add(me, 'calendar', 'Dentist next month', '2026-11-20');
  await add(me, 'journal_entry', 'Too long ago', '2025-10-01');
  await add(me, 'journal_entry', 'My sister typed this', '2026-10-09', 'other');
  await add(other, 'journal_entry', 'Not mine', '2026-10-08');
  const p = await gatherPerson(me, { now: NOW, tone: 'plain' });
  assert.deepEqual(p.evidence.map((e) => [e.text, e.who]).sort(), [['Said yes to the launch. Again.', 'said'], ['Woodworking class', 'did']]);
  assert.equal(p.evidence.find((e) => e.who === 'said')!.id, j);
  assert.equal(p.wantsToBeSpokenTo, 'plain');
});

test('a guess is remembered, a no comes back as final, and forgetting the only entry behind it removes it', async () => {
  const me = await insertUser(db);
  const j = await add(me, 'journal_entry', 'Again.', '2026-10-08');
  const g = { question: 'Is yes the safe road?', supports: [{ id: j, n: 1, date: '2026-10-08', source: 'journal', who: 'said', text: 'Again.' } as Numbered] };
  const id = await rememberGuess(me, g, supabase, NOW);
  assert.deepEqual((await gatherPerson(me, { now: NOW })).guesses, [{ text: g.question, reaction: 'ignored' }]);
  await answerHypothesis(me, id, 'no');
  assert.deepEqual((await gatherPerson(me, { now: NOW })).guesses, [{ text: g.question, reaction: 'declined' }]);
  await db.query(`SELECT forget_entry($1::uuid, $2::uuid, '{}'::jsonb, '{}'::jsonb, 'user_deleted_entry')`, [me, j]);
  assert.deepEqual((await gatherPerson(me, { now: NOW })).guesses, []);
});

const story = async (user: string): Promise<StoryWeek> => {
  const s: Numbered = { id: await add(user, 'journal_entry', 'Again.', '2026-10-08'), n: 1, date: '2026-10-08', source: 'journal', who: 'said', text: 'Again.' };
  const call = { title: 'The safe road', words: 9, cut: [], usage: { writer: u, checker: u }, lines: [
    { beat: 'tension' as const, stance: 'think' as const, text: 'I think the yes comes easier than the number.', supports: [s] },
    { beat: 'guess' as const, stance: 'ask' as const, text: 'Is yes the safe road?', supports: [s] },
  ] };
  return { call, episode: asEpisode(call), reading: { tone: '', since: null, thread: null, readings: [], guess: { question: 'Is yes the safe road?', supports: [s] }, goal: null, decision: null, picks: [], refused: [], dropped: [], items: [s], usage: { reader: u, skeptic: u } } };
};
function deps(o: Partial<PodcastV2Deps> = {}): PodcastV2Deps {
  return {
    gather: async (userId) => ({ contract: { userId, asOf: '2026-10-22', answers: [], silent: [], whys: [], goals: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] },
      patterns: [{ kind: 'pattern', id: 'p1', label: 'skips the saturday run after a late friday', confidence: 0.9, instances: 5, firstSeenAt: '2026-09-01', lastSeenAt: '2026-10-20', trajectory: null, trajectoryDetail: null, register: 'stated' }] }, saidVsDid: { goals: [], usage: u }, content: { groups: [], usage: u } }),
    hypotheses: async () => null,
    write: async (plan) => ({ title: 'Ordinary', sections: plan.items.map((i) => ({ id: i.id, register: i.register, kept: ['You skip the run after a late Friday.'], cut: [] })), stats: { sentences: 1, kept: 1, cut: 0, sectionsWithEvidence: 1, sections: 1, words: 8 }, usage: { writer: u, guard: u } }),
    summarise: async () => ({ text: 'Short.', usage: { promptTokens: 1, completionTokens: 1 } }), embed: async () => new Array(3072).fill(0), tts: async () => Buffer.alloc(0), ...o,
  };
}

test('listed: the story is the episode, and the guess it asked is remembered', async () => {
  const me = await insertUser(db); process.env.STORY_USERS = me;
  const r = await runPodcastV2({ userId: me, skipTTS: true }, deps({ story: async () => story(me), write: async () => { throw new Error('ordinary writer called'); }, hypotheses: async () => { throw new Error('proposed'); } }));
  assert.equal(r.outcome, 'made');
  assert.equal(r.title, 'The safe road');
  const next = await gatherPerson(me);
  assert.equal(next.guesses!.length, 1);
  assert.deepEqual(next.calls!.map((c) => c.about), ['The safe road']);
  const { rows } = await db.query<{ outline: any }>(`SELECT outline FROM podcast_episodes WHERE user_id = $1`, [me]);
  assert.deepEqual({ ...rows[0]!.outline, from: rows[0]!.outline.from.length }, { planner: 'story', about: 'The safe road', step: null, from: 1 });
});

test('not listed: the story is never asked for and today\'s episode is unchanged', async () => {
  const me = await insertUser(db);
  const r = await runPodcastV2({ userId: me, skipTTS: true }, deps({ story: async () => { throw new Error('asked'); } }));
  assert.equal(r.title, 'Ordinary');
});

test('listed, but there is no call or it breaks: today\'s episode runs. A first episode is never a story', async () => {
  const me = await insertUser(db); process.env.STORY_USERS = me;
  assert.equal((await runPodcastV2({ userId: me, skipTTS: true }, deps({ story: async () => null }))).title, 'Ordinary');
  assert.equal((await runPodcastV2({ userId: me, skipTTS: true }, deps({ story: async () => { throw new Error('model down'); } }))).title, 'Ordinary');
  let asked = false;
  await runPodcastV2({ userId: me, skipTTS: true, kind: 'first' }, deps({ story: async () => { asked = true; return null; }, ownAnswers: async () => [] }));
  assert.equal(asked, false);
});

test('a stranger\'s post they liked is never what they did; a declined event and someone else\'s calendar are left out', async () => {
  assert.equal(whoFor('record', 'x', { relationship: 'authored' }), 'did');
  assert.equal(whoFor('record', 'x', { relationship: 'liked' }), 'saved');
  assert.equal(whoFor('record', 'x', { relationship: 'following' }), null);
  assert.equal(whoFor('record', 'reddit', { relationship: 'saved' }), 'saved');
  assert.equal(whoFor('record', 'reddit', null), null);
  assert.equal(whoFor('record', 'youtube', { relationship: 'liked' }), null);
  const me = await insertUser(db);
  const { rows } = await db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [me]);
  const mine = rows[0]!.email;
  await add(me, 'calendar', 'Mine', '2026-10-13', 'self', { calendar_id: mine });
  await add(me, 'calendar', 'Class', '2026-10-13', 'self', { calendar_id: 'abc@group.calendar.google.com' });
  await add(me, 'calendar', 'Surgery', '2026-10-13', 'self', { calendar_id: 'partner@example.com' });
  await add(me, 'calendar', 'Dinner My response: accepted', '2026-10-13', 'self', { calendar_id: 'partner@example.com' });
  await add(me, 'calendar', 'Party My response: declined', '2026-10-13', 'self', { calendar_id: mine });
  assert.deepEqual((await gatherPerson(me, { now: NOW })).evidence.map((e) => e.text).sort(), ['Class', 'Dinner My response: accepted', 'Mine']);
});

test('forgetting one entry takes the guess and the call summary that stood on it, in use and at rest', async () => {
  const me = await insertUser(db);
  const a = await add(me, 'journal_entry', 'SECRET', '2026-10-08'), b = await add(me, 'journal_entry', 'walked home', '2026-10-10');
  await rememberGuess(me, { question: 'Is SECRET why?', supports: [{ id: a }, { id: b }] as Numbered[] }, supabase, NOW);
  await db.query(`INSERT INTO podcast_episodes (user_id, title, script, status, outline) VALUES ($1,'t','s','ready',$2)`, [me, JSON.stringify({ planner: 'story', about: 'SECRET', step: 'Tell SECRET.', from: [a, b] })]);
  assert.equal((await gatherPerson(me, { now: NOW })).calls!.length, 1);
  const r = await forgetEntry(me, a, { db: supabase as any, storage: (() => ({ remove: async () => ({ data: [], error: null }) })) as any, log: () => {} });
  assert.deepEqual([r.forgotten, r.failedSteps], [true, []]);
  const p = await gatherPerson(me, { now: NOW });
  assert.deepEqual([p.guesses, p.calls, p.refused], [[], [], []]);
  const left = await db.query(`SELECT question AS t FROM hypotheses WHERE user_id = $1 UNION ALL SELECT outline::text FROM podcast_episodes WHERE user_id = $1`, [me]);
  assert.ok(!JSON.stringify(left.rows).includes('SECRET'));
  await assert.rejects(rememberGuess(me, { question: 'late?', supports: [{ id: a }] as Numbered[] }, supabase, NOW), /gone/);
});

test('a no said to any other part of Retro is heard here, however old', async () => {
  const me = await insertUser(db);
  await db.query(`INSERT INTO hypotheses (user_id, framework, question, status, created_at) VALUES ($1,'sdt','Do you avoid choosing?','declined','2024-01-01')`, [me]);
  assert.deepEqual((await gatherPerson(me, { now: NOW })).refused, ['Do you avoid choosing?']);
});

test('the person can see and answer the story\'s guess even while the ordinary dial is off', async () => {
  const me = await insertUser(db);
  const a = await add(me, 'journal_entry', 'Again.', '2026-10-08'), b = await add(me, 'journal_entry', 'Said yes.', '2026-10-09');
  const id = await rememberGuess(me, { question: 'Is yes the safe road?', supports: [{ id: a }, { id: b }] as Numbered[] }, supabase, NOW);
  const app = express().use('/h', makeHypothesesRouter({ readUnderstanding: async () => ({ answers: [], patterns: [], whys: [], goals: [], shifts: [], silent: [] }) as any }));
  const server = app.listen(0); const at = `http://127.0.0.1:${(server.address() as { port: number }).port}/h/${me}`;
  try {
    assert.deepEqual(await (await fetch(`${at}/pending`)).json(), { speaking: false, guesses: [] });
    process.env.STORY_USERS = me;
    const { guesses } = await (await fetch(`${at}/pending`)).json() as any;
    assert.deepEqual(guesses.map((g: any) => [g.id, g.framework.name, g.restsOn.map((r: any) => r.text)]), [[id, 'what I noticed', ['Again.', 'Said yes.']]]);
    assert.equal((await (await fetch(`${at}/${id}/why`)).json() as any).restsOn[0].text, 'Again.');
  } finally { server.close(); }
});

test('every model call is counted, also one whose reply could not be read, and none starts after the deadline', async () => {
  const seen: number[] = [], spent = (x: { inputTokens: number }) => { seen.push(x.inputTokens); };
  await counted(async () => ({ data: {}, usage: { inputTokens: 3, outputTokens: 1 } }), spent, 10, () => 0)('', '');
  await assert.rejects(counted(async () => { throw new JsonReplyError({ inputTokens: 5, outputTokens: 1 }, 1); }, spent, 10, () => 0)('', ''));
  await assert.rejects(counted(async () => { throw new Error('called'); }, spent, 10, () => 11)('', ''), /out of time/);
  assert.deepEqual(seen, [3, 5]);
});

test('the guess kept is the question as it was spoken', async () => {
  const w = await story(await insertUser(db));
  w.call.lines[1]!.text = 'Is yes just the safe road?';
  assert.equal(askedGuess(w)!.question, 'Is yes just the safe road?');
  assert.equal(askedGuess({ ...w, call: { ...w.call, lines: w.call.lines.slice(0, 1) } }), null);
});
