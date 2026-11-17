import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import type { IntegrationJob, ProcessIntegrationBatchInput } from '../types';
import { processIntegrationBatch } from '../pipelines/integration-sync';
import { getConnector } from '../connectors/connector';
import { parseArchiveImport } from '../connectors/archive-import';
import { registerContinuousIntegrationConnectors } from '../connectors/registry';
import { captureException } from '../services/telemetry';
import { runIntegrationTests } from '../pipelines/integration-tests';
import {
  completeIntegrationJob,
  failIntegrationJob,
  leaseIntegrationJobs,
  newWorkerId,
} from '../services/integration-queue';

export interface IntegrationWorkerHandle {
  workerId: string;
  stop: () => void;
  done: Promise<void>;
}

export interface StartIntegrationWorkerOptions {
  workerId?: string;
  concurrency?: number;
  pollMs?: number;
  /** The longest wait between asks when the queue is empty (audit C19). */
  idleMaxMs?: number;
  leaseSeconds?: number;
  /** Tests pass their own queue and job runner. */
  lease?: typeof leaseIntegrationJobs;
  run?: (job: IntegrationJob, runtime: JobRuntime) => Promise<void>;
}

export interface JobRuntime {
  workerId: string;
  leaseSeconds: number;
  heartbeatMs: number;
}

let connectorsRegistered = false;

function ensureConnectorsRegistered(): void {
  if (connectorsRegistered) return;
  registerContinuousIntegrationConnectors();
  connectorsRegistered = true;
}

function readPositiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadConnection(connectionId: string) {
  const { data, error } = await supabase
    .from(Tables.INTEGRATION_CONNECTIONS)
    .select('id,user_id,provider_id,collection_mode,status')
    .eq('id', connectionId)
    .single();
  if (error || !data) throw new Error(`Connection not found: ${error?.message ?? connectionId}`);
  return data;
}

async function markProviderDeletions(connectionId: string, providerObjectIds: string[] | undefined): Promise<void> {
  if (!providerObjectIds?.length) return;
  const { error } = await supabase.from(Tables.SOURCE_ITEMS)
    .update({ deleted_at: new Date().toISOString() })
    .eq('connection_id', connectionId)
    .in('provider_object_id', providerObjectIds);
  if (error) throw new Error(`Mark provider deletions failed: ${error.message}`);
}

/** Exported for tests. */
export async function executeJob(job: IntegrationJob): Promise<void> {
  const connection = await loadConnection(job.connection_id);
  // Deleting a source's data is the one job a disconnected source still runs (F266: disconnect keeps the
  // data, deleting it is a separate, explicit step that must work afterwards too).
  if (connection.status === 'disconnected' && job.job_type !== 'delete_connection_data') throw new Error('Connection is disconnected');

  if (job.job_type === 'device_batch') {
    await processIntegrationBatch(job.payload as unknown as ProcessIntegrationBatchInput);
    return;
  }
  if (job.job_type === 'delete_connection_data') {
    const [{ data: imports }, { data: assets }] = await Promise.all([
      supabase.from(Tables.INTEGRATION_IMPORTS).select('storage_path').eq('connection_id', job.connection_id),
      supabase.from(Tables.SOURCE_ASSETS).select('storage_bucket,storage_path').eq('connection_id', job.connection_id),
    ]);
    const importPaths = (imports ?? []).map((row) => row.storage_path);
    if (importPaths.length > 0) await supabase.storage.from('integration-imports').remove(importPaths);
    const byBucket = new Map<string, string[]>();
    for (const asset of assets ?? []) {
      byBucket.set(asset.storage_bucket, [...(byBucket.get(asset.storage_bucket) ?? []), asset.storage_path]);
    }
    for (const [bucket, paths] of byBucket) {
      if (paths.length > 0) await supabase.storage.from(bucket).remove(paths);
    }
    const { error } = await supabase.rpc('delete_integration_connection_data', {
      p_user_id: job.user_id,
      p_connection_id: job.connection_id,
    });
    if (error) throw new Error(`Delete integration data failed: ${error.message}`);
    return;
  }
  if (job.job_type === 'reconcile') {
    await runIntegrationTests(job.connection_id);
    return;
  }
  if (job.job_type === 'archive_parse' || job.job_type === 'export_import') {
    const importId = String(job.payload.importId ?? '');
    if (!importId) throw new Error('Archive job is missing importId');
    await supabase.from(Tables.INTEGRATION_IMPORTS).update({ status: 'processing' }).eq('id', importId);
    const parsed = await parseArchiveImport(importId);
    const batchSize = 100;
    for (let start = 0; start < parsed.items.length; start += batchSize) {
      await processIntegrationBatch({
        userId: connection.user_id,
        providerId: connection.provider_id,
        collectionMode: 'data_export',
        runType: 'export_import',
        cursorBefore: { offset: start },
        cursorAfter: { offset: Math.min(start + batchSize, parsed.items.length) },
        items: parsed.items.slice(start, start + batchSize),
      });
    }
    await supabase.from(Tables.INTEGRATION_IMPORTS).update({
      status: 'completed',
      items_imported: parsed.items.length,
      completed_at: new Date().toISOString(),
    }).eq('id', importId);
    return;
  }
  if (job.job_type === 'oauth_sync' || job.job_type === 'initial_backfill' || job.job_type === 'incremental_sync') {
    const { data: state } = await supabase
      .from(Tables.INTEGRATION_SYNC_STATES)
      .select('cursor')
      .eq('connection_id', connection.id)
      .maybeSingle();
    const connector = getConnector(connection.provider_id);
    const result = await connector.sync({
      userId: connection.user_id,
      connectionId: connection.id,
      providerId: connection.provider_id,
      cursor: state?.cursor ?? {},
      payload: job.payload,
    });
    await processIntegrationBatch({
      userId: connection.user_id,
      providerId: connection.provider_id,
      collectionMode: connection.collection_mode,
      runType: job.job_type === 'initial_backfill' ? 'initial_backfill' : 'incremental_sync',
      cursorBefore: state?.cursor ?? {},
      cursorAfter: result.cursorAfter,
      items: result.items,
    });
    await markProviderDeletions(connection.id, result.deletedProviderObjectIds);
    return;
  }
  throw new Error(`Unsupported integration job type: ${job.job_type}`);
}

