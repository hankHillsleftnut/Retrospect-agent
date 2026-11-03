import type { HttpGroup } from './group';
import { peopleRouter } from '../../routes/people';

/** People the brain knows about. */
export const people: HttpGroup = {
  name: 'people',
  mounts: [
    { prefix: '/people', router: peopleRouter },
  ],
};
