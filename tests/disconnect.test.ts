/**
 * Security sweep 15 Nov, P4, with founder decision F266: "If they disconnect a source, it should just stop
 * streaming information to it, but don't disconnect, don't get rid of any of the information."
 *
 * Runs on the real migrations (PGlite). After a disconnect: the scheduler finds nothing to sync, queued syncs
 * are cancelled, the grant was revoked, the stored token is gone, and every other row the person has is
 * exactly as it was.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { defaultDisconnectDeps, disconnectConnection, type DisconnectDeps } from '../src/integrations/disconnect';
import { revokeConnectionGrant, type RevokeDeps } from '../src/integrations/revoke';
import { storeRefreshedCredentials } from '../src/connectors/oauth-http';
import { processIntegrationBatch } from '../src/pipelines/integration-sync';
import { executeJob } from '../src/jobs/integration-worker';
import { scheduleDueConnections } from '../src/jobs/integration-scheduler';
import type { IntegrationJob } from '../src/types';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;

async function connectedSource(user: string, provider = 'google_docs') {
  const connection = await one(
    `INSERT INTO integration_connections (user_id, provider_id, collection_mode, status) VALUES ($1, $2, 'oauth_api', 'connected') RETURNING id`, [user, provider]);
  await db.query(`INSERT INTO integration_credentials (user_id, connection_id, encrypted_credentials, encrypted_data_key, key_id) VALUES ($1, $2, 'sealed', 'sealed-key', 'k1')`, [user, connection]);
  await db.query(`INSERT INTO integration_jobs (user_id, connection_id, job_type, status) VALUES ($1, $2, 'incremental_sync', 'queued'), ($1, $2, 'initial_backfill', 'completed')`, [user, connection]);
  await db.query(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'journal_entry', 'a doc they wrote', $2::jsonb)`, [user, JSON.stringify({ connection_id: connection })]);
  return connection;
}

/** Row counts of every public table with a user_id, for one person, except the one the disconnect empties. */
async function everythingElse(user: string): Promise<Record<string, string>> {
  const { rows: tables } = await db.query<{ table_name: string }>(
    `SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND c.column_name = 'user_id' AND t.table_type = 'BASE TABLE' AND c.table_name <> 'integration_credentials'`);
  const out: Record<string, string> = {};
  for (const { table_name } of tables) {
    const { rows } = await db.query<{ n: string; digest: string }>(
      `SELECT count(*)::text AS n, coalesce(md5(string_agg(to_jsonb(x)::text, ',' ORDER BY to_jsonb(x)::text)), '') AS digest
       FROM (SELECT * FROM "${table_name}" WHERE user_id = $1) x`, [user]);
    out[table_name] = `${rows[0]!.n}:${rows[0]!.digest}`;
  }
  return out;
}

function withRevoke(revoke: DisconnectDeps['revoke']): DisconnectDeps & { logs: Record<string, unknown>[] } {
  const logs: Record<string, unknown>[] = [];
  return { ...defaultDisconnectDeps, revoke, log: (l) => logs.push(l), logs };
}

test('disconnect: no more syncs, the token is gone, and the data is untouched (F266)', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const revoked: string[] = [];
  const deps = withRevoke(async (_u, c) => { revoked.push(c); return { revoked: 1, failed: 0, skipped: 0 }; });

  const dataBefore = await everythingElse(user);
  const result = await disconnectConnection(user, connection, deps);
  assert.equal(result.outcome, 'disconnected');
  assert.deepEqual(revoked, [connection], 'the grant was revoked at the provider');

  // No new syncs: the scheduler only picks `connected`, and the queued sync was cancelled.
  const { rows: due } = await db.query(`SELECT id FROM integration_connections WHERE status = 'connected' AND user_id = $1`, [user]);
  assert.equal(due.length, 0);
  const { rows: jobs } = await db.query<{ job_type: string; status: string }>(`SELECT job_type, status FROM integration_jobs WHERE connection_id = $1 ORDER BY job_type`, [connection]);
  assert.deepEqual(jobs, [{ job_type: 'incremental_sync', status: 'cancelled' }, { job_type: 'initial_backfill', status: 'completed' }].sort((a, b) => a.job_type.localeCompare(b.job_type)));

  // The token is gone.
  const { rows: tokens } = await db.query(`SELECT 1 FROM integration_credentials WHERE connection_id = $1`, [connection]);
  assert.equal(tokens.length, 0);

  // The data is untouched: every row the person has, apart from the token, the connection's status and the
  // cancelled job, is byte for byte as before.
  const dataAfter = await everythingElse(user);
  for (const table of Object.keys(dataBefore)) {
    if (table === 'integration_connections' || table === 'integration_jobs') continue;
    assert.equal(dataAfter[table], dataBefore[table], `${table} changed on disconnect`);
  }
  const { rows: kept } = await db.query(`SELECT 1 FROM raw_content WHERE user_id = $1 AND content = 'a doc they wrote'`, [user]);
  assert.equal(kept.length, 1, 'what the source brought in is still there');
  const { rows: conn } = await db.query(`SELECT 1 FROM integration_connections WHERE id = $1`, [connection]);
  assert.equal(conn.length, 1, 'the connection row stays (its data hangs off it)');
});

