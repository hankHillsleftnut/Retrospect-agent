import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { runPodcast, type PodcastDeps, type PodcastOptions } from '../src/pipelines/podcast';
import { runPodcastV2, type PodcastV2Deps } from '../src/pipelines/podcast-v2';
import { makeEpisodeStep } from '../src/jobs/onboarding-pipeline';
import { FIRST_EPISODE_NOTE } from '../src/onboarding/pipeline';
import type { OutlineV2 } from '../src/types';

let db: PGlite;
before(async () => {
  // Keep both writers deterministic regardless of local feature switches.
  process.env.EPISODE_PLANNER = '';
  process.env.EPISODE_PLANNER_V2_USERS = '';
  process.env.ENABLE_APPETITE = 'false';
  process.env.ENABLE_LEARNING = 'false';
  process.env.ANSWERS_IN_EPISODES = 'false';
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});
after(async () => { await db?.close(); });

const usage = { inputTokens: 1, outputTokens: 1 };
const summary = async () => ({ text: 'A short week.', usage: { promptTokens: 1, completionTokens: 1 } });
const embed = async () => new Array(3072).fill(0);
const tts = async (): Promise<Buffer> => { throw new Error('speech must be skipped'); };
const v2Deps: PodcastV2Deps = {
  gather: async (userId) => ({
    contract: {
      userId, asOf: '2026-10-22', answers: [], silent: [], whys: [], goals: [], shifts: [],
      time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] },
      patterns: [{ kind: 'pattern', id: 'p1', label: 'skips the saturday run after a late friday', confidence: 0.9, instances: 5, firstSeenAt: '2026-09-01', lastSeenAt: '2026-10-20', trajectory: null, trajectoryDetail: null, register: 'stated' }],
    },
    saidVsDid: { goals: [], usage }, content: { groups: [], usage },
  }),
  hypotheses: async () => null,
  write: async (plan) => ({
    title: 'The late friday',
    sections: plan.items.map((i) => ({ id: i.id, register: i.register, kept: ['You skip the run after a late Friday.'], cut: [] })),
    stats: { sentences: 1, kept: 1, cut: 0, sectionsWithEvidence: 1, sections: 1, words: 8 },
    usage: { writer: usage, guard: usage },
  }),
  summarise: summary, embed, tts,
};
const outline: OutlineV2 = {
  theme: 'The late friday', estimatedMinutes: 3, historicalConnections: [], notRealizedYet: [], researchFindings: [],
  segments: [{ title: 'Friday', type: 'pattern', insightIds: [], goalIds: [], talkingPoints: ['the run'], estimatedSeconds: 60 }],
};
const legacyDeps: PodcastDeps = {
  script: async () => 'You skip the run after a late Friday.',
  titleDesc: async () => ({ data: { title: 'The late friday', description: 'A short week.', mood: 'reflective' }, usage: { promptTokens: 1, completionTokens: 1 } }),
  summarise: summary, embed, tts,
};

for (const writer of ['v2', 'legacy'] as const) {
  for (const kind of ['first', undefined] as const) {
    test(`${writer}: ${kind ?? 'omitted kind'} inserts generation_type ${kind ?? 'weekly'}`, async () => {
      const userId = await insertUser(db);
      const options: PodcastOptions = { userId, skipTTS: true, ...(kind ? { kind } : {}) };
      const result = writer === 'v2'
        ? await runPodcastV2(options, v2Deps)
        : await runPodcast({ ...options, outlineV1: outline, outlineV2: outline }, legacyDeps);
      assert.equal(result.outcome, 'made');
      assert.ok(result.episodeId);
      const { rows } = await db.query<{ id: string; generation_type: string; status: string }>(
        'SELECT id, generation_type, status FROM podcast_episodes WHERE user_id = $1', [userId],
      );
      assert.deepEqual(rows, [{ id: result.episodeId, generation_type: kind ?? 'weekly', status: 'ready' }]);
    });
  }
}

test('the onboarding default run calls the podcast dependency with kind first', async () => {
  const userId = await insertUser(db);
  const calls: PodcastOptions[] = [];
  const step = makeEpisodeStep({
    podcast: async (options) => {
      calls.push(options);
      return runPodcastV2({ ...options, skipTTS: true }, v2Deps);
    },
  });
  await step(userId);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { userId, kind: 'first', triggeredBy: 'cron', notes: FIRST_EPISODE_NOTE });
  const { rows } = await db.query<{ generation_type: string }>('SELECT generation_type FROM podcast_episodes WHERE user_id = $1', [userId]);
  assert.deepEqual(rows, [{ generation_type: 'first' }]);
});

// ── F347 (16 Nov 2026): the first episode is made from their onboarding answers ──

test('F347 v2: a first episode with answers on record and nothing else known is made from the answers, not a quiet week', async () => {
  const userId = await insertUser(db);
  await db.query(
    `INSERT INTO raw_content (user_id, content_type, content, metadata, authorship, processing_status, created_at) VALUES
       ($1, 'onboarding_answer', 'An app that listens to my week. Slower than I want.', '{"questionKey":"working.on","given":"voice"}', 'self', 'completed', NOW() - INTERVAL '2 minutes'),
       ($1, 'onboarding_answer', 'Sleeping enough.', '{"questionKey":"struggle","given":"voice"}', 'self', 'completed', NOW() - INTERVAL '1 minute')`,
    [userId],
  );
  const seen: { kinds: string[]; first?: boolean; hypothesesAsked: boolean } = { kinds: [], hypothesesAsked: false };
  const result = await runPodcastV2({ userId, skipTTS: true, kind: 'first' }, {
    ...v2Deps,
    // An inbox synced minutes ago: one machine-labelled pattern, nothing a person would say.
    gather: async (id) => {
      const g = await v2Deps.gather(id, new Date());
      return { ...g, contract: { ...g.contract, patterns: [{ ...g.contract.patterns[0]!, label: 'building — channel' }] } };
    },
    hypotheses: async () => { seen.hypothesesAsked = true; return null; },
    write: async (plan, options) => {
      seen.kinds = plan.items.map((i) => i.kind);
      seen.first = options?.listener?.first;
      assert.deepEqual(options?.rawLabels, ['building — channel']);
      assert.deepEqual(plan.items.map((i) => (i.facts as { said: string }).said), ['An app that listens to my week. Slower than I want.', 'Sleeping enough.']);
      return v2Deps.write(plan, options);
    },
  });
  assert.equal(result.outcome, 'made');
  assert.deepEqual(seen.kinds, ['own_words', 'own_words']);
  assert.equal(seen.first, true);
  assert.equal(seen.hypothesesAsked, false, 'no hypothesis call in front of the first episode');
});

test('F347 v2: a WEEKLY episode with only a machine-labelled pattern is a quiet week, never "building channel"', async () => {
  const userId = await insertUser(db);
  const result = await runPodcastV2({ userId, skipTTS: true }, {
    ...v2Deps,
    gather: async (id) => {
      const g = await v2Deps.gather(id, new Date());
      return { ...g, contract: { ...g.contract, patterns: [{ ...g.contract.patterns[0]!, label: 'building — channel' }] } };
    },
    write: async () => { throw new Error('nothing to write'); },
  });
  assert.equal(result.outcome, 'quiet_week');
});
