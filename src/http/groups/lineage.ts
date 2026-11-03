import type { HttpGroup } from './group';
import { lineageRouter } from '../../routes/lineage';

/** Where an entry's words came from (BE1.6): the backend's `took` door is the caller. */
export const lineage: HttpGroup = {
  name: 'lineage',
  mounts: [
    { prefix: '/lineage', router: lineageRouter },
  ],
};
