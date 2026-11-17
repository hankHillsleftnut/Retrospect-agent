import { peopleWithMaterialSince } from './people-with-material';
import { runPodcast } from '../pipelines/podcast';
import { checkDailySpend } from '../pipelines/spend-guard';

/**
 * Weekly cron job — generates a podcast for every user with anything new in
 * the last 14 days.
 *
 * It used to require an *insight* in that window. Facts-only reading (#31)
 * writes no insights, so that rule would have quietly ended weekly episodes for
 * everyone (found 19 October 2026). New material of any kind is the signal now.
 */
export async function runWeeklyPodcasts(): Promise<void> {
  const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();

  // Every person with new material, not the first 1,000 rows of it (audit C2, B201).
  let userIds: string[];
  try {
    userIds = await peopleWithMaterialSince(since);
  } catch (err) {
    console.error('[weekly-podcast] Failed to query users:', err instanceof Error ? err.message : err);
    return;
  }
  console.log(`[weekly-podcast] ${userIds.length} eligible users`);

  for (const userId of userIds) {
    try {
      const spend = await checkDailySpend(userId);
      if (!spend.allowed) {
        console.warn(`[weekly-podcast] user=${userId} skipped: ${spend.message}`);
        continue;
      }
      const result = await runPodcast({ userId, triggeredBy: 'cron' });
      console.log(
        `[weekly-podcast] user=${userId} episode=${result.episodeId} title="${result.title}"`
      );
    } catch (err) {
      console.error(`[weekly-podcast] user=${userId} failed:`, err instanceof Error ? err.message : err);
    }
  }
}
