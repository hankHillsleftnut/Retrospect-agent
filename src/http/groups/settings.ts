import type { HttpGroup } from './group';
import { settingsRouter } from '../../routes/settings';
import { preferencesRouter } from '../../routes/preferences';

/** Per-person settings and preferences. */
export const settings: HttpGroup = {
  name: 'settings',
  mounts: [
    { prefix: '/settings', router: settingsRouter },
    { prefix: '/preferences', router: preferencesRouter },
  ],
};