test('a failed revoke still deletes the token, and the reason is logged', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const deps = withRevoke(async () => { throw new Error('provider down'); });
  await disconnectConnection(user, connection, deps);
  const { rows } = await db.query(`SELECT 1 FROM integration_credentials WHERE connection_id = $1`, [connection]);
  assert.equal(rows.length, 0);
  const note = deps.logs.find((l) => l.event === 'integration_disconnect_revoke_not_done');
  assert.match(String(note?.reason), /provider down/);
});

test("someone else's connection, or none, is not found and nothing changes", async () => {
  const owner = await insertUser(db);
  const other = await insertUser(db);
  const connection = await connectedSource(owner);
  const deps = withRevoke(async () => { throw new Error('must not be called'); });
  assert.deepEqual(await disconnectConnection(other, connection, deps), { outcome: 'not_found' });
  const { rows } = await db.query<{ status: string }>(`SELECT status FROM integration_connections WHERE id = $1`, [connection]);
  assert.equal(rows[0]!.status, 'connected');
  const { rows: tokens } = await db.query(`SELECT 1 FROM integration_credentials WHERE connection_id = $1`, [connection]);
  assert.equal(tokens.length, 1);
});

test('a Google grant still used by another live Google connection is kept; the last disconnect revokes it', async () => {
  const revoked: string[] = [];
  const deps: RevokeDeps = {
    listConnections: async () => [{ id: 'a', provider_id: 'gmail', status: 'connected' }, { id: 'b', provider_id: 'youtube', status: 'disconnected' }],
    loadCredentials: async () => ({ refresh_token: 'rt-shared' }),
    revokeGoogleToken: async (t) => { revoked.push(t); return true; },
  };
  assert.deepEqual(await revokeConnectionGrant('u', 'b', deps), { revoked: 0, failed: 0, skipped: 0 });
  const last: RevokeDeps = { ...deps, listConnections: async () => [{ id: 'a', provider_id: 'gmail', status: 'disconnected' }, { id: 'b', provider_id: 'youtube', status: 'disconnected' }] };
  assert.deepEqual(await revokeConnectionGrant('u', 'a', last), { revoked: 1, failed: 0, skipped: 0 });
  assert.deepEqual(revoked, ['rt-shared']);
});

test('review L1: a sync already running when the person disconnects cannot write a refreshed token back', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const context = { userId: user, connectionId: connection, providerId: 'google_docs', cursor: {}, payload: {} };
  const writes: string[] = [];
  // Before the disconnect the refresh is stored (real status lookup, fake vault write).
  const real = async (id: string) => (await db.query<{ status: string }>(`SELECT status FROM integration_connections WHERE id = $1`, [id])).rows[0]?.status ?? null;
  assert.equal(await storeRefreshedCredentials(context, { access_token: 'a' }, undefined, { status: real, store: async () => { writes.push('store'); }, forget: async () => { writes.push('forget'); } }), true);
  await disconnectConnection(user, connection, withRevoke(async () => ({ revoked: 1, failed: 0, skipped: 0 })));
  // The sync finishes its refresh after the disconnect: nothing is written, and the token stays gone.
  assert.equal(await storeRefreshedCredentials(context, { access_token: 'b' }, undefined, { status: real, store: async () => { writes.push('store'); }, forget: async () => { writes.push('forget'); } }), false);
  assert.equal(await storeRefreshedCredentials(context, { access_token: 'c' }, undefined), false, 'the default status lookup refuses too');
  assert.deepEqual(writes, ['store']);
  const { rows } = await db.query(`SELECT 1 FROM integration_credentials WHERE connection_id = $1`, [connection]);
  assert.equal(rows.length, 0);
});

