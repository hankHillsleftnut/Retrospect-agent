import type { HttpGroup } from './group';
import { ingest } from './ingest';
import { podcasts } from './podcasts';
import { search } from './search';
import { settings } from './settings';
import { feedback } from './feedback';
import { people } from './people';
import { corrections } from './corrections';
import { actions } from './actions';
import { hypotheses } from './hypotheses';
import { conversation } from './conversation';
import { onboarding } from './onboarding';
import { notifications } from './notifications';
import { integrations } from './integrations';
import { briefs } from './briefs';
import { users } from './users';
import { portrait } from './portrait';
import { lineage } from './lineage';
import { understanding } from './understanding';

/**
 * The one ordered list of protected route groups (P.split.server). build-app.ts
 * mounts them in this order, each behind requireInternalSecret, after the open
 * routes (/public, /health, /runs) and before the root redirect. The order is
 * the order src/index.ts had the day before the split. A new group is one line
 * here, add-only.
 */
export const groups: readonly HttpGroup[] = [
  ingest,
  podcasts,
  search,
  settings,
  feedback,
  people,
  corrections,
  actions,
  hypotheses,
  conversation,
  onboarding,
  notifications,
  integrations,
  briefs,
  users,
  portrait,
  lineage,
  understanding,
];
