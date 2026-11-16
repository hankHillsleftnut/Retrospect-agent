/**
 * Disconnecting a source stops it, and keeps everything it brought in (security sweep 15 Nov P4, founder
 * decision F266: "If they disconnect a source, it should just stop streaming information to it, but don't
 * disconnect, don't get rid of any of the information.").
 *
 * In order:
 *   1. The connection is marked disconnected: the scheduler only syncs `connected` ones, and the worker
 *      refuses a job for a disconnected one.
 *   2. Its queued jobs are cancelled, so nothing already waiting runs (all but a queued delete of its data,
 *      which the person asked for and the worker still runs for a disconnected source).
 *   3. The grant is revoked at the provider (revokeConnectionGrant: a Google grant still used by another
 *      live Google connection is left alone, since revoking it would stop that one too).
 *   4. The stored token is deleted, whether or not the provider took the revoke, so it is never used again.
 *      A revoke that failed is logged with its reason (the grant then lapses at the provider on its own).
 *
 * No item, raw content, fact or anything derived is touched. Deleting a source's data stays a separate,
 * explicit action (delete_integration_connection_data, also used by account deletion).
 */
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { revokeConnectionGrant, type RevokeResult } from './revoke';

export interface DisconnectDeps {
  markDisconnected(userId: string, connectionId: string, nowIso: string): Promise<boolean>;
  cancelQueuedJobs(connectionId: string): Promise<number>;
  revoke(userId: string, connectionId: string): Promise<RevokeResult>;
  deleteToken(userId: string, connectionId: string): Promise<void>;
  log(line: Record<string, unknown>): void;
  now(): number;
}

export type DisconnectResult =
  | { outcome: 'not_found' }
  | { outcome: 'disconnected'; cancelledJobs: number; revoke: RevokeResult | null; tokenDeleted: true };

export async function disconnectConnection(userId: string, connectionId: string, deps: DisconnectDeps = defaultDisconnectDeps): Promise<DisconnectResult> {
  if (!(await deps.markDisconnected(userId, connectionId, new Date(deps.now()).toISOString()))) return { outcome: 'not_found' };
  const cancelledJobs = await deps.cancelQueuedJobs(connectionId);

  let revoke: RevokeResult | null = null;
  let reason: string | null = null;
  try {
    revoke = await deps.revoke(userId, connectionId);
    if (revoke.failed > 0) reason = `${revoke.failed} grant(s) refused or unreachable at the provider`;
    else if (revoke.skipped > 0) reason = 'the grant could not be sent (app credentials missing or refused, or no usable token)';
  } catch (err) {
    reason = `the revoke step threw: ${err instanceof Error ? err.message : String(err)}`;
  }
  // Deleted either way: a disconnected source's token is never used again.
  await deps.deleteToken(userId, connectionId);
  if (reason) deps.log({ event: 'integration_disconnect_revoke_not_done', connectionId, reason, tokenDeleted: true });
  deps.log({ event: 'integration_disconnected', connectionId, cancelledJobs, revoked: revoke?.revoked ?? 0 });
  return { outcome: 'disconnected', cancelledJobs, revoke, tokenDeleted: true };
}

export const defaultDisconnectDeps: DisconnectDeps = {
  async markDisconnected(userId, connectionId, nowIso) {
    const { data, error } = await supabase.from(Tables.INTEGRATION_CONNECTIONS)
      .update({ status: 'disconnected', disconnected_at: nowIso })
      .eq('id', connectionId).eq('user_id', userId)
      .select('id');
    if (error) throw new Error(`disconnect failed (${error.code ?? 'unknown'})`);
    return (data ?? []).length > 0;
  },
  async cancelQueuedJobs(connectionId) {
    const { data, error } = await supabase.from(Tables.INTEGRATION_JOBS)
      .update({ status: 'cancelled' })
      // Only the sync work: a queued "delete this source's data" is the person's own request and still runs.
      .eq('connection_id', connectionId).eq('status', 'queued').neq('job_type', 'delete_connection_data')
      .select('id');
    if (error) throw new Error(`cancel queued jobs failed (${error.code ?? 'unknown'})`);
    return (data ?? []).length;
  },
  revoke: (userId, connectionId) => revokeConnectionGrant(userId, connectionId),
  async deleteToken(userId, connectionId) {
    const { error } = await supabase.from(Tables.INTEGRATION_CREDENTIALS)
      .delete().eq('connection_id', connectionId).eq('user_id', userId);
    if (error) throw new Error(`delete stored token failed (${error.code ?? 'unknown'})`);
  },
  log: (line) => console.log(JSON.stringify(line)),
  now: Date.now,
};
