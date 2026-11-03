import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { runDailyBrief } from '../briefs/run-daily-brief';
import { checkDailySpend } from '../pipelines/spend-guard';
import { captureException } from '../services/telemetry';

export interface BriefRunReport {
  members: number;
  made: number;
  quiet: number;
  alreadyMade: number;
  skippedSpend: number;
  failed: number;
  audioReady: number;
  audioFailed: number;
  audioNone: number;
}

interface BriefJobDeps {
  db?: typeof supabase;
  now?: () => Date;
  run?: typeof runDailyBrief;
  mayRun?: typeof checkDailySpend;
  alarm?: typeof captureException;
  log?: Pick<Console, 'log' | 'error'>;
}

function jobDeps(deps: BriefJobDeps) {
  return {
    db: deps.db ?? supabase,
    now: (deps.now ?? (() => new Date()))(),
    run: deps.run ?? runDailyBrief,
    mayRun: deps.mayRun ?? checkDailySpend,
    alarm: deps.alarm ?? captureException,
    log: deps.log ?? console,
  };
}

/** Only the backend owns access; older brain databases have no such column. */
async function membersFor(db: typeof supabase): Promise<Array<{ id: string }>> {
  const enabled = () => db.from(Tables.USERS).select('id').eq('daily_brief_enabled', true).order('id');
  let { data, error } = await enabled().in('access', ['member', 'staff']);
  // 42703: an older brain database with no access column, so every enabled person stays eligible.
  if (error?.code === '42703') ({ data, error } = await enabled());
  if (error) throw new Error('Could not list members');
  return data ?? [];
}

function incomplete(alarm: typeof captureException, log: Pick<Console, 'error'>, counts: Record<string, unknown>) {
  log.error(`[daily-brief] incomplete ${JSON.stringify(counts)}`);
  alarm(new Error('daily brief incomplete'), counts);
}

/** Today's saved briefs are never made again, including during the catch-up. */
let inFlight: Promise<BriefRunReport> | null = null;
export function runDailyBriefs(deps: BriefJobDeps = {}): Promise<BriefRunReport> {
  // The catch-up joins a still-running morning pass instead of racing it.
  inFlight ??= runDailyBriefsOnce(deps).finally(() => { inFlight = null; });
  return inFlight;
}

async function runDailyBriefsOnce(deps: BriefJobDeps): Promise<BriefRunReport> {
  const { db, now, run, mayRun, alarm, log } = jobDeps(deps);
  const date = now.toISOString().slice(0, 10);
  const report: BriefRunReport = {
    members: 0, made: 0, quiet: 0, alreadyMade: 0, skippedSpend: 0,
    failed: 0, audioReady: 0, audioFailed: 0, audioNone: 0,
  };
  let readFailed = false;
  try {
    const members = await membersFor(db);
    report.members = members.length;
    for (const { id } of members) {
      try {
        const { data, error } = await db.from(Tables.DAILY_BRIEFS).select('id')
          .eq('user_id', id).eq('brief_date', date).maybeSingle();
        if (error) throw new Error('Could not read saved brief');
        if (data) { report.alreadyMade++; continue; }
        if (!(await mayRun(id, { db, now })).allowed) { report.skippedSpend++; continue; }
        const result = await run(id, { db, now });
        if (!result.saved) throw new Error('Brief was not saved');
        if (result.brief.kind === 'quiet') report.quiet++;
        else report.made++;
        switch (result.audio?.outcome) {
          case 'ready': case 'already_ready': report.audioReady++; break;
          case 'failed': report.audioFailed++; break;
          default: report.audioNone++;
        }
      } catch (err) {
        report.failed++;
        log.error(`[daily-brief] user=${id} failed: ${err instanceof Error ? err.name : 'unknown'}`);
      }
    }
  } catch {
    readFailed = true;
  }
  log.log(`[daily-brief] date=${date} members=${report.members} made=${report.made} quiet=${report.quiet} already=${report.alreadyMade} skipped_spend=${report.skippedSpend} failed=${report.failed} audio_ready=${report.audioReady} audio_failed=${report.audioFailed}`);
  if (readFailed || report.failed > 0 || report.audioFailed > 0
    || report.members - report.made - report.quiet - report.alreadyMade - report.skippedSpend > 0
    || (report.members > 0 && report.skippedSpend === report.members)) {
    incomplete(alarm, log, { date, ...report });
  }
  return report;
}

/** After the catch-up: a saved non-quiet brief must also have its audio. */
export async function checkDailyBriefs(deps: BriefJobDeps = {}): Promise<void> {
  const { db, now, alarm, log } = jobDeps(deps);
  const date = now.toISOString().slice(0, 10);
  const counts = { date, members: 0, missing: 0, audioMissing: 0 };
  try {
    const members = await membersFor(db);
    counts.members = members.length;
    for (const { id } of members) {
      const { data, error } = await db.from(Tables.DAILY_BRIEFS).select('kind,audio_status')
        .eq('user_id', id).eq('brief_date', date).maybeSingle();
      if (error) throw new Error('Could not read saved brief');
      if (!data) counts.missing++;
      else if (data.kind !== 'quiet' && data.audio_status !== 'ready') counts.audioMissing++;
    }
  } catch {
    incomplete(alarm, log, counts);
    return;
  }
  if (counts.missing > 0 || counts.audioMissing > 0) incomplete(alarm, log, counts);
  else log.log(`[daily-brief] watchdog ok members=${counts.members}`);
}
