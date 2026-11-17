import { ambientOffAmong } from '../ambient/switch';
import { chunks, selectAll } from '../db/paged';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { captureException } from '../services/telemetry';
import { enqueueIntegrationJob } from '../services/integration-queue';

const intervalMinutes = Number(process.env.INTEGRATION_SYNC_INTERVAL_MINUTES ?? 360);

export interface IntegrationSchedulerHandle {
  stop: () => void;
}

export interface StartIntegrationSchedulerOptions {
  pollMinutes?: number;
  runImmediately?: boolean;
}

function readPositiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export async function scheduleDueConnections(): Promise<void> {
  const cutoff = new Date(Date.now() - intervalMinutes * 60_000).toISOString();
  // Every connected source, not the first 1,000 (B221, the same silent cut as audit C2): the read pages,
  // and the sync states are read apart in small lists rather than embedded.
  let data: Array<{ id: string; user_id: string; provider_id: string; collection_mode: string }>;
  const lastSuccess = new Map<string, string | null>();
  try {
    data = await selectAll((from, to) => supabase
      .from(Tables.INTEGRATION_CONNECTIONS)
      .select('id,user_id,provider_id,collection_mode')
      .eq('status', 'connected')
      .order('id')
      .range(from, to));
    for (const part of chunks(data.map((c) => c.id))) {
      const states = await supabase.from(Tables.INTEGRATION_SYNC_STATES).select('connection_id,last_success_at').in('connection_id', part);
      if (states.error) throw new Error(states.error.message);
      for (const s of (states.data ?? []) as Array<{ connection_id: string; last_success_at: string | null }>) lastSuccess.set(s.connection_id, s.last_success_at);
    }
  } catch (err) {
    throw new Error(`Load due integration connections failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Ambient off (their switch or the master): their connected sources aren't synced.
  const off = await ambientOffAmong(data.map((c) => c.user_id));
  for (const connection of data) {
    if (off.has(connection.user_id)) continue;
    const state = { last_success_at: lastSuccess.get(connection.id) ?? null };
    if (connection.collection_mode === 'oauth_api' && (!state.last_success_at || state.last_success_at <= cutoff)) {
      const bucket = Math.floor(Date.now() / (intervalMinutes * 60_000));
      await enqueueIntegrationJob({
        userId: connection.user_id,
        connectionId: connection.id,
        jobType: state.last_success_at ? 'oauth_sync' : 'initial_backfill',
        idempotencyKey: `scheduled:${connection.provider_id}:${bucket}`,
        payload: { scheduledAt: new Date().toISOString() },
      });
    }
    const day = new Date().toISOString().slice(0, 10);
    await enqueueIntegrationJob({
      userId: connection.user_id,
      connectionId: connection.id,
      jobType: 'reconcile',
      idempotencyKey: `reconcile:${day}`,
      payload: { scheduledAt: new Date().toISOString() },
      priority: 200,
    });
  }

  await supabase.from(Tables.INTEGRATION_OAUTH_STATES)
    .delete()
    .lt('expires_at', new Date(Date.now() - 24 * 60 * 60_000).toISOString());

  await markDeadLetteredConnections();
}

/**
 * A sync that ran out of tries marks its source `error`, once (audit C1, B200).
 *
 * Until 16 Nov 2026 this read every dead-lettered job there had ever been, every 15 minutes, and set
 * each one's source to `error`. Dead letters are never cleared, so one of them broke its source for
 * good: a person who reconnected was put back to `error` within 15 minutes, and since only `connected`
 * sources are scheduled, the source never synced again (a likely cause of B70, Gmail never connecting).
 *
 * mark_dead_lettered_connections (migration 166) looks at each dead letter one time and stamps it. The
 * source is marked only when the job was a read of the source, nothing has been read successfully
 * since it died, and the person has not stopped the source (PR #171 review: a stopped source stays
 * stopped). Returns the sources marked. Never throws: a failure here must not stop the scheduling above.
 */
export async function markDeadLetteredConnections(db: typeof supabase = supabase): Promise<string[]> {
  const { data, error } = await db.rpc('mark_dead_lettered_connections', {});
  if (error) {
    // Without the function (migration 166 not applied) nothing is marked: the old read is what broke sources.
    console.warn(JSON.stringify({ event: 'integration_dead_letters_not_marked', code: error.code ?? 'unknown' }));
    return [];
  }
  const marked = ((data ?? []) as Array<{ connection_id: string }>).map((r) => r.connection_id);
  if (marked.length > 0) console.log(JSON.stringify({ event: 'integration_connections_marked_error', count: marked.length }));
  return marked;
}

export async function runIntegrationSchedulerOnce(): Promise<void> {
  await scheduleDueConnections();
  console.log(JSON.stringify({ event: 'integration_scheduler_completed' }));
}

export function startIntegrationSchedulerLoop(
  options: StartIntegrationSchedulerOptions = {}
): IntegrationSchedulerHandle {
  const pollMinutes = options.pollMinutes ?? readPositiveNumber('INTEGRATION_SCHEDULER_POLL_MINUTES', 15);
  const pollMs = pollMinutes * 60_000;
  let stopped = false;
  let inFlight = false;

  const runTick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await runIntegrationSchedulerOnce();
    } catch (error) {
      captureException(error, { phase: 'integration_scheduler_loop' });
      console.error(JSON.stringify({
        event: 'integration_scheduler_error',
        error: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      inFlight = false;
    }
  };

  const interval = setInterval(runTick, pollMs);
  interval.unref();
  let kickoff: NodeJS.Timeout | undefined;
  if (options.runImmediately ?? true) {
    kickoff = setTimeout(runTick, 0);
    kickoff.unref();
  }

  console.log(JSON.stringify({ event: 'integration_scheduler_started', pollMinutes, intervalMinutes }));
  return {
    stop: () => {
      stopped = true;
      clearInterval(interval);
      if (kickoff) clearTimeout(kickoff);
      console.log(JSON.stringify({ event: 'integration_scheduler_stopped' }));
    },
  };
}

if (require.main === module) {
  runIntegrationSchedulerOnce().catch((error) => {
    console.error('[integration-scheduler] fatal', error);
    process.exitCode = 1;
  });
}