export type Beat = 'kept' | 'lost' | 'unknown';

/**
 * One heartbeat. 'lost' only when the database says the lease is no longer this worker's; a call that
 * could not be made is 'unknown' (audit C18): one network blip used to count as a lost lease, and the
 * finished job was then left to be run a second time when its lease ran out.
 */
export async function beatOnce(jobId: string, workerId: string, leaseSeconds: number, db: typeof supabase = supabase): Promise<Beat> {
  try {
    const { data, error } = await db.rpc('heartbeat_integration_job', { p_job_id: jobId, p_worker_id: workerId, p_lease_seconds: leaseSeconds });
    if (error) return 'unknown';
    return data === true ? 'kept' : 'lost';
  } catch {
    return 'unknown';
  }
}

export interface LeaseWatch {
  /** True once the lease is known to be gone, or has gone unconfirmed for its whole length. */
  lost(): boolean;
  stop(): void;
}

/**
 * Keeps one job's lease alive. A beat that could not be made is tried again on the next beat; the lease
 * counts as lost when the database says so, or when no beat has been confirmed for as long as the lease
 * lasts (by then it has run out and another worker may hold the job).
 */
export function watchLease(
  job: Pick<IntegrationJob, 'id' | 'job_type'>,
  runtime: JobRuntime,
  deps: { beat?: (jobId: string, workerId: string, leaseSeconds: number) => Promise<Beat>; now?: () => number } = {},
): LeaseWatch {
  const beat = deps.beat ?? beatOnce;
  const now = deps.now ?? Date.now;
  let saidLost = false;
  let lastKept = now();
  let reported = false;
  const timer = setInterval(() => {
    void beat(job.id, runtime.workerId, runtime.leaseSeconds).then((result) => {
      if (result === 'kept') { lastKept = now(); reported = false; }
      else if (result === 'lost') saidLost = true;
      else if (!reported) {
        // Once per run of failures, not once per beat.
        reported = true;
        captureException(new Error('integration job heartbeat could not be sent; trying again'), { jobId: job.id, jobType: job.job_type, phase: 'lease_heartbeat' });
      }
    });
  }, runtime.heartbeatMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    lost: () => saidLost || now() - lastKept >= runtime.leaseSeconds * 1000,
    stop: () => clearInterval(timer),
  };
}

