import { envFlag } from './job';
import type { CronJob, RuntimeLoop } from './job';
import { dailyBrief, dailyBriefCatchUp, dailyBriefWatchdog } from './daily-brief';
import { materialArrivals } from './material-arrivals';
import { onboardingPipeline } from './onboarding-pipeline';
import { dailyIngestion } from './daily-ingestion';
import { weeklyPodcast, weeklyPodcastCatchUp } from './weekly-podcast';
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
  dailyBriefCatchUp,
  dailyBriefWatchdog,
  materialArrivals,
  onboardingPipeline,
  dailyIngestion,
  weeklyPodcast,
  questionResearch,
  weeklyPodcastCatchUp,
];

/** The in-process loops started at boot and stopped at shutdown, in order. */
export const runtimeLoops: readonly RuntimeLoop[] = [integrationWorker, integrationScheduler];

/** Every ENABLE_* switch the service reads, each once: tests pin this list. */
export const ENABLE_FLAGS: readonly string[] = [
  ...new Set([...crons.map((c) => c.flag), ...runtimeLoops.flatMap((l) => [l.flag, l.fallbackFlag])]),
];

/**
 * The `name` of every cron job whose flag is on, in table order (BR.material-on):
 * what `/health` shows so a deploy's switches can be read from outside. Names
 * only, never a value and never any other env key.
 */
export function cronsOn(env: NodeJS.ProcessEnv = process.env): string[] {
  return crons.filter((job) => envFlag(job.flag, false, env)).map((job) => job.name);
}

/** The same for the runtime loops: `flag`, else `fallbackFlag` decides. */
export function loopsOn(env: NodeJS.ProcessEnv = process.env): string[] {
  return runtimeLoops
    .filter((loop) => envFlag(loop.flag, envFlag(loop.fallbackFlag, false, env), env))
    .map((loop) => loop.name);
}
