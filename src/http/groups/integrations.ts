import type { HttpGroup } from './group';
import { integrationsRouter } from '../../routes/integrations';

/** Connected sources: OAuth, sync, worker and scheduler reads. */
export const integrations: HttpGroup = {
  name: 'integrations',
  mounts: [
    { prefix: '/integrations', router: integrationsRouter },
  ],
};
