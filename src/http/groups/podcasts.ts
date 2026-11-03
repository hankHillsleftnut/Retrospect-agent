import type { HttpGroup } from './group';
import { podcastsRouter } from '../../routes/podcasts';

/** Weekly and first episodes: make, read, audio. */
export const podcasts: HttpGroup = {
  name: 'podcasts',
  mounts: [
    { prefix: '/podcasts', router: podcastsRouter },
  ],
};
