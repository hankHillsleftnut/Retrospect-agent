import express from 'express';
import './services/telemetry';
import cors from 'cors';
import path from 'path';
import cron from 'node-cron';
import { runMaterialArrivals } from './jobs/material-arrivals';
import { runOnboardingPipeline } from './jobs/onboarding-pipeline';
import { runDailyBriefs } from './jobs/daily-brief';
import { briefsRouter } from './routes/briefs';
import { searchRouter } from './routes/search';
import { settingsRouter } from './routes/settings';
import { config } from './config';
import { requireInternalSecret, requireInternalSecretOrLocalDev } from './middleware/internal-auth';
import { healthRouter } from './routes/health';
import { ingestRouter } from './routes/ingest';
import { cook0Router } from './routes/cook0';
import { podcastsRouter } from './routes/podcasts';
import { preferencesRouter } from './routes/preferences';
import { peopleRouter } from './routes/people';
import { correctionsRouter } from './routes/corrections';
import { actionsRouter } from './routes/actions';
import { hypothesesRouter } from './routes/hypotheses';
import { conversationRouter } from './routes/conversation';
import { feedbackRouter } from './routes/feedback';
import { onboardingRouter } from './routes/onboarding';
import { notificationsRouter } from './routes/notifications';
import { runsRouter } from './routes/runs';
import { integrationsRouter } from './routes/integrations';
import { usersRouter } from './routes/users';
import { portraitRouter } from './routes/portrait';
import { lineageRouter } from './routes/lineage';
import { runDailyIngestion } from './jobs/daily-ingestion';
import { runWeeklyPodcasts } from './jobs/weekly-podcast';
import { startIntegrationSchedulerLoop } from './jobs/integration-scheduler';
import { runQuestionResearch } from './jobs/question-research';
import { startIntegrationWorkerLoop } from './jobs/integration-worker';

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const publicDir = path.join(__dirname, 'public');
app.use('/public', express.static(publicDir));

// Open route: health checks. The developer /runs dashboard needs the internal
// secret, except from localhost outside production (M14 B0.7).
app.use('/health', healthRouter);
app.use('/runs', requireInternalSecretOrLocalDev, runsRouter);

app.get('/podcast-test', (_req, res) => {
  res.sendFile(path.join(publicDir, 'podcast-test.html'));
});

// Protected routes: require the shared INTERNAL_API_SECRET header set by the
// existing retrospect-api backend's agent-client.
app.use('/ingest', requireInternalSecret, ingestRouter);
app.use('/cook0', requireInternalSecret, cook0Router);
app.use('/podcasts', requireInternalSecret, podcastsRouter);
app.use('/search', requireInternalSecret, searchRouter);
app.use('/settings', requireInternalSecret, settingsRouter);
app.use('/preferences', requireInternalSecret, preferencesRouter);
app.use('/feedback', requireInternalSecret, feedbackRouter);
app.use('/people', requireInternalSecret, peopleRouter);
app.use('/corrections', requireInternalSecret, correctionsRouter);
app.use('/actions', requireInternalSecret, actionsRouter);
app.use('/hypotheses', requireInternalSecret, hypothesesRouter);
app.use('/conversation', requireInternalSecret, conversationRouter);
app.use('/onboarding', requireInternalSecret, onboardingRouter);
app.use('/notifications', requireInternalSecret, notificationsRouter);
app.use('/integrations', requireInternalSecret, integrationsRouter);
app.use('/briefs', requireInternalSecret, briefsRouter);
app.use('/users', requireInternalSecret, usersRouter);
app.use('/portrait', requireInternalSecret, portraitRouter);
app.use('/lineage', requireInternalSecret, lineageRouter);

app.get('/', (_req, res) => {
  res.redirect('/runs');
});

app.use(
  (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[unhandled]', err);
    res.status(500).json({ error: err.message });
  }
);

const server = app.listen(config.server.port, () => {
  console.log(
    `\n  retrospect-agent listening on http://localhost:${config.server.port}\n  dashboard:  http://localhost:${config.server.port}/runs\n  env:        ${config.server.nodeEnv}\n`
  );
});

server.timeout = 600_000; // podcast generation can take a while
server.keepAliveTimeout = 120_000;

