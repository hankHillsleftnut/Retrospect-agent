import type { HttpGroup } from './group';
import { portraitRouter } from '../../routes/portrait';

/** The portrait the brain draws of a person. */
export const portrait: HttpGroup = {
  name: 'portrait',
  mounts: [
    { prefix: '/portrait', router: portraitRouter },
  ],
};
