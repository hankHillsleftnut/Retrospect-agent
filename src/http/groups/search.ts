import type { HttpGroup } from './group';
import { searchRouter } from '../../routes/search';

/** Search over what the brain knows. */
export const search: HttpGroup = {
  name: 'search',
  mounts: [
    { prefix: '/search', router: searchRouter },
  ],
};
