import type { Router } from 'express';

/**
 * One area's routers on the brain's HTTP app (P.split.server). build-app.ts
 * mounts every `mounts` entry as `app.use(prefix, requireInternalSecret, router)`
 * in the order groups/index.ts lists them, so no group can forget the guard:
 * every prefix here is reachable only with the shared INTERNAL_API_SECRET
 * header the backend's agent-client sets. tests/http-registry.test.ts walks the
 * live app and holds the two equal. A new router is one entry here; a new area
 * is one file here and one line in groups/index.ts.
 */
export interface HttpGroup {
  readonly name: string;
  readonly mounts: ReadonlyArray<{ readonly prefix: string; readonly router: Router }>;
}