const TOKEN_ROW = `INSERT INTO integration_credentials (user_id, connection_id, encrypted_credentials, encrypted_data_key, key_id) VALUES ($1, $2, 'sealed', 'sealed-key', 'k1')`;

test('PR #171 review: a disconnect that lands while the refreshed token is being written leaves no token', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const context = { userId: user, connectionId: connection, providerId: 'google_docs', cursor: {}, payload: {} };
  // The status check passes, then the disconnect runs inside the slow write, then the upsert lands.
  const stored = await storeRefreshedCredentials(context, { access_token: 'a' }, undefined, {
    status: async (id) => (await db.query<{ status: string }>(`SELECT status FROM integration_connections WHERE id = $1`, [id])).rows[0]?.status ?? null,
    store: async () => {
      await disconnectConnection(user, connection, withRevoke(async () => ({ revoked: 1, failed: 0, skipped: 0 })));
      await db.query(TOKEN_ROW, [user, connection]);
    },
    forget: defaultDisconnectDeps.deleteToken,
  });
  assert.equal(stored, false);
  const { rows } = await db.query(`SELECT 1 FROM integration_credentials WHERE connection_id = $1`, [connection]);
  assert.equal(rows.length, 0, 'the token the upsert put back is gone again');
});

test('PR #171 review: a sync that finishes after the disconnect does not reconnect the source', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const batch = { userId: user, providerId: 'google_docs', collectionMode: 'oauth_api' as const, runType: 'incremental_sync' as const, cursorBefore: {}, cursorAfter: { page: 2 }, items: [] };
  // The disconnect lands mid-run: after the batch has loaded its connection, as its sync run row is made.
  const from = supabase.from;
  let landed = false;
  Object.assign(supabase, { from: (table: string) => {
    const builder = (from as unknown as (t: string) => Record<string, unknown>)(table);
    if (table !== 'integration_sync_runs' || landed) return builder;
    landed = true;
    const insert = builder.insert as (...a: unknown[]) => unknown;
    return { ...builder, insert: (...a: unknown[]) => {
      const chain = insert.apply(builder, a) as { select: (c: string) => { single: () => Promise<unknown> } };
      return { select: (c: string) => ({ single: async () => {
        await disconnectConnection(user, connection, withRevoke(async () => ({ revoked: 1, failed: 0, skipped: 0 })));
        return chain.select(c).single();
      } }) };
    } };
  } });
  try {
    await processIntegrationBatch(batch as never);
  } finally {
    Object.assign(supabase, { from });
  }
  assert.equal(landed, true);
  const status = async () => (await db.query<{ status: string; disconnected_at: string | null }>(`SELECT status, disconnected_at FROM integration_connections WHERE id = $1`, [connection])).rows[0]!;
  assert.equal((await status()).status, 'disconnected');
  assert.notEqual((await status()).disconnected_at, null);
  // And a later batch for the stopped source is refused whole: nothing comes in, nothing is reconnected.
  await assert.rejects(processIntegrationBatch(batch as never), /Connection is disconnected/);
  assert.equal((await status()).status, 'disconnected');
  assert.notEqual((await status()).disconnected_at, null);
});

test('PR #171 review: a queued delete of the data survives the disconnect, and the worker still runs it', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const jobId = await one(`INSERT INTO integration_jobs (user_id, connection_id, job_type, status) VALUES ($1, $2, 'delete_connection_data', 'queued') RETURNING id`, [user, connection]);
  await disconnectConnection(user, connection, withRevoke(async () => ({ revoked: 1, failed: 0, skipped: 0 })));
  const { rows: jobs } = await db.query<{ job_type: string; status: string }>(`SELECT job_type, status FROM integration_jobs WHERE connection_id = $1 AND status IN ('queued', 'cancelled') ORDER BY job_type`, [connection]);
  assert.deepEqual(jobs, [{ job_type: 'delete_connection_data', status: 'queued' }, { job_type: 'incremental_sync', status: 'cancelled' }]);

  const job = (type: string) => ({ id: jobId, user_id: user, connection_id: connection, job_type: type, payload: {} }) as unknown as IntegrationJob;
  await assert.rejects(executeJob(job('incremental_sync')), /Connection is disconnected/);
  await executeJob(job('delete_connection_data'));
});

/** A query builder with some methods replaced; the rest still run on the real builder. */
function withOverride(builder: Record<string, unknown>, replaced: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(builder, { get: (target, key: string) => {
    if (key in replaced) return replaced[key];
    const value = target[key];
    return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
  } });
}

