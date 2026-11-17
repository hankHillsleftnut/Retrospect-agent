import './services/telemetry';
import cron from 'node-cron';
import { config } from './config';
import { buildApp } from './http/build-app';
import { crons, runtimeLoops, envFlag } from './jobs/crons';
import { startCrons } from './jobs/cron-runner';
import { releaseHeldLeases } from './jobs/job-lease';

/**
 * The brain's entry point (P.split.server): build the app (src/http), listen,
 * start every cron and in-process loop whose switch is on (src/jobs/crons),
 * and stop them all on SIGTERM/SIGINT. Routes and schedules are not declared
 * here; a new one is a line in its group or the cron table.
 *
 * Each tick runs under its job's lease, so the old and new instance of a
 * deploy do not both run it (src/jobs/cron-runner.ts; audit C5, B204).
 */
const app = buildApp();

const server = app.listen(config.server.port, () => {
  console.log(
    `\n  retrospect-agent listening on http://localhost:${config.server.port}\n  dashboard:  http://localhost:${config.server.port}/runs\n  env:        ${config.server.nodeEnv}\n`
  );
});

server.timeout = 600_000; // podcast generation can take a while
server.keepAliveTimeout = 120_000;

// Scheduled jobs: each off by default, on only with its ENABLE_* flag set to true.
const enabledCrons: Array<(typeof crons)[number]> = [];
for (const job of crons) {
  if (!envFlag(job.flag)) {
    console.log(`[cron] ${job.label} disabled (set ${job.flag}=true to enable)`);
    continue;
  }
  enabledCrons.push(job);
  console.log(`[cron] ${job.label} enabled`);
}
const cronRunner = startCrons(enabledCrons, { schedule: (expression, tick) => cron.schedule(expression, tick) });

// In-process loops (the integration worker and scheduler): on with their own
// flag, else as the integration-runtime switch says (crons/index.ts).
const runtimeStops: Array<() => void> = [];
const runtimeDone: Array<Promise<unknown>> = [];
for (const loop of runtimeLoops) {
  if (!envFlag(loop.flag, envFlag(loop.fallbackFlag))) {
    console.log(`[integrations] in-process ${loop.name} disabled (set ${loop.fallbackFlag}=true or ${loop.flag}=true)`);
    continue;
  }
  const handle = loop.start();
  runtimeStops.push(handle.stop);
  if (handle.done) {
    runtimeDone.push(handle.done.catch((error) => {
      console.error(`[integration-${loop.name}] in-process fatal`, error);
    }));
  }
  console.log(`[integrations] in-process ${loop.name} enabled${handle.workerId ? ` (${handle.workerId})` : ''}`);
}

/**
 * Render sends SIGTERM and kills the process 30 seconds later. Work that can
 * finish in DRAIN_MS is let finish; anything longer is cut off as before, and
 * its lease is handed back so the new instance does not wait out the expiry.
 */
const DRAIN_MS = 20_000;
const FORCE_EXIT_IDLE_MS = 10_000;
const FORCE_EXIT_BUSY_MS = 27_000;

function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref();
    work.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(undefined); });
  });
}

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const busy = cronRunner.inFlight();
  console.log(`[shutdown] ${signal} received; stopping agent service (cron ticks running: ${busy})`);
  // No new ticks and no new integration jobs from this instance.
  cronRunner.stop();
  for (const stop of runtimeStops) stop();

  let serverClosed = false;
  let drained = false;
  let exitCode = 0;
  const exitWhenDone = () => {
    if (serverClosed && drained) process.exit(exitCode);
  };
  server.close((error) => {
    if (error) {
      console.error('[shutdown] server close error', error);
      exitCode = 1;
    }
    serverClosed = true;
    exitWhenDone();
  });
  void (async () => {
    // The integration worker finishes the jobs it holds if they are short; a long backfill is cut off and
    // re-leased by the next instance when its job lease runs out, as before.
    const [finished] = await Promise.all([
      cronRunner.drain(DRAIN_MS),
      within(Promise.allSettled(runtimeDone), busy > 0 ? DRAIN_MS : 5_000),
    ]);
    const released = await within(releaseHeldLeases(), 3_000);
    if (!finished) console.warn(`[shutdown] ${cronRunner.inFlight()} cron tick(s) still running after ${DRAIN_MS} ms; leases handed back: ${released ?? 'unknown'}`);
    drained = true;
    exitWhenDone();
  })();
  const forceExit = setTimeout(() => {
    console.warn('[shutdown] forced exit after timeout');
    process.exit(1);
  }, busy > 0 ? FORCE_EXIT_BUSY_MS : FORCE_EXIT_IDLE_MS);
  forceExit.unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

export default app;
