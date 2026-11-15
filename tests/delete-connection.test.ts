/**
 * Security sweep 15 Nov, P4: disconnecting a source revokes its grant at the provider, then removes its
 * files, then deletes its rows (and, by cascade, the token). The token is never deleted before the revoke
 * succeeds or is given up, on the job's last attempt, with a logged reason; a storage error stops the job
 * before any row goes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deleteConnectionData, RevokePendingError, type DeleteConnectionDeps, type DeleteConnectionJob } from '../src/integrations/delete-connection';
import { revokeConnectionGrant, type RevokeDeps, type RevokeResult } from '../src/integrations/revoke';

const job = (attempt: number, max = 10): DeleteConnectionJob => ({ id: 'job-1', user_id: 'u', connection_id: 'c', attempt_count: attempt, max_attempts: max });

function fakes(opts: { revoke?: RevokeResult | Error; storageError?: string } = {}) {
  const steps: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const deps: DeleteConnectionDeps = {
    revoke: async () => {
      steps.push('revoke');
      const r = opts.revoke ?? { revoked: 1, failed: 0, skipped: 0 };
      if (r instanceof Error) throw r;
      return r;
    },
    storedFiles: async () => new Map([['integration-imports', ['u/a.zip']], ['source-assets', ['u/b.png']], ['empty', []]]),
    removeFiles: async (bucket) => { steps.push(`remove ${bucket}`); return opts.storageError ? { message: opts.storageError } : null; },
    deleteRows: async () => { steps.push('rows'); },
    log: (line) => logs.push(line),
  };
  return { deps, steps, logs };
}

test('revoke first, then the files, then the rows (which take the token with them)', async () => {
  const { deps, steps, logs } = fakes();
  await deleteConnectionData(job(1), deps);
  assert.deepEqual(steps, ['revoke', 'remove integration-imports', 'remove source-assets', 'rows']);
  assert.equal(logs.at(-1)?.event, 'integration_connection_deleted');
});

test('a failed revoke keeps the token: the job retries and deletes nothing', async () => {
  for (const revoke of [{ revoked: 0, failed: 1, skipped: 0 }, new Error('provider down')]) {
    const { deps, steps } = fakes({ revoke });
    await assert.rejects(deleteConnectionData(job(3), deps), RevokePendingError);
    assert.deepEqual(steps, ['revoke'], 'no file and no row (so no token) was deleted');
  }
});

test('on the last attempt the revoke is given up with a logged reason, and the data is deleted', async () => {
  const { deps, steps, logs } = fakes({ revoke: new Error('provider down') });
  await deleteConnectionData(job(10, 10), deps);
  assert.deepEqual(steps, ['revoke', 'remove integration-imports', 'remove source-assets', 'rows']);
  const given = logs.find((l) => l.event === 'integration_revoke_given_up');
  assert.ok(given, 'the give-up is logged');
  assert.match(String(given.reason), /provider down; last attempt/);
});

test('a revoke that could not be sent is logged, never counted as revoked', async () => {
  const { deps, logs } = fakes({ revoke: { revoked: 0, failed: 0, skipped: 1 } });
  await deleteConnectionData(job(1), deps);
  assert.ok(logs.some((l) => l.event === 'integration_revoke_skipped'));
  assert.equal(logs.at(-1)?.revoked, 0);
});

test('a storage error stops the job before any row is deleted', async () => {
  const { deps, steps } = fakes({ storageError: 'bucket offline' });
  await assert.rejects(deleteConnectionData(job(1), deps), /bucket offline/);
  assert.equal(steps.includes('rows'), false);
});

test('a Google grant shared only with connections that are also disconnecting is revoked', async () => {
  const revoked: string[] = [];
  const deps: RevokeDeps = {
    listConnections: async () => [{ id: 'a', provider_id: 'gmail', status: 'disconnected' }, { id: 'b', provider_id: 'youtube', status: 'disconnected' }],
    loadCredentials: async () => ({ refresh_token: 'rt-shared' }),
    revokeGoogleToken: async (t) => { revoked.push(t); return true; },
  };
  assert.deepEqual(await revokeConnectionGrant('u', 'b', deps), { revoked: 1, failed: 0, skipped: 0 });
  assert.deepEqual(revoked, ['rt-shared']);
  // A live sibling still keeps it.
  const live: RevokeDeps = { ...deps, listConnections: async () => [{ id: 'a', provider_id: 'gmail', status: 'connected' }, { id: 'b', provider_id: 'youtube', status: 'disconnected' }] };
  assert.deepEqual(await revokeConnectionGrant('u', 'b', live), { revoked: 0, failed: 0, skipped: 0 });
});
