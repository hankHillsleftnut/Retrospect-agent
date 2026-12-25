/** Forgetting an entry also takes the story's own words that stood on it: last week's summary, its step, and the guess. */
import type { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { STORY_FRAMEWORK, whole } from './gather';

/** Runs after the entry is gone. The reading side refuses these rows anyway (gather.ts); this removes the words at rest. */
export async function forgetStory(userId: string, entryId: string, db: Pick<typeof supabase, 'from'>): Promise<void> {
  const { data: eps, error } = await db.from(Tables.PODCAST_EPISODES).select('id,outline').eq('user_id', userId);
  if (error) throw new Error(`forgetStory: episodes ${error.code ?? 'failed'}`);
  for (const e of (eps ?? []) as Array<{ id: string; outline: { planner?: string; from?: string[] } | null }>) {
    if (e.outline?.planner !== 'story' || !e.outline.from?.includes(entryId)) continue;
    const { error: bad } = await db.from(Tables.PODCAST_EPISODES).update({ outline: { planner: 'story', forgotten: true } }).eq('id', e.id).eq('user_id', userId);
    if (bad) throw new Error(`forgetStory: outline ${bad.code ?? 'failed'}`);
  }
  const { data: gs, error: gErr } = await db.from('hypotheses').select('id,supports').eq('user_id', userId).eq('framework', STORY_FRAMEWORK);
  if (gErr) throw new Error(`forgetStory: guesses ${gErr.code ?? 'failed'}`);
  const gone = ((gs ?? []) as Array<{ id: string; supports: Array<{ kind: string; id: string; of?: number }> }>).filter((g) => !whole(g.supports)).map((g) => g.id);
  if (!gone.length) return;
  const { error: dErr } = await db.from('hypotheses').delete().eq('user_id', userId).in('id', gone);
  if (dErr) throw new Error(`forgetStory: delete ${dErr.code ?? 'failed'}`);
}
