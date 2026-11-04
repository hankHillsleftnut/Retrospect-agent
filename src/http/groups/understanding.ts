import type { HttpGroup } from './group';
import { understandingRouter, claimsRouter } from '../../routes/understanding';

/** What Retro knows, and one belief with its evidence (BR.understanding): the backend's you doors are the callers. */
export const understanding: HttpGroup = {
  name: 'understanding',
  mounts: [
    { prefix: '/understanding', router: understandingRouter },
    { prefix: '/claims', router: claimsRouter },
  ],
};