async function runOne(job: IntegrationJob, runtime: JobRuntime): Promise<void> {
  const { workerId } = runtime;
  const watch = watchLease(job, runtime);
  try {
    await executeJob(job);
    if (watch.lost()) {
      throw new Error(`Integration job lease was lost before completion: ${job.id}`);
    }
    await completeIntegrationJob(job.id, workerId);
    console.log(JSON.stringify({ event: 'integration_job_completed', workerId, jobId: job.id, type: job.job_type }));
  } catch (error) {
    if (job.job_type === 'archive_parse' || job.job_type === 'export_import') {
      const importId = String(job.payload.importId ?? '');
      if (importId) {
        await supabase.from(Tables.INTEGRATION_IMPORTS).update({
          status: 'failed',
          error_message: error instanceof Error ? error.message.slice(0, 4000) : String(error).slice(0, 4000),
        }).eq('id', importId);
      }
    }
    captureException(error, { jobId: job.id, jobType: job.job_type, connectionId: job.connection_id });
    console.error(JSON.stringify({
      event: 'integration_job_failed',
      workerId,
      jobId: job.id,
      type: job.job_type,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (watch.lost()) {
      console.warn(JSON.stringify({
        event: 'integration_job_lease_lost_skip_fail',
        workerId,
        jobId: job.id,
        type: job.job_type,
      }));
    } else {
      await failIntegrationJob(job, workerId, error);
    }
  } finally {
    watch.stop();
  }
}

/**
 * The worker: up to `concurrency` jobs at once, each in its own slot.
 *
 * A slot that finishes is refilled at once (audit C9, B212). Before, three jobs were leased together and
 * the next three only once all of them had finished, so one 30-minute backfill left two slots idle and a
 * phone's Health or Screen Time batch waited behind it.
 *
 * An empty queue is asked less and less often, up to idleMaxMs (audit C19): every 3 seconds, always, was
 * about 29,000 calls a day per instance for nothing. Any job found or finished brings the pace back.
 */
export function startIntegrationWorkerLoop(options: StartIntegrationWorkerOptions = {}): IntegrationWorkerHandle {
  const lease = options.lease ?? leaseIntegrationJobs;
  const run = options.run ?? runOne;
  if (!options.run) ensureConnectorsRegistered();
  const workerId = options.workerId ?? newWorkerId();
  const concurrency = options.concurrency ?? readPositiveInt('INTEGRATION_WORKER_CONCURRENCY', 3);
  const pollMs = options.pollMs ?? readPositiveInt('INTEGRATION_WORKER_POLL_MS', 3000);
  const idleMaxMs = Math.max(pollMs, options.idleMaxMs ?? readPositiveInt('INTEGRATION_WORKER_IDLE_MAX_MS', 15_000));
  const leaseSeconds = options.leaseSeconds ?? readPositiveInt('INTEGRATION_WORKER_LEASE_SECONDS', 15 * 60);
  const heartbeatMs = Math.max(30_000, Math.floor(leaseSeconds * 1000 / 3));
  const running = new Set<Promise<void>>();
  let stopping = false;
  let wake: (() => void) | null = null;

  /** Sleeps, but a finished job or stop() ends the sleep early. */
  const rest = (ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => { wake = null; resolve(); }, ms);
    wake = () => { clearTimeout(timer); wake = null; resolve(); };
  });

  const start = (job: IntegrationJob) => {
    const slot: Promise<void> = run(job, { workerId, leaseSeconds, heartbeatMs })
      .catch((error) => {
        // run() reports the job's own failure; this is a failure to report it (e.g. the lease was lost).
        captureException(error, { workerId, jobId: job.id, phase: 'integration_worker_slot' });
        console.error(JSON.stringify({ event: 'integration_worker_slot_error', workerId, jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
      })
      .finally(() => {
        running.delete(slot);
        wake?.();
      });
    running.add(slot);
  };

  const done = (async () => {
    console.log(JSON.stringify({ event: 'integration_worker_started', workerId, concurrency }));
    let idleMs = pollMs;
    while (!stopping) {
      const free = concurrency - running.size;
      if (free <= 0) {
        await Promise.race(running);
        continue;
      }
      try {
        const jobs = await lease(workerId, free, leaseSeconds);
        for (const job of jobs) start(job);
        if (jobs.length >= free) {
          // Every slot is busy: the next ask is when one frees up.
          idleMs = pollMs;
          continue;
        }
        // The queue is empty (it gave fewer than asked for).
        if (jobs.length > 0) idleMs = pollMs;
        const before = running.size;
        await rest(idleMs);
        // A job that finished means there may be more work now; otherwise wait longer next time.
        idleMs = running.size < before ? pollMs : Math.min(idleMaxMs, idleMs * 2);
      } catch (error) {
        captureException(error, { workerId, phase: 'integration_worker_loop' });
        console.error(JSON.stringify({
          event: 'integration_worker_loop_error',
          workerId,
          error: error instanceof Error ? error.message : String(error),
        }));
        await rest(pollMs);
      }
    }
    // Stopped: no new jobs; the ones running finish (or the process is killed and their leases run out).
    await Promise.allSettled([...running]);
    console.log(JSON.stringify({ event: 'integration_worker_stopped', workerId }));
  })();

  return {
    workerId,
    stop: () => {
      stopping = true;
      wake?.();
    },
    done,
  };
}

if (require.main === module) {
  const worker = startIntegrationWorkerLoop();
  process.on('SIGTERM', () => { worker.stop(); });
  process.on('SIGINT', () => { worker.stop(); });
  worker.done.catch((error) => {
    console.error('[integration-worker] fatal', error);
    process.exitCode = 1;
  });
}
