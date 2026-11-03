import type { HttpGroup } from './group';
import { feedbackRouter } from '../../routes/feedback';

/** Episode and claim feedback. */
export const feedback: HttpGroup = {
  name: 'feedback',
  mounts: [
    { prefix: '/feedback', router: feedbackRouter },
  ],
};
