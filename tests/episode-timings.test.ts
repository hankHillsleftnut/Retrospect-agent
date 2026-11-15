/**
 * BR.timings: episode speech is made with timestamps and each word's start is
 * stored on the episode row (metadata.timings = { v: 1, words }), so the app can
 * light lines. A refused or broken timed call falls back to plain speech and the
 * episode is still made, with no timings.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { config } from '../src/config';
import { measureSeconds, stripFrameMetadata } from '../src/briefs/brief-audio';
import { textToSpeechTimed, textToSpeechOrPlain, type TimedSpeech } from '../src/services/elevenlabs';
import { runPodcastV2, type PodcastV2Deps } from '../src/pipelines/podcast-v2';
import { runPodcast, type PodcastDeps } from '../src/pipelines/podcast';
import type { OutlineV2 } from '../src/types';
import type { UnderstandingContract } from '../src/understanding/read';

const AUDIO = join(__dirname, 'fixtures', 'audio');
const SHORT = readFileSync(join(AUDIO, 'silence-500ms.mp3'));   // ~0.57 s as encoded
const LONG = readFileSync(join(AUDIO, 'silence-1250ms.mp3'));   // ~1.31 s as encoded

const u = { inputTokens: 1, outputTokens: 1 };
const livelyContract = (userId: string): UnderstandingContract => ({
  userId, asOf: '2026-10-22', answers: [], silent: [], whys: [], goals: [], shifts: [],
  time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] },
  patterns: [{ kind: 'pattern', id: 'p1', label: 'skips the saturday run after a late friday', confidence: 0.9, instances: 5, firstSeenAt: '2026-09-01', lastSeenAt: '2026-10-20', trajectory: null, trajectoryDetail: null, register: 'stated' }],
});

function deps(tts: PodcastV2Deps['tts']): PodcastV2Deps {
  return {
    gather: async (userId) => ({ contract: livelyContract(userId), saidVsDid: { goals: [], usage: u }, content: { groups: [], usage: u } }),
    hypotheses: async () => null,
    write: async (plan) => ({ title: 'The late friday', sections: plan.items.map((i) => ({ id: i.id, register: i.register, kept: ['You skip the run after a late Friday.'], cut: [] })), stats: { sentences: 1, kept: 1, cut: 0, sectionsWithEvidence: 1, sections: 1, words: 8 }, usage: { writer: u, guard: u } }),
    summarise: async () => ({ text: 'A short week.', usage: { promptTokens: 1, completionTokens: 1 } }),
    embed: async () => new Array(3072).fill(0),
    tts,
  };
}

/** A fake ElevenLabs: the with-timestamps door answers one chunk per call with an alignment on that chunk's text. */
function fakeElevenLabs(audioFor: (text: string) => Buffer, opts: { refuseTimed?: boolean; noAlignment?: boolean } = {}) {
  const calls: { url: string; text: string }[] = [];
  const fetchStub = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const body = JSON.parse(String(init?.body)) as { text: string };
    calls.push({ url: u, text: body.text });
    const audio = audioFor(body.text);
    if (u.endsWith('/with-timestamps')) {
      if (opts.refuseTimed) return new Response('{"detail":"no timestamps for this model"}', { status: 400 });
      const characters = Array.from(body.text);
      // 0.1 ms per character: well inside the fixture's length, as a real alignment is inside its audio.
      const start = characters.map((_, i) => i * 0.0001);
      return new Response(JSON.stringify({
        audio_base64: audio.toString('base64'),
        alignment: opts.noAlignment ? null : { characters, character_start_times_seconds: start, character_end_times_seconds: start.map((s) => s + 0.0001) },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(new Uint8Array(audio), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
  };
  return { calls, fetch: fetchStub as unknown as typeof fetch };
}

const realFetch = globalThis.fetch;
const el = config.elevenlabs as { apiKey: string };
const realKey = el.apiKey;
before(() => { el.apiKey = 'test-key'; });
after(() => { globalThis.fetch = realFetch; el.apiKey = realKey; });

// Two chunks: a sentence-bounded script longer than eleven_v3's 5,000-char limit.
const SENTENCE = 'We looked at the week and found the late Friday again. ';
const SCRIPT = SENTENCE.repeat(Math.ceil(5200 / SENTENCE.length)).trim();

test('timed speech: words are non-decreasing and the second chunk starts at the first chunk\'s measured length', async () => {
  const chunksSeen: string[] = [];
  const el = fakeElevenLabs((text) => { chunksSeen.push(text); return chunksSeen.length === 1 ? SHORT : LONG; });
  globalThis.fetch = el.fetch;

  const r: TimedSpeech = await textToSpeechTimed(SCRIPT, { persona: 'thoughtful_friend' });
  assert.equal(el.calls.length, 2, 'two chunks, both through the with-timestamps door');
  assert.ok(el.calls.every((c) => c.url.endsWith('/with-timestamps')));
  assert.equal(r.audio.length, SHORT.length + LONG.length, 'the audio is the chunks joined, unchanged');
  assert.ok(r.words.length > 100);
  for (let i = 1; i < r.words.length; i++) {
    assert.ok(r.words[i]![0] > r.words[i - 1]![0], 'charStart strictly increases');
    assert.ok(r.words[i]![1] >= r.words[i - 1]![1], 'start seconds never go backwards');
  }
  assert.deepEqual(r.words[0], [0, 0]);
  // Every charStart points at the start of a word in the full script.
  for (const [at] of r.words) assert.match(SCRIPT.slice(at, at + 1), /\S/);
  for (const [at] of r.words) if (at > 0) assert.match(SCRIPT.slice(at - 1, at), /\s/);

  const firstChunkLen = chunksSeen[0]!.length;
  const secondFirst = r.words.find(([at]) => at >= firstChunkLen)!;
  const measured = await measureSeconds(stripFrameMetadata(SHORT));
  assert.ok(Math.abs(secondFirst[1] - measured) < 0.02, `second chunk's first word starts at ${measured}s (got ${secondFirst[1]})`);
  assert.equal(SCRIPT.slice(secondFirst[0], secondFirst[0] + 2), 'We');
});

test('a refused timed call falls back to plain speech: audio, no words, each chunk spoken once', async () => {
  const el = fakeElevenLabs(() => SHORT, { refuseTimed: true });
  globalThis.fetch = el.fetch;
  const r = await textToSpeechOrPlain('Hello there.');
  assert.equal(r.audio.length, SHORT.length);
  assert.deepEqual(r.words, []);
  assert.deepEqual(el.calls.map((c) => c.url.endsWith('/with-timestamps')), [true, false], 'timed refused, then the plain door once');
});

test('one refused chunk of two: the whole audio, no words, and the script is not spoken twice', async () => {
  let n = 0;
  const el = fakeElevenLabs(() => SHORT);
  const refuseSecondTimed = el.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/with-timestamps') && ++n === 2) return new Response('{"detail":"no"}', { status: 400 });
    return refuseSecondTimed(url, init);
  }) as unknown as typeof fetch;
  const r = await textToSpeechTimed(SCRIPT);
  assert.equal(r.audio.length, 2 * SHORT.length);
  assert.deepEqual(r.words, []);
  assert.equal(el.calls.filter((c) => !c.url.endsWith('/with-timestamps')).length, 1, 'only the refused chunk went through the plain door');
});

test('a timed answer with no alignment keeps its audio and stores no words (no second billing)', async () => {
  const el = fakeElevenLabs(() => SHORT, { noAlignment: true });
  globalThis.fetch = el.fetch;
  const r = await textToSpeechOrPlain('Hello there.');
  assert.equal(r.audio.length, SHORT.length);
  assert.deepEqual(r.words, []);
  assert.equal(el.calls.length, 1, 'the timed audio is kept; the plain door is not called');
});

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
  // The audio bucket: kept in memory, so a made episode has a path without a network.
  Object.defineProperty(supabase, 'storage', { value: { from: () => ({ upload: async () => ({ error: null }) }) }, configurable: true });
});
const episodeOf = async (userId: string) => (await db.query<{ status: string; metadata: Record<string, unknown> }>(`SELECT status, metadata FROM podcast_episodes WHERE user_id = $1`, [userId])).rows;

