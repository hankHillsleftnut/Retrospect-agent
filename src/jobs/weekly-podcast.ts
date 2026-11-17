import { peopleWithMaterialSince } from './people-with-material';
import { runPodcast } from '../pipelines/podcast';
import { checkDailySpend } from '../pipelines/spend-guard';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { selectAll } from '../db/paged';
import { FIRST_EPISODE_NOTE } from '../onboarding/pipeline';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The weekly run starts on Sunday at this hour, UTC (crons/weekly-podcast.ts). */
const WEEK_START_HOUR_UTC = 6;
/** A run still marked "running" after this long was cut off (a deploy, a crash): it is tried again. */
export const RUN_ABANDONED_MS = 30 * 60 * 1000;
/** Weekly runs one person gets in a week, failed ones included: a writer that keeps failing is not retried every hour. */
export const WEEKLY_TRIES = 2;

/** The start of this week's run: the latest Sunday 06:00 UTC at or before `now`. */
export function weekStart(now: Date): Date {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), WEEK_START_HOUR_UTC));
  start.setUTCDate(start.getUTCDate() - now.getUTCDay());
  if (start.getTime() > now.getTime()) start.setUTCDate(start.getUTCDate() - 7);
  return start;
}

export interface WeeklyRunRow { user_id: string; status: string; started_at: string; notes: string | null }

/**
 * Who this week's run is finished with, from the podcast runs the cron has
 * started since the week began: a completed run (an episode, or a quiet week:
 * both are an answer), a run going right now, or WEEKLY_TRIES runs of any
 * kind. First episodes are the onboarding pipeline's and do not count.
 */
export function doneThisWeek(rows: WeeklyRunRow[], now: Date): Set<string> {
  const done = new Set<string>();
  const tries = new Map<string, number>();
  for (const r of rows) {
    if ((r.notes ?? '').includes(FIRST_EPISODE_NOTE)) continue;
    const n = (tries.get(r.user_id) ?? 0) + 1;
    tries.set(r.user_id, n);
    const runningNow = r.status === 'running' && now.getTime() - new Date(r.started_at).getTime() < RUN_ABANDONED_MS;
    if (r.status === 'completed' || runningNow || n >= WEEKLY_TRIES) done.add(r.user_id);
  }
  return done;
}

export interface WeeklyDeps {
  now?: () => Date;
  /** People with material in the 14 days before the week began. */
  eligible?: (since: string, before: string) => Promise<string[]>;
  /** The cron's podcast runs since the week began. */
  runs?: (since: string) => Promise<WeeklyRunRow[]>;
  maySpend?: (userId: string) => Promise<{ allowed: boolean; message?: string }>;
  make?: (userId: string) => Promise<{ episodeId: string | null; title: string }>;
}

const runsSince = (since: string) => selectAll<WeeklyRunRow>((from, to) => supabase
  .from(Tables.PIPELINE_RUN_TRACES)
  .select('user_id,status,started_at,notes')
  .eq('kind', 'podcast')
  .eq('triggered_by', 'cron')
  .gte('started_at', since)
  .order('id')
  .range(from, to));

/**
 * Weekly cron job — generates a podcast for every user with anything new in
 * the 14 days before this week's run began (Sunday 6am UTC).
 *
 * It used to require an *insight* in that window. Facts-only reading (#31)
 * writes no insights, so that rule would have quietly ended weekly episodes for
 * everyone (found 19 October 2026). New material of any kind is the signal now.
 *
 * It can be run again in the same week and picks up where it stopped (review
 * of #175): everyone the week's run already did is skipped. The 6am tick and
 * the hourly catch-up ticks all call this; after a complete run a catch-up
 * makes nothing. Before, a run cut off by a deploy was never finished and the
 * people left got no episode that week.
 *
 * Returns how many people it made a run for, and how many it skipped as done.
 */
export async function runWeeklyPodcasts(deps: WeeklyDeps = {}): Promise<{ eligible: number; alreadyDone: number; ran: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const start = weekStart(now);
  const since = new Date(start.getTime() - 14 * DAY_MS).toISOString();
  const none = { eligible: 0, alreadyDone: 0, ran: 0 };

  // Every person with new material, not the first 1,000 rows of it (audit C2, B201).
  let userIds: string[];
  let done: Set<string>;
  try {
    userIds = await (deps.eligible ?? ((s: string, before: string) => peopleWithMaterialSince(s, { before })))(since, start.toISOString());
    done = doneThisWeek(await (deps.runs ?? runsSince)(start.toISOString()), now);
  } catch (err) {
    console.error('[weekly-podcast] Failed to query users:', err instanceof Error ? err.message : err);
    return none;
  }
  const todo = userIds.filter((id) => !done.has(id));
  console.log(`[weekly-podcast] ${userIds.length} eligible users, ${userIds.length - todo.length} already done this week, ${todo.length} to do`);

  const maySpend = deps.maySpend ?? checkDailySpend;
  const make = deps.make ?? ((userId: string) => runPodcast({ userId, triggeredBy: 'cron' }));
  let ran = 0;
  for (const userId of todo) {
    try {
      const spend = await maySpend(userId);
      if (!spend.allowed) {
        console.warn(`[weekly-podcast] user=${userId} skipped: ${spend.message}`);
        continue;
      }
      ran += 1;
      const result = await make(userId);
      console.log(
        `[weekly-podcast] user=${userId} episode=${result.episodeId} title="${result.title}"`
      );
    } catch (err) {
      console.error(`[weekly-podcast] user=${userId} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return { eligible: userIds.length, alreadyDone: userIds.length - todo.length, ran };
}
