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

/**
 * The weekly podcast's catch-up: every hour for the rest of Sunday (review of
 * #175). The 6am run is one long loop over everyone; a deploy part-way through
 * cut it off and nobody ran it again, so the people left got no episode that
 * week. runWeeklyPodcasts skips everyone this week's run already did, so a
 * catch-up tick after a complete run reads one list and makes nothing. It
 * takes the 6am job's lease: the two never run at once.
 */
export const weeklyPodcastCatchUp: CronJob = {
  name: 'weekly-podcast-catch-up',
  flag: 'ENABLE_AGENT_CRONS',
  schedule: '0 7-23 * * 0',
  label: 'weekly podcast catch-up (Sun hourly, 7am to 11pm UTC)',
  lease: 'weekly-podcast',
  run: () => runWeeklyPodcasts(),
};
