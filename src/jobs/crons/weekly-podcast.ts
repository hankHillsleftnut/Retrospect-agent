import type { CronJob } from './job';
import { runWeeklyPodcasts } from '../weekly-podcast';

/**
 * The weekly podcast at 6 AM UTC on Sundays: the sole source of weekly episodes
 * since the legacy backend's weekly-podcast cron was disabled. Behind
 * ENABLE_AGENT_CRONS, with daily ingestion.
 */
export const weeklyPodcast: CronJob = {
  name: 'weekly-podcast',
  flag: 'ENABLE_AGENT_CRONS',
  schedule: '0 6 * * 0',
  label: 'weekly podcast (Sun 6am UTC)',
  run: () => runWeeklyPodcasts(),
};
