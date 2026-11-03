import type { CronJob } from './job';
import { runOnboardingPipeline } from '../onboarding-pipeline';

/**
 * The onboarding pipeline: every 2 minutes, move each new account one step
 * toward its first episode (read -> first pass -> episode). Off unless
 * ENABLE_ONBOARDING_PIPELINE=true, so it can be switched on deliberately.
 */
export const onboardingPipeline: CronJob = {
  name: 'onboarding-pipeline',
  flag: 'ENABLE_ONBOARDING_PIPELINE',
  schedule: '*/2 * * * *',
  label: 'onboarding pipeline (every 2 minutes)',
  run: () => runOnboardingPipeline(),
};
