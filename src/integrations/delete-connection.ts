/**
 * Disconnecting a source ends its grant and deletes what it brought in (security sweep 15 Nov, P4).
 *
 * The `delete_connection_data` job, in this order:
 *   1. Revoke the OAuth grant at the provider (revokeConnectionGrant: a Google grant shared with another live
 *      Google connection is left alone, since revoking it would end that one too). The credentials are only
 *      deleted in step 3, so a failed revoke is retried with the token still there. On the job's last
 *      attempt the revoke is given up with a logged reason and the delete goes ahead: the person asked for
 *      their data gone, and a provider outage must not keep it forever.
 *   2. Remove the stored files (imports and assets). Any storage error stops the job before a row is deleted,
 *      so the retry still knows which files to remove.
 *   3. Delete the rows (`delete_integration_connection_data`: items, raw content, what was learned only from
 *      them, the connection and, by cascade, its credentials).
 *
 * The job runs on a disconnected connection (that is the point of it) and reads only the job's own ids.
 */
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { revokeConnectionGrant, type RevokeResult } from './revoke';

export interface DeleteConnectionJob {
  id: string;
  user_id: string;
  connection_id: string;
  attempt_count: number;
  max_attempts: number;
}

type StorageError = { message: string } | null;

export interface DeleteConnectionDeps {
  revoke: (userId: string, connectionId: string) => Promise<RevokeResult>;
  /** Files to remove, by bucket. */
  storedFiles: (connectionId: string) => Promise<Map<string, string[]>>;
  removeFiles: (bucket: string, paths: string[]) => Promise<StorageError>;
  deleteRows: (userId: string, connectionId: string) => Promise<void>;
  log: (line: Record<string, unknown>) => void;
}

export class RevokePendingError extends Error {
  constructor(public readonly result: RevokeResult | null, reason: string) {
    super(`Revoke not done yet, the token is kept for the retry: ${reason}`);
    this.name = 'RevokePendingError';
  }
}

export async function deleteConnectionData(job: DeleteConnectionJob, deps: DeleteConnectionDeps = defaultDeleteConnectionDeps): Promise<void> {
  const lastAttempt = job.attempt_count >= job.max_attempts;
  let result: RevokeResult | null = null;
  let failure: string | null = null;
  try {
    result = await deps.revoke(job.user_id, job.connection_id);
    if (result.failed > 0) failure = `${result.failed} grant(s) could not be revoked at the provider`;
  } catch (err) {
    failure = `the revoke step threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (failure !== null) {
    if (!lastAttempt) throw new RevokePendingError(result, failure);
    deps.log({
      event: 'integration_revoke_given_up', jobId: job.id, connectionId: job.connection_id,
      attempts: job.attempt_count, reason: `${failure}; last attempt, deleting the data anyway`,
    });
  } else if (result && result.skipped > 0) {
    deps.log({
      event: 'integration_revoke_skipped', jobId: job.id, connectionId: job.connection_id,
      skipped: result.skipped, reason: 'the provider grant could not be sent (app credentials missing or refused, or no usable token)',
    });
  }

  for (const [bucket, paths] of await deps.storedFiles(job.connection_id)) {
    if (paths.length === 0) continue;
    const error = await deps.removeFiles(bucket, paths);
    if (error) throw new Error(`Delete integration files failed (${bucket}): ${error.message}`);
  }

  await deps.deleteRows(job.user_id, job.connection_id);
  deps.log({ event: 'integration_connection_deleted', jobId: job.id, connectionId: job.connection_id, revoked: result?.revoked ?? 0 });
}

export const defaultDeleteConnectionDeps: DeleteConnectionDeps = {
  revoke: (userId, connectionId) => revokeConnectionGrant(userId, connectionId),
  storedFiles: async (connectionId) => {
    const [imports, assets] = await Promise.all([
      supabase.from(Tables.INTEGRATION_IMPORTS).select('storage_path').eq('connection_id', connectionId),
      supabase.from(Tables.SOURCE_ASSETS).select('storage_bucket,storage_path').eq('connection_id', connectionId),
    ]);
    if (imports.error) throw new Error(`Load integration imports failed: ${imports.error.message}`);
    if (assets.error) throw new Error(`Load integration assets failed: ${assets.error.message}`);
    const byBucket = new Map<string, string[]>();
    const add = (bucket: string, path: unknown) => {
      if (typeof path === 'string' && path) byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), path]);
    };
    for (const row of imports.data ?? []) add('integration-imports', (row as { storage_path?: unknown }).storage_path);
    for (const row of assets.data ?? []) {
      const asset = row as { storage_bucket?: unknown; storage_path?: unknown };
      if (typeof asset.storage_bucket === 'string') add(asset.storage_bucket, asset.storage_path);
    }
    return byBucket;
  },
  removeFiles: async (bucket, paths) => (await supabase.storage.from(bucket).remove(paths)).error,
  deleteRows: async (userId, connectionId) => {
    const { error } = await supabase.rpc('delete_integration_connection_data', { p_user_id: userId, p_connection_id: connectionId });
    if (error) throw new Error(`Delete integration data failed: ${error.message}`);
  },
  log: (line) => console.log(JSON.stringify(line)),
};
