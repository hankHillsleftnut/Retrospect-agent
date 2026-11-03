import type { CronJob, RuntimeLoop } from './job';
import { dailyBrief } from './daily-brief';
import { materialArrivals } from './material-arrivals';
import { onboardingPipeline } from './onboarding-pipeline';
import { dailyIngestion } from './daily-ingestion';
import { weeklyPodcast } from './weekly-podcast';
import { questionResearch } from './question-research';
import { integrationWorker } from './integration-worker';
import { integrationScheduler } from './integration-scheduler';

export { envFlag } from './job';
export type { CronJob, RuntimeLoop } from './job';

/**
 * The one ordered cron table (P.split.server): the schedules src/index.ts had
 * the day before the split, in that order, each off unless its ENABLE_* flag
 * says `true`. A new job is one line here, add-only.
 */
export const crons: readonly CronJob[] = [
  dailyBrief,
  materialArrivals,
  onboardingPipeline,
  dailyIngestion,
  weeklyPodcast,
  questionResearch,
];

/** The in-process loops started at boot and stopped at shutdown, in order. */
export const runtimeLoops: readonly RuntimeLoop[] = [integrationWorker, integrationScheduler];

/** Every ENABLE_* switch the service reads, each once: tests pin this list. */
export const ENABLE_FLAGS: readonly string[] = [
  ...new Set([...crons.map((c) => c.flag), ...runtimeLoops.flatMap((l) => [l.flag, l.fallbackFlag])]),
];
