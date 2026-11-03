import type { CronJob } from './job';
import { runDailyIngestion } from '../daily-ingestion';

/**
 * Daily ingestion at 5 AM UTC: the safety net so journal entries that miss the
 * synchronous /content -> agent-client hook still get processed within 24h.
 * Behind ENABLE_AGENT_CRONS (with the weekly podcast), so the service can be
 * deployed without autonomously running ingestion until we say so.
 */
export const dailyIngestion: CronJob = {
  name: 'daily-ingestion',
  flag: 'ENABLE_AGENT_CRONS',
  schedule: '0 5 * * *',
  label: 'daily ingest (5am UTC)',
  run: () => runDailyIngestion(),
};
