import type { HttpGroup } from './group';
import { actionsRouter } from '../../routes/actions';

/** Actions the brain proposes or records. */
export const actions: HttpGroup = {
  name: 'actions',
  mounts: [
    { prefix: '/actions', router: actionsRouter },
  ],
};