test('v2 stores metadata.timings v1 from a timed voice', async () => {
  const userId = await insertUser(db);
  const r = await runPodcastV2({ userId }, deps(async () => ({ audio: SHORT, words: [[0, 0], [4, 0.2], [9, 0.5]] })));
  assert.equal(r.outcome, 'made');
  const rows = await episodeOf(userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, 'ready');
  assert.deepEqual(rows[0]!.metadata.timings, { v: 1, words: [[0, 0], [4, 0.2], [9, 0.5]] });
});

test('v2: a voice that fell back to plain (no words) stores no timings and the episode is still ready', async () => {
  const userId = await insertUser(db);
  const r = await runPodcastV2({ userId }, deps(async () => ({ audio: SHORT, words: [] })));
  assert.equal(r.outcome, 'made');
  const rows = await episodeOf(userId);
  assert.equal(rows[0]!.status, 'ready');
  assert.equal('timings' in rows[0]!.metadata, false);
});

test('v2: a plain Buffer voice (older deps shape) still works and stores no timings', async () => {
  const userId = await insertUser(db);
  const r = await runPodcastV2({ userId }, deps(async () => SHORT));
  assert.equal(r.outcome, 'made');
  const rows = await episodeOf(userId);
  assert.equal(rows[0]!.status, 'ready');
  assert.equal('timings' in rows[0]!.metadata, false);
});

