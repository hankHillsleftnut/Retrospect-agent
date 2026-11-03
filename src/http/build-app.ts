import express from 'express';
import cors from 'cors';
import path from 'path';
import { requireInternalSecret, requireInternalSecretOrLocalDev } from '../middleware/internal-auth';
import { healthRouter } from '../routes/health';
import { runsRouter } from '../routes/runs';
import { groups } from './groups';

/**
 * The brain's HTTP app, without listening (P.split.server), so a test can walk
 * what is mounted. Open routes first, then every group in groups/index.ts
 * behind the internal secret, then the root redirect and the error handler.
 * src/index.ts builds it, listens and runs the crons.
 */
export function buildApp(): express.Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  // src/public (copied next to dist/src by the build).
  const publicDir = path.join(__dirname, '..', 'public');
  app.use('/public', express.static(publicDir));

  // Open route: health checks. The developer /runs dashboard needs the internal
  // secret, except from localhost outside production (M14 B0.7).
  app.use('/health', healthRouter);
  app.use('/runs', requireInternalSecretOrLocalDev, runsRouter);

  app.get('/podcast-test', (_req, res) => {
    res.sendFile(path.join(publicDir, 'podcast-test.html'));
  });

  // Protected routes: require the shared INTERNAL_API_SECRET header set by the
  // existing retrospect-api backend's agent-client.
  for (const group of groups) {
    for (const { prefix, router } of group.mounts) app.use(prefix, requireInternalSecret, router);
  }

  app.get('/', (_req, res) => {
    res.redirect('/runs');
  });

  app.use(
    (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      console.error('[unhandled]', err);
      res.status(500).json({ error: err.message });
    }
  );

  return app;
}
