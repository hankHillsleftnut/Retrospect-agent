/**
 * The whole path once: an invented person's rows in a throwaway database, the real gather, reading,
 * writing and episode record, with the local Claude command line as the model. No voice is paid for.
 *   npx tsx scripts/story/end-to-end.ts [eli]
 */
import { readFileSync } from 'node:fs';
import { freshDatabase, insertUser } from '../../tests/support/fresh-database';
import { supabaseOnPglite } from '../../tests/support/supabase-on-pglite';
import { supabase } from '../../src/db/supabase';
import { config } from '../../src/config';
import { runPodcastV2, defaultPodcastV2Deps } from '../../src/pipelines/podcast-v2';
import { storyWeek } from '../../src/story/weekly-call';
import { cliModel, spent } from './cli-model';

const TYPE: Record<string, string> = { journal: 'journal_entry', session: 'conversation', calendar: 'calendar', health: 'healthkit', watched: 'youtube', docs: 'google_docs', chat: 'claude', saved: 'shared_link', email: 'gmail' };

async function main() {
  const f = JSON.parse(readFileSync(`tests/fixtures/story/${process.argv[2] ?? 'eli'}.json`, 'utf8'));
  const { db } = await freshDatabase();
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
  const userId = await insertUser(db);
  // Moved so the fixture's "today" is the real today, because the pipeline reads the clock.
  const shift = Date.now() - Date.parse(`${f.as_of}T12:00:00Z`);
  for (const e of f.evidence) {
    const at = new Date(Date.parse(`${e.date}T12:00:00Z`) + shift - 36e5).toISOString();
    await db.query(`INSERT INTO raw_content (user_id, content_type, content, content_date, created_at, authorship, metadata) VALUES ($1,$2,$3,$4,$4,$5,$6)`, [userId, TYPE[e.source], e.text, at, e.who === 'other' ? 'other' : 'self', JSON.stringify(e.source === 'chat' ? { role: 'user' } : e.source === 'watched' ? { relationship: 'watched' } : {})]);
  }
  process.env.STORY_USERS = userId;
  const m = cliModel(config.anthropic.writerModel);
  const r = await runPodcastV2({ userId, skipTTS: true }, { ...defaultPodcastV2Deps,
    gather: async () => ({ contract: { userId, asOf: '', answers: [], silent: [], patterns: [], whys: [], goals: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] } }, saidVsDid: { goals: [], usage: { inputTokens: 0, outputTokens: 0 } }, content: { groups: [], usage: { inputTokens: 0, outputTokens: 0 } } }),
    story: (id, o) => storyWeek(id, { ...o, tone: f.wants_to_be_spoken_to, models: { reader: m, skeptic: m, writer: m, checker: m } }),
    summarise: async (t) => ({ text: t, usage: { promptTokens: 0, completionTokens: 0 } }), embed: async () => new Array(3072).fill(0) });
  const saved = (await db.query<any>(`SELECT title, status, outline, metadata FROM podcast_episodes WHERE user_id = $1`, [userId])).rows;
  const guesses = (await db.query<any>(`SELECT question, status, jsonb_array_length(supports) AS rests_on FROM hypotheses WHERE user_id = $1`, [userId])).rows;
  console.log(`${r.outcome}: ${r.title}\n\n${r.script}\n\nsaved: ${JSON.stringify(saved)}\nguess kept: ${JSON.stringify(guesses)}\nlist cost $${spent.usd.toFixed(3)}, ${r.cost.map?.((c: any) => JSON.stringify(c)).join(' ') ?? JSON.stringify(r.cost)}`);
}
void main();