// ── The legacy writer (runPodcast), with its model calls injected ───────────

const outline: OutlineV2 = {
  theme: 'The late friday', estimatedMinutes: 3, historicalConnections: [], notRealizedYet: [], researchFindings: [],
  segments: [{ title: 'Friday', type: 'pattern', insightIds: [], goalIds: [], talkingPoints: ['the run'], estimatedSeconds: 60 }],
};
const SCRIPT_LEGACY = 'You skip the run after a late Friday. Here is what that looks like.';
function legacyDeps(tts: PodcastDeps['tts']): PodcastDeps {
  return {
    script: async () => SCRIPT_LEGACY,
    titleDesc: async () => ({ data: { title: 'The late friday', description: 'A short week.', mood: 'reflective' }, usage: { promptTokens: 1, completionTokens: 1 } }),
    summarise: async () => ({ text: 'A short week.', usage: { promptTokens: 1, completionTokens: 1 } }),
    embed: async () => new Array(3072).fill(0),
    tts,
  };
}

test('legacy writer stores metadata.timings v1 from a timed voice', async () => {
  const userId = await insertUser(db);
  const r = await runPodcast({ userId, outlineV1: outline, outlineV2: outline }, legacyDeps(async () => ({ audio: SHORT, words: [[0, 0], [4, 0.2], [9, 0.5]] })));
  assert.equal(r.outcome, 'made');
  const rows = await episodeOf(userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, 'ready');
  assert.deepEqual(rows[0]!.metadata.timings, { v: 1, words: [[0, 0], [4, 0.2], [9, 0.5]] });
});

test('legacy writer: a refused timestamp call falls back to plain TTS, stores no timings, the episode is ready', async () => {
  const userId = await insertUser(db);
  const el = fakeElevenLabs(() => SHORT, { refuseTimed: true });
  globalThis.fetch = el.fetch;
  const r = await runPodcast({ userId, outlineV1: outline, outlineV2: outline }, legacyDeps(textToSpeechOrPlain));
  assert.equal(r.outcome, 'made');
  assert.ok(r.audioPath, 'the plain audio was stored');
  assert.deepEqual(el.calls.map((c) => c.url.endsWith('/with-timestamps')), [true, false]);
  const rows = await episodeOf(userId);
  assert.equal(rows[0]!.status, 'ready');
  assert.equal('timings' in rows[0]!.metadata, false);
});

test("legacy writer: the trace's final script is the repaired one that was spoken and saved (#170)", async () => {
  const userId = await insertUser(db);
  const raw = "You skip the run after a late Friday. I'm 58% sure of that from 8 independent sources.";
  const d = legacyDeps(async () => ({ audio: SHORT, words: [] }));
  // The real writer records its raw output on the trace; the pipeline must replace it with what is spoken.
  d.script = async (input) => { input.trace.setFinalScript(raw); return raw; };
  const r = await runPodcast({ userId, outlineV1: outline, outlineV2: outline }, d);
  assert.equal(r.outcome, 'made');
  assert.equal(r.script, 'You skip the run after a late Friday.');
  const { rows } = await db.query<{ final_script: string | null }>(`SELECT final_script FROM pipeline_run_traces WHERE id = $1`, [r.traceId]);
  assert.equal(rows[0]!.final_script, r.script);
});
