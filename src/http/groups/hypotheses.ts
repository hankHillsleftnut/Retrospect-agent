import type { HttpGroup } from './group';
import { hypothesesRouter } from '../../routes/hypotheses';

/** Hypotheses: pending, confirmed, dismissed. */
export const hypotheses: HttpGroup = {
  name: 'hypotheses',
  mounts: [
    { prefix: '/hypotheses', router: hypothesesRouter },
  ],
};
