import type { HttpGroup } from './group';
import { briefsRouter } from '../../routes/briefs';

/** The daily brief: make, read, the per-person switch. */
export const briefs: HttpGroup = {
  name: 'briefs',
  mounts: [
    { prefix: '/briefs', router: briefsRouter },
  ],
};
