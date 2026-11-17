/**
 * One scheduled job (P.split.server): `flag` is the ENABLE_* switch that turns
 * it on (off by default; two jobs may share one), `schedule` its node-cron
 * line, `label` the words for the start-up log, `run` the work. src/index.ts
 * loops crons/index.ts; a new job is one file here and one line there.
 */
export interface CronJob {
  readonly name: string;
  readonly flag: string;
  readonly schedule: string;
  readonly label: string;
  /**
   * The lease a tick takes (jobs/cron-runner.ts): `name` unless said. Two
   * entries that must never run at once (a job and its catch-up) name the same one.
   */
  readonly lease?: string;
  run(): Promise<unknown>;
}

/**
 * An in-process loop that runs for the life of the service rather than on a
 * schedule (the integration worker and scheduler). `flag` turns it on; when
 * unset, `fallbackFlag` (ENABLE_INTEGRATION_RUNTIME) decides.
 */
export interface RuntimeLoop {
  readonly name: string;
  readonly flag: string;
  readonly fallbackFlag: string;
  start(): { stop: () => void; done?: Promise<unknown>; workerId?: string };
}

/** `true`/`false` in the environment, else the fallback (off unless said otherwise). */
export function envFlag(name: string, fallback = false, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[name];
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}
