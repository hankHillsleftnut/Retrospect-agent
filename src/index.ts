import './services/telemetry';
import cron from 'node-cron';
import { config } from './config';
import { buildApp } from './http/build-app';
import { crons, runtimeLoops, envFlag } from './jobs/crons';

/**
 * The brain's entry point (P.split.server): build the app (src/http), listen,
 * start every cron and in-process loop whose switch is on (src/jobs/crons),
 * and stop them all on SIGTERM/SIGINT. Routes and schedules are not declared
 * here; a new one is a line in its group or the cron table.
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
for (const job of crons) {
  if (!envFlag(job.flag)) {
    console.log(`[cron] ${job.label} disabled (set ${job.flag}=true to enable)`);
    continue;
  }
  cron.schedule(job.schedule, () => {
    console.log(`[cron] ${job.name} fired`);
    job.run().catch((err) => console.error(`[cron] ${job.name} error:`, err));
  });
  console.log(`[cron] ${job.label} enabled`);
}

// In-process loops (the integration worker and scheduler): on with their own
// flag, else as the integration-runtime switch says (crons/index.ts).
const runtimeStops: Array<() => void> = [];
for (const loop of runtimeLoops) {
  if (!envFlag(loop.flag, envFlag(loop.fallbackFlag))) {
    console.log(`[integrations] in-process ${loop.name} disabled (set ${loop.fallbackFlag}=true or ${loop.flag}=true)`);
    continue;
  }
  const handle = loop.start();
  runtimeStops.push(handle.stop);
  handle.done?.catch((error) => {
    console.error(`[integration-${loop.name}] in-process fatal`, error);
  });
  console.log(`[integrations] in-process ${loop.name} enabled${handle.workerId ? ` (${handle.workerId})` : ''}`);
}

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} received; stopping agent service`);
  for (const stop of runtimeStops) stop();
  server.close((error) => {
    if (error) {
      console.error('[shutdown] server close error', error);
      process.exit(1);
    }
    process.exit(0);
  });
  const forceExit = setTimeout(() => {
    console.warn('[shutdown] forced exit after timeout');
    process.exit(1);
  }, 10_000);
  forceExit.unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

export default app;