function envFlag(name: string, fallback = false): boolean {
  const raw = process.env[name];
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

// The daily brief: 8am UTC for each person who switched it on. Off unless
// ENABLE_DAILY_BRIEF=true; each person's switch is also off by default.
if (envFlag('ENABLE_DAILY_BRIEF')) {
  cron.schedule('0 8 * * *', () => {
    runDailyBriefs().catch((err) => console.error('[cron] daily-brief error:', err));
  });
  console.log('[cron] daily brief enabled (8am UTC, for people who switched it on)');
}

// "Material arrived" (F3): every minute, read and research for each person
// whose new material has settled. Off unless ENABLE_MATERIAL_ARRIVALS=true; the
// daily crons stay on as the net.
if (envFlag('ENABLE_MATERIAL_ARRIVALS')) {
  cron.schedule('* * * * *', () => {
    runMaterialArrivals().catch((err) => console.error('[cron] material-arrivals error:', err));
  });
  console.log('[cron] material arrivals enabled (every minute)');
}

// The onboarding pipeline: every 2 minutes, move each new account one step
// toward its first episode (read -> first pass -> episode). Off unless
// ENABLE_ONBOARDING_PIPELINE=true, so it can be switched on deliberately.
if (envFlag('ENABLE_ONBOARDING_PIPELINE')) {
  cron.schedule('*/2 * * * *', () => {
    runOnboardingPipeline().catch((err) => console.error('[cron] onboarding-pipeline error:', err));
  });
  console.log('[cron] onboarding pipeline enabled (every 2 minutes)');
}

// In-process cron jobs. Gated behind ENABLE_AGENT_CRONS so we can deploy the
// service without it autonomously running ingestion/podcasts until we say so.
// Defaults to disabled — explicit opt-in via env var.
const cronsEnabled = envFlag('ENABLE_AGENT_CRONS');

if (cronsEnabled) {
  // Daily ingestion at 5 AM UTC — safety net so journal entries that miss the
  // synchronous /content -> agent-client hook still get processed within 24h.
  cron.schedule('0 5 * * *', () => {
    console.log('[cron] daily-ingestion fired');
    runDailyIngestion().catch((err) => console.error('[cron] daily-ingestion error:', err));
  });

  // Weekly podcast at 6 AM UTC on Sundays — sole source of weekly episodes
  // once the legacy backend's weekly-podcast cron is disabled.
  cron.schedule('0 6 * * 0', () => {
    console.log('[cron] weekly-podcast fired');
    runWeeklyPodcasts().catch((err) => console.error('[cron] weekly-podcast error:', err));
  });

  console.log('[cron] agent crons enabled (daily ingest 5am UTC, weekly podcast Sun 6am UTC)');
} else {
  console.log(
    '[cron] agent crons disabled (set ENABLE_AGENT_CRONS=true to enable daily ingest + weekly podcast)'
  );
}

// The ambient researcher: daily at 7 AM UTC, after ingestion has turned the
// day's material into facts. Its own flag, off by default, because it spends
// money per person per day.
if (envFlag('ENABLE_QUESTION_RESEARCH')) {
  cron.schedule('0 7 * * *', () => {
    console.log('[cron] question-research fired');
    runQuestionResearch().catch((err) => console.error('[cron] question-research error:', err));
  });
  console.log('[cron] question research enabled (daily 7am UTC)');
}

const integrationRuntimeEnabled = envFlag('ENABLE_INTEGRATION_RUNTIME');
const integrationWorkerEnabled = envFlag('ENABLE_INTEGRATION_WORKER', integrationRuntimeEnabled);
const integrationSchedulerEnabled = envFlag('ENABLE_INTEGRATION_SCHEDULER', integrationRuntimeEnabled);
const runtimeStops: Array<() => void> = [];

if (integrationWorkerEnabled) {
  const worker = startIntegrationWorkerLoop();
  runtimeStops.push(worker.stop);
  worker.done.catch((error) => {
    console.error('[integration-worker] in-process fatal', error);
  });
  console.log(
    `[integrations] in-process worker enabled (${worker.workerId})`
  );
} else {
  console.log(
    '[integrations] in-process worker disabled (set ENABLE_INTEGRATION_RUNTIME=true or ENABLE_INTEGRATION_WORKER=true)'
  );
}

if (integrationSchedulerEnabled) {
  const scheduler = startIntegrationSchedulerLoop();
  runtimeStops.push(scheduler.stop);
  console.log('[integrations] in-process scheduler enabled');
} else {
  console.log(
    '[integrations] in-process scheduler disabled (set ENABLE_INTEGRATION_RUNTIME=true or ENABLE_INTEGRATION_SCHEDULER=true)'
  );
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
