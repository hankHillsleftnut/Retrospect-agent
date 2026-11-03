import type { RuntimeLoop } from './job';
import { startIntegrationWorkerLoop } from '../integration-worker';

/** The in-process integration worker: on with ENABLE_INTEGRATION_WORKER, else as ENABLE_INTEGRATION_RUNTIME says. */
export const integrationWorker: RuntimeLoop = {
  name: 'worker',
  flag: 'ENABLE_INTEGRATION_WORKER',
  fallbackFlag: 'ENABLE_INTEGRATION_RUNTIME',
  start: () => startIntegrationWorkerLoop(),
};
