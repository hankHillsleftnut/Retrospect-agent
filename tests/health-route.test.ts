import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { healthRouter } from '../src/routes/health';

/**
 * GET /health carries `commit` and `builtAt` (BR.health-sha). Pinned here so a
 * later refactor of the handler cannot drop them silently. The database check
 * fails in tests (placeholder URL), which is fine: the stamp is there either way.
 */
test('GET /health answers with commit and builtAt, whatever the database says', async () => {
  const app = express();
  app.use('/health', healthRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.ok(['ok', 'degraded'].includes(String(body.status)));
    assert.equal(typeof body.commit, 'string');
    assert.ok((body.commit as string).length > 0, 'commit is a SHA or "unknown", never empty');
    assert.ok(body.builtAt === null || typeof body.builtAt === 'string');
    assert.ok('builtAt' in body, 'builtAt is always present');
  } finally {
    server.close();
  }
});