test('PR #171 review 2: a sync that fails after the disconnect leaves the source disconnected, not errored', async () => {
  const user = await insertUser(db);
  const connection = await connectedSource(user);
  const batch = { userId: user, providerId: 'google_docs', collectionMode: 'oauth_api' as const, runType: 'incremental_sync' as const, cursorBefore: {}, cursorAfter: { page: 2 }, items: [] };
  const from = supabase.from;
  let landed = false;
  Object.assign(supabase, { from: (table: string) => {
    const builder = (from as unknown as (t: string) => Record<string, unknown>)(table);
    // The run's sync state can't be saved: the batch fails fatally and takes its catch path.
    if (table === 'integration_sync_states') return withOverride(builder, { upsert: async () => ({ data: null, error: { message: 'forced failure' } }) });
    if (table !== 'integration_sync_runs' || landed) return builder;
    landed = true;
    const insert = builder.insert as (...a: unknown[]) => unknown;
    return { ...builder, insert: (...a: unknown[]) => {
      const chain = insert.apply(builder, a) as { select: (c: string) => { single: () => Promise<unknown> } };
      return { select: (c: string) => ({ single: async () => {
        await disconnectConnection(user, connection, withRevoke(async () => ({ revoked: 1, failed: 0, skipped: 0 })));
        return chain.select(c).single();
      } }) };
    } };
  } });
  try {
    await assert.rejects(processIntegrationBatch(batch as never), /forced failure/);
  } finally {
    Object.assign(supabase, { from });
  }
  assert.equal(landed, true);
  const { rows } = await db.query<{ status: string }>(`SELECT status FROM integration_connections WHERE id = $1`, [connection]);
  assert.equal(rows[0]!.status, 'disconnected');
});

test('PR #171 review 2: the scheduler\'s dead-letter sweep leaves a disconnected source disconnected; a live one still reads error', async () => {
  const user = await insertUser(db);
  const stopped = await connectedSource(user);
  const live = await connectedSource(user, 'notion');
  await disconnectConnection(user, stopped, withRevoke(async () => ({ revoked: 1, failed: 0, skipped: 0 })));
  await db.query(`INSERT INTO integration_jobs (user_id, connection_id, job_type, status) VALUES ($1, $2, 'oauth_sync', 'dead_letter'), ($1, $3, 'oauth_sync', 'dead_letter')`, [user, stopped, live]);
  // Nothing is due while this runs: only the sweep at the end is under test.
  // The due-connections read joins sync states, which the test database's query shim can't do: it
  // answers "nothing due", so only the dead-letter sweep at the end is under test.
  const from = supabase.from;
  Object.assign(supabase, { from: (table: string) => {
    const builder = (from as unknown as (t: string) => Record<string, unknown>)(table);
    if (table !== 'integration_connections') return builder;
    const select = builder.select as (c: string) => unknown;
    return withOverride(builder, { select: (c: string) => (c.includes('(') ? { eq: async () => ({ data: [], error: null }) } : select.call(builder, c)) });
  } });
  try {
    await scheduleDueConnections();
  } finally {
    Object.assign(supabase, { from });
  }
  const status = async (id: string) => (await db.query<{ status: string }>(`SELECT status FROM integration_connections WHERE id = $1`, [id])).rows[0]!.status;
  assert.equal(await status(stopped), 'disconnected');
  assert.equal(await status(live), 'error');
});

test('PR #171 review 2: a token that can\'t be removed after a mid-write disconnect is retried, then surfaced', async () => {
  const context = { userId: 'u', connectionId: 'c', providerId: 'google_docs', cursor: {}, payload: {} };
  const statuses = ['connected', 'disconnected'];
  let tries = 0;
  const once = await storeRefreshedCredentials(context, { access_token: 'a' }, undefined, {
    status: async () => statuses.shift() ?? 'disconnected', store: async () => undefined,
    forget: async () => { tries += 1; if (tries === 1) throw new Error('database blip'); } });
  assert.deepEqual([once, tries], [false, 2], 'the second try removed it');
  const errors: string[] = [];
  const error = console.error;
  console.error = (line: string) => { errors.push(line); };
  try {
    const again = ['connected', 'disconnected'];
    await assert.rejects(storeRefreshedCredentials(context, { access_token: 'a' }, undefined, {
      status: async () => again.shift() ?? 'disconnected', store: async () => undefined, forget: async () => { throw new Error('database down'); } }), /database down/);
  } finally {
    console.error = error;
  }
  assert.match(errors.join('\n'), /integration_disconnect_token_left/);
});
