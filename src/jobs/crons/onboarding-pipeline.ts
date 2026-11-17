import type { CronJob } from './job';
import { runOnboardingPipeline } from '../onboarding-pipeline';

/**
 * The onboarding pipeline: every minute, move each new account toward its
 * first episode (answers -> first pass -> episode). Every 2 minutes until
 * 16 Nov 2026; a minute of the wait for the first episode was this tick (F341). Off unless
 * ENABLE_ONBOARDING_PIPELINE=true, so it can be switched on deliberately.
 */
export const onboardingPipeline: CronJob = {
  name: 'onboarding-pipeline',
  flag: 'ENABLE_ONBOARDING_PIPELINE',
  schedule: '* * * * *',
  label: 'onboarding pipeline (every minute)',
  run: () => runOnboardingPipeline(),
};
