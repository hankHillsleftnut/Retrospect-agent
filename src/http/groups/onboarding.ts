import type { HttpGroup } from './group';
import { onboardingRouter } from '../../routes/onboarding';

/** First run: the onboarding pipeline's steps and reads. */
export const onboarding: HttpGroup = {
  name: 'onboarding',
  mounts: [
    { prefix: '/onboarding', router: onboardingRouter },
  ],
};
