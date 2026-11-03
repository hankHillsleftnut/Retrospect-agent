import type { HttpGroup } from './group';
import { correctionsRouter } from '../../routes/corrections';

/** "Not right": corrections, retractions and their confirm. */
export const corrections: HttpGroup = {
  name: 'corrections',
  mounts: [
    { prefix: '/corrections', router: correctionsRouter },
  ],
};
