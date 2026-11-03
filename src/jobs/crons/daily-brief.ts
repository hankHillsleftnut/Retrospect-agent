import type { CronJob } from './job';
import { runDailyBriefs, checkDailyBriefs } from '../daily-brief';

/**
 * The daily brief: 8am UTC for each person who switched it on. Off unless
 * ENABLE_DAILY_BRIEF=true; each person's switch is also off by default.
 */
export const dailyBrief: CronJob = {
  name: 'daily-brief',
  flag: 'ENABLE_DAILY_BRIEF',
  schedule: '0 8 * * *',
  label: 'daily brief (8am UTC, for people who switched it on)',
  run: runDailyBriefs,
};

export const dailyBriefCatchUp: CronJob = {
  name: 'daily-brief-catch-up',
  flag: 'ENABLE_DAILY_BRIEF',
  schedule: '0 9 * * *',
  label: 'daily brief catch-up (9am UTC)',
  run: runDailyBriefs,
};

export const dailyBriefWatchdog: CronJob = {
  name: 'daily-brief-watchdog',
  flag: 'ENABLE_DAILY_BRIEF',
  schedule: '0 10 * * *',
  label: 'daily brief watchdog (10am UTC)',
  run: checkDailyBriefs,
};
