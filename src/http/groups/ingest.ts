import type { HttpGroup } from './group';
import { ingestRouter } from '../../routes/ingest';
import { cook0Router } from '../../routes/cook0';

/** Ingestion: the backend's hand-off after an entry or first run's profile (/ingest/run), and the cook0 pass. */
export const ingest: HttpGroup = {
  name: 'ingest',
  mounts: [
    { prefix: '/ingest', router: ingestRouter },
    { prefix: '/cook0', router: cook0Router },
  ],
};
