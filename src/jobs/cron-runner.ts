/**
 * Starts the cron table and runs each tick (performance audit C5, B204).
 *
 * Three things src/index.ts did not do:
 *   - one instance per tick: each tick takes its job's lease (job-lease.ts), so
 *     the old and the new instance of a deploy do not both run it;
 *   - the tasks can be stopped: shutdown used to leave node-cron firing until
 *     the process was killed, so the outgoing instance kept starting work;
 *   - ticks in flight are known, so shutdown can wait for the short ones.
 *
 * "fired" carries the instance, so two lines a minute in the logs can be told
 * apart: two instances, or one firing twice.
 */
import type { CronJob } from './crons/job';
import { INSTANCE, withLease, type WithLeaseOptions } from './job-lease';

/**
 * Jobs that guard themselves more finely than one lease per tick. The
 * onboarding pipeline leases each PERSON (jobs/onboarding-pipeline.ts): a tick
 * that is busy with one person's episode for minutes must not hold up everyone
 * else's first episode, which a tick-wide lease would do.
 */
export const GUARDS_ITSELF: ReadonlySet<string> = new Set(['onboarding-pipeline']);

export type TickOutcome = 'ran' | 'held_elsewhere' | 'lease_unavailable' | 'failed';

export interface CronRunnerDeps {
  schedule(expression: string, tick: () => void): { stop(): void };
  lease?: WithLeaseOptions;
  instance?: string;
  log?: (line: string) => void;
  error?: (line: string, err: unknown) => void;
}

/** One tick of one job: under its lease unless it guards itself. Never throws. */
export async function runTick(job: CronJob, deps: Pick<CronRunnerDeps, 'lease' | 'instance' | 'log' | 'error'> = {}): Promise<TickOutcome> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const error = deps.error ?? ((line: string, err: unknown) => console.error(line, err));
  const instance = deps.instance ?? INSTANCE;
  log(`[cron] ${job.name} fired instance=${instance}`);
  try {
    if (GUARDS_ITSELF.has(job.name)) {
      await job.run();
      return 'ran';
    }
    // Two table entries that are one job (the weekly episode and its catch-up) share a lease.
    const outcome = await withLease(job.lease ?? job.name, () => job.run(), { instance, ...deps.lease });
    if (!outcome.ran) {
      if (outcome.why === 'unavailable') {
        log(`[cron] ${job.name} skipped instance=${instance}: the lease could not be asked for`);
        return 'lease_unavailable';
      }
      log(`[cron] ${job.name} skipped instance=${instance}: another run holds it`);
      return 'held_elsewhere';
    }
    return 'ran';
  } catch (err) {
    error(`[cron] ${job.name} error:`, err);
    return 'failed';
  }
}

export interface CronRunner {
  /** No more ticks. Ticks already running carry on. */
  stop(): void;
  /** Ticks running now. */
  inFlight(): number;
  /** Resolves true once nothing is running, false if `ms` passed first. */
  drain(ms: number): Promise<boolean>;
}

export function startCrons(jobs: readonly CronJob[], deps: CronRunnerDeps): CronRunner {
  const tasks: Array<{ stop(): void }> = [];
  const running = new Set<Promise<unknown>>();
  let stopped = false;
  for (const job of jobs) {
    tasks.push(deps.schedule(job.schedule, () => {
      if (stopped) return;
      const tick: Promise<unknown> = runTick(job, deps).finally(() => running.delete(tick));
      running.add(tick);
    }));
  }
  return {
    stop: () => {
      stopped = true;
      for (const task of tasks) task.stop();
    },
    inFlight: () => running.size,
    drain: async (ms) => {
      if (running.size === 0) return true;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
      const finished = Promise.allSettled([...running]).then(() => true as const);
      const result = await Promise.race([finished, timedOut]);
      if (timer) clearTimeout(timer);
      return result;
    },
  };
}
