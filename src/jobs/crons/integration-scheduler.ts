import type { RuntimeLoop } from './job';
import { startIntegrationSchedulerLoop } from '../integration-scheduler';

/** The in-process integration scheduler: on with ENABLE_INTEGRATION_SCHEDULER, else as ENABLE_INTEGRATION_RUNTIME says. */
export const integrationScheduler: RuntimeLoop = {
  name: 'scheduler',
  flag: 'ENABLE_INTEGRATION_SCHEDULER',
  fallbackFlag: 'ENABLE_INTEGRATION_RUNTIME',
  start: () => startIntegrationSchedulerLoop(),
};
