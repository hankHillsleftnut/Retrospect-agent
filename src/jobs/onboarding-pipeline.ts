import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { runFirstPass, type FirstPassModel } from '../questions/run-first-pass';
import { runPodcast, type PodcastResult } from '../pipelines/podcast';
import { checkDailySpend } from '../pipelines/spend-guard';
import { recordSpend } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { advanceTowardEpisode, loadOnboardingFacts, nothingMadeYetFor, QUIET_MS, FIRST_EPISODE_TRY, FIRST_EPISODE_NOTE, type AdvanceDeps } from '../onboarding/pipeline';
import { chunks, selectAll } from '../db/paged';
import { peopleWithMaterialSince } from './people-with-material';
import { withLease, type WithLeaseOptions } from './job-lease';
import { bridgeGoals } from '../goals/bridge';
import { applyGoalLifecycle } from '../goals/lifecycle';
import { readGoals } from '../goals/read';
import { isAmbientOn } from '../ambient/switch';
import { envInt } from '../services/token-budget';

export interface FirstPassStepDeps {
  checkSpend?: (userId: string) => Promise<{ allowed: boolean; message?: string }>;
  run?: (userId: string) => Promise<{ cost: CostLine[]; poolSize: number }>;
  db?: typeof supabase;
  now?: () => Date;
}

/**
 * The first pass as the pipeline runs it. It writes answers but no trace: its
 * cost goes to the ledger (BEA.4). Episodes trace themselves.
 *
 * A first_pass ledger row is how the pipeline knows the first pass was tried
 * (stageFor). A paid run leaves its cost rows. A run that had material but cost
 * nothing (every domain skipped) is marked with a $0 row, since recordSpend
 * keeps only lines that cost something. Two cases are left unmarked so the next
 * tick tries again: an empty pool (nothing has arrived yet; it calls no model,
 * so retrying is free), and a paid run whose cost could not be written (marking
 * it $0 would hide the spend from the cap).
 */
/** First passes one person may start in a rolling 24 hours, marked or not (PR #173 review, finding 1). */
export const FIRST_PASS_TRIES_PER_DAY = 3;
/** The ledger kind every first-pass START leaves, before any model is called. $0; it is a count, not a cost. */
export const FIRST_PASS_TRY = 'first_pass_try';
/** After a start, the next one waits this long, doubling each time (5, 10 minutes...). */
export const FIRST_PASS_BACKOFF_MS = 5 * 60 * 1000;
/** A paid pass's cost is written again this many times before it is given up on. */
const COST_WRITE_TRIES = 3;

/**
 * Bounded BEFORE the run (PR #173 review, finding 1). The `first_pass` mark is written after the
 * run, and some runs leave none (a paid run whose cost could not be written, a run that threw).
 * With the first pass and the episode now taken in one go, and a tick every minute, such a run was
 * started again at once and again every minute: about 13 model calls each time, none of them
 * visible to the spending cap. So every start first leaves its own row (kind 'first_pass_try');
 * a start is refused when that row cannot be written (fail closed), when FIRST_PASS_TRIES_PER_DAY
 * were made in the last 24 hours, or when the last one is younger than its back-off. A start that
 * read nothing (an empty pool: no model was called) takes its row back, so waiting for material
 * stays free and unbounded.
 */
export function makeFirstPassStep(deps: FirstPassStepDeps = {}): AdvanceDeps['firstPass'] {
  const checkSpend = deps.checkSpend ?? checkDailySpend;
  const run = deps.run ?? runFirstPass;
  const db = deps.db ?? supabase;
  return async (userId) => {
    // One model call per domain: it obeys the cap like the episode step does (review, #138).
    // Refused, it records nothing, so the next tick tries again once the cap allows.
    const spend = await checkSpend(userId);
    if (!spend.allowed) {
      console.warn(`[onboarding-pipeline] user=${userId} first pass skipped: ${spend.message ?? 'over the spending limit'}`);
      return null;
    }
    const startedAt = (deps.now ?? (() => new Date()))();
    const dayAgo = new Date(startedAt.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const tries = await db.from(Tables.SPEND_LEDGER).select('at').eq('user_id', userId).eq('kind', FIRST_PASS_TRY).gte('at', dayAgo).order('at', { ascending: false }).limit(FIRST_PASS_TRIES_PER_DAY + 1);
    if (tries.error) {
      console.error(`[onboarding-pipeline] user=${userId} first pass not started: its tries could not be read code=${tries.error.code ?? 'unknown'}`);
      return null;
    }
    const earlier = (tries.data ?? []) as Array<{ at: string }>;
    if (earlier.length >= FIRST_PASS_TRIES_PER_DAY) {
      console.warn(`[onboarding-pipeline] user=${userId} first pass not started: ${earlier.length} tries in the last 24 hours`);
      return null;
    }
    if (earlier.length > 0) {
      const wait = FIRST_PASS_BACKOFF_MS * 2 ** (earlier.length - 1);
      if (startedAt.getTime() - new Date(earlier[0]!.at).getTime() < wait) return null;
    }
    const mark = await db.from(Tables.SPEND_LEDGER).insert({ user_id: userId, at: startedAt.toISOString(), kind: FIRST_PASS_TRY, usd: 0, model: null });
    if (mark.error) {
      console.error(`[onboarding-pipeline] user=${userId} first pass not started: the try could not be marked code=${mark.error.code ?? 'unknown'}`);
      return null;
    }

    const report = await run(userId);
    const now = (deps.now ?? (() => new Date()))();
    const paid = report.cost.some((l) => l.usd > 0);
    if (!paid && report.poolSize === 0) {
      // Nothing to read, no model called: not a try. Taking the row back keeps the wait for material free.
      const undo = await db.from(Tables.SPEND_LEDGER).delete().eq('user_id', userId).eq('kind', FIRST_PASS_TRY).eq('at', startedAt.toISOString());
      if (undo.error) console.error(`[onboarding-pipeline] user=${userId} could not take back an empty first-pass try code=${undo.error.code ?? 'unknown'}`);
      return report;
    }
    // Every paid call is counted against the cap: the cost write is tried again before it is given up on.
    let written = 0;
    for (let i = 0; paid && written === 0 && i < COST_WRITE_TRIES; i++) written = await recordSpend(userId, 'first_pass', report.cost, { db, now });
    if (paid && written === 0) {
      console.error(`[onboarding-pipeline] user=${userId} first pass cost not recorded after ${COST_WRITE_TRIES} tries; the next try waits its back-off`);
    } else if (!paid && report.poolSize > 0) {
      const { error } = await db.from(Tables.SPEND_LEDGER).insert({ user_id: userId, at: now.toISOString(), kind: 'first_pass', usd: 0, model: null });
      if (error) console.error(`[onboarding-pipeline] user=${userId} could not mark the first pass code=${error.code ?? 'unknown'}`);
    }
    return report;
  };
}

/**
 * One first pass per person at a time in this process. The cron's inFlight set
 * does not cover POST /onboarding/advance, which shares this step; without this
 * a call during a running pass would pay for a second one (review, #143).
 */
export function onePerPerson(step: AdvanceDeps['firstPass']): AdvanceDeps['firstPass'] {
  const running = new Set<string>();
  return async (userId) => {
    if (running.has(userId)) return null;
    running.add(userId);
    try {
      return await step(userId);
    } finally {
      running.delete(userId);
    }
  };
}

export interface EpisodeStepDeps {
  run?: (userId: string) => Promise<PodcastResult>;
  podcast?: typeof runPodcast;
  db?: typeof supabase;
  now?: () => Date;
}

/**
 * The first episode as the pipeline runs it (BR.quiet). The writer traces its
 * own cost; this step only leaves the mark stageFor reads when no episode came
 * of it: one spend_ledger row, kind 'first_episode_try', $0, model = the
 * outcome (quiet_week / nothing_safe_to_say: the first episode is over) or
 * 'failed' (the writer threw: tried again, at most three times a day). A made
 * episode leaves no mark; the ready episode row is the fact. A failure is
 * re-thrown after the mark so the tick logs it as before. A mark that cannot
 * be written is logged by code only: a crash between the run and the mark
 * allows one extra try, bounded by the daily cap of three. The mark carries
 * the run's START time, so material that arrived while the writer was running
 * is newer than the mark and reopens the first episode.
 */
export function makeEpisodeStep(deps: EpisodeStepDeps = {}): AdvanceDeps['makeEpisode'] {
  const podcast = deps.podcast ?? runPodcast;
  const run = deps.run ?? ((userId: string) => podcast({ userId, kind: 'first', triggeredBy: 'cron', notes: FIRST_EPISODE_NOTE }));
  const db = deps.db ?? supabase;
  const now = deps.now ?? (() => new Date());
  const mark = async (userId: string, model: string, at: string) => {
    const { error } = await db.from(Tables.SPEND_LEDGER).insert({ user_id: userId, at, kind: FIRST_EPISODE_TRY, usd: 0, model });
    if (error) console.error(`[onboarding-pipeline] user=${userId} could not mark the first episode try (${model}) code=${error.code ?? 'unknown'}`);
  };
  return async (userId) => {
    const startedAt = now().toISOString();
    let result: PodcastResult;
    try {
      result = await run(userId);
    } catch (err) {
      await mark(userId, 'failed', startedAt);
      throw err;
    }
    if (result.outcome !== 'made') await mark(userId, result.outcome, startedAt);
    return result;
  };
}

/** The ledger kind every START of the onboarding goals step leaves, before anything is called. $0; a count, not a cost. */
export const ONBOARDING_GOALS_TRY = 'onboarding_goals_try';
/** The ledger kind that says the onboarding goals step is over for this person. $0; `model` = how it ended. */
export const ONBOARDING_GOALS_DONE = 'onboarding_goals_done';
/** Starts one person may have in a rolling 24 hours; after that the 05:00 UTC job is the net. */
export const ONBOARDING_GOALS_TRIES_PER_DAY = 3;
/** After a start, the next one waits this long, doubling each time (5, 10 minutes). */
export const ONBOARDING_GOALS_BACKOFF_MS = 5 * 60 * 1000;

/** The goals step waits for the onboarding answers to be read into facts, but only for answers this recent. */
export const ONBOARDING_GOALS_WAIT_MS = 30 * 60 * 1000;
/** While the first episode is being made, the goals step asks again this often whether the answers are read. */
export const ONBOARDING_GOALS_POLL_MS = 15 * 1000;

/**
 * How the step ended: a goal read was stored ('read'), or why not (readGoals' own skip), or it failed.
 * 'waiting': nothing was started (no try used) because their onboarding answers are still being read.
 */
export type GoalsStepOutcome = 'read' | 'failed' | 'waiting' | NonNullable<Awaited<ReturnType<typeof readGoals>>['skipped']>;

export interface GoalsStepDeps {
  bridge?: (userId: string) => Promise<unknown>;
  lifecycle?: (userId: string) => Promise<unknown>;
  read?: (userId: string, options?: { reserveUsd?: number }) => Promise<{ read: number; skipped: string | null }>;
  db?: typeof supabase;
  now?: () => Date;
}

/** `besideEpisode`: the first episode is being made for this person right now and has not recorded its cost yet. */
export type GoalsStep = (userId: string, options?: { besideEpisode?: boolean }) => Promise<GoalsStepOutcome | null>;

/**
 * What a first episode is expected to cost, in dollars (ONBOARDING_EPISODE_RESERVE_USD). The goal read that
 * runs beside it counts this as already spent when it asks the daily cap (review of PR #176, L2): both used
 * to pass the cap on the same total and could end the day one call over it. Refused ('spend'), the goals
 * step stays open and the minute tick tries it again after the episode's cost is recorded.
 */
export const ONBOARDING_EPISODE_RESERVE_USD = envInt('ONBOARDING_EPISODE_RESERVE_USD', 3);

/**
 * Goals at the end of onboarding (F387/F390, quick win Q1). Until 16 Nov 2026 the goal rows (the
 * bridge) and the goal read were made only by the 05:00 UTC job, so a new person's Goals tab was
 * empty for up to a day. This runs the same three calls the daily job makes, in the same order
 * (bridge, lifecycle, read), once the first pass has left its answers.
 *
 * Nothing new is decided here: the bridge is still stamped once per person, the read still has its
 * own gates (flag, who may be read, 20 hours, evidence, the daily spend cap) and its forget-epoch
 * guard, and each records its own spend. This only decides WHEN, and bounds how often:
 *  - a `onboarding_goals_done` row ends it for good (the daily job carries on from there);
 *  - every start first leaves a `onboarding_goals_try` row (fail closed when it cannot be read or
 *    written), at most ONBOARDING_GOALS_TRIES_PER_DAY in 24 hours, each after a doubling back-off.
 *    A read that keeps failing after its paid call can therefore cost three calls, not one a minute.
 * It is not marked done when the spend cap refused the read, there was too little evidence yet, or
 * something threw: the next try, or the daily job, picks it up.
 *
 * It waits ('waiting', no try used) while their onboarding answers are still being read into facts:
 * a read made a minute too early has no words of theirs to quote, keeps almost no line, and then
 * blocks a better read for 20 hours. Only answers from the last ONBOARDING_GOALS_WAIT_MS are waited
 * for, so a stuck entry cannot hold goals back for good.
 *
 * Returns null when nothing was started for any other reason. Logs carry codes only.
 */
export function makeGoalsStep(deps: GoalsStepDeps = {}): GoalsStep {
  const db = deps.db ?? supabase;
  const bridge = deps.bridge ?? ((userId: string) => bridgeGoals(userId));
  const lifecycle = deps.lifecycle ?? ((userId: string) => applyGoalLifecycle(userId));
  const read = deps.read ?? ((userId: string, options?: { reserveUsd?: number }) => readGoals(userId, options));
  const clock = deps.now ?? (() => new Date());
  return async (userId, options) => {
    const startedAt = clock();
    const dayAgo = new Date(startedAt.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const done = await db.from(Tables.SPEND_LEDGER).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('kind', ONBOARDING_GOALS_DONE);
    if (done.error) {
      console.error(`[onboarding-goals] user=${userId} not started: the done mark could not be read code=${done.error.code ?? 'unknown'}`);
      return null;
    }
    if ((done.count ?? 0) > 0) return null;
    const unread = await db.from(Tables.RAW_CONTENT).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('content_type', 'onboarding_profile')
      .in('processing_status', ['pending', 'processing']).gte('created_at', new Date(startedAt.getTime() - ONBOARDING_GOALS_WAIT_MS).toISOString());
    if (unread.error) {
      console.error(`[onboarding-goals] user=${userId} not started: their answers' reading could not be checked code=${unread.error.code ?? 'unknown'}`);
      return null;
    }
    if ((unread.count ?? 0) > 0) return 'waiting';
    const tries = await db.from(Tables.SPEND_LEDGER).select('at').eq('user_id', userId).eq('kind', ONBOARDING_GOALS_TRY).gte('at', dayAgo).order('at', { ascending: false }).limit(ONBOARDING_GOALS_TRIES_PER_DAY + 1);
    if (tries.error) {
      console.error(`[onboarding-goals] user=${userId} not started: its tries could not be read code=${tries.error.code ?? 'unknown'}`);
      return null;
    }
    const earlier = (tries.data ?? []) as Array<{ at: string }>;
    if (earlier.length >= ONBOARDING_GOALS_TRIES_PER_DAY) return null;
    if (earlier.length > 0 && startedAt.getTime() - new Date(earlier[0]!.at).getTime() < ONBOARDING_GOALS_BACKOFF_MS * 2 ** (earlier.length - 1)) return null;
    const mark = await db.from(Tables.SPEND_LEDGER).insert({ user_id: userId, at: startedAt.toISOString(), kind: ONBOARDING_GOALS_TRY, usd: 0, model: null });
    if (mark.error) {
      console.error(`[onboarding-goals] user=${userId} not started: the try could not be marked code=${mark.error.code ?? 'unknown'}`);
      return null;
    }

    // The daily job's order: rows from their stated words, then merge and expire, then the read.
    let bridged = true;
    try {
      await bridge(userId);
      await lifecycle(userId);
    } catch (err) {
      bridged = false;
      console.warn(`[onboarding-goals] user=${userId} goal rows not made code=${(err as { code?: string }).code ?? (err as Error).name}`);
    }
    let outcome: GoalsStepOutcome;
    try {
      const r = await read(userId, options?.besideEpisode ? { reserveUsd: ONBOARDING_EPISODE_RESERVE_USD } : undefined);
      outcome = r.read > 0 ? 'read' : ((r.skipped ?? 'failed') as GoalsStepOutcome);
    } catch (err) {
      outcome = 'failed';
      console.warn(`[onboarding-goals] user=${userId} read failed code=${(err as { code?: string }).code ?? (err as Error).name}`);
    }
    console.log(`[onboarding-goals] user=${userId} rows=${bridged ? 'ok' : 'failed'} read=${outcome}`);
    // The cap refused, too little has been read yet, or something threw: left open for the next try
    // (bounded above; a refusal or "too little" calls no model) and the daily job.
    if (!bridged || outcome === 'failed' || outcome === 'spend' || outcome === 'too_little') return outcome;
    const end = await db.from(Tables.SPEND_LEDGER).insert({ user_id: userId, at: clock().toISOString(), kind: ONBOARDING_GOALS_DONE, usd: 0, model: outcome });
    if (end.error) console.error(`[onboarding-goals] user=${userId} could not mark the goals step done code=${end.error.code ?? 'unknown'}`);
    return outcome;
  };
}

/** One goals step per person at a time in this process (the episode step and the tick's catch-up share it). */
export function oneGoalsStepPerPerson(step: GoalsStep): GoalsStep {
  const running = new Set<string>();
  return async (userId, options) => {
    if (running.has(userId)) return null;
    running.add(userId);
    try {
      return await step(userId, options);
    } finally {
      running.delete(userId);
    }
  };
}

/**
 * The first episode with the goals step beside it, not after it: the episode takes minutes, and the
 * Goals tab should not wait for it (nor the episode for the goals: F341). While the step says
 * 'waiting' (their answers are still being read) it is asked again every `pollMs`, but only for as
 * long as the episode is still being made: the episode's result is never held back for it, beyond one
 * step already under way. Whatever is left is the minute tick's catch-up. The goals step can never
 * fail the episode; its errors stay in its own log.
 */
export function withGoals(episode: AdvanceDeps['makeEpisode'], goals: GoalsStep, pollMs: number = ONBOARDING_GOALS_POLL_MS): AdvanceDeps['makeEpisode'] {
  return async (userId) => {
    let episodeOver = false;
    let wake: (() => void) | undefined;
    const beside = (async () => {
      for (;;) {
        // The episode beside it has not recorded its cost yet: the read counts it as spent when it asks the cap (L2).
        const outcome = await goals(userId, { besideEpisode: !episodeOver });
        if (outcome !== 'waiting' || episodeOver) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pollMs);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        if (episodeOver) return;
      }
    })().catch(() => undefined);
    try {
      return await episode(userId);
    } finally {
      episodeOver = true;
      wake?.();
      await beside;
    }
  };
}

/** The real goals step: the episode step and the tick's catch-up both use this one. */
export const defaultGoalsStep: GoalsStep = oneGoalsStepPerPerson(makeGoalsStep());

/**
 * Of these people, the ones whose onboarding goals step is not over (no `onboarding_goals_done`
 * row). One read per 500 people. When it cannot be asked, nobody is named: the step is skipped this
 * tick rather than started blind.
 */
export async function goalsStepPending(people: string[], db: typeof supabase = supabase): Promise<Set<string>> {
  const done = new Set<string>();
  for (const part of chunks(people, 500)) {
    const { data, error }: { data: unknown; error: { code?: string } | null } = await Promise.resolve()
      .then(() => db.from(Tables.SPEND_LEDGER).select('user_id').eq('kind', ONBOARDING_GOALS_DONE).in('user_id', part))
      .then((r) => r, () => ({ data: null, error: { code: 'call_failed' } }));
    if (error) {
      console.warn(`[onboarding-goals] could not ask whose goals step is over code=${error.code ?? 'unknown'}; none started this tick`);
      return new Set();
    }
    for (const r of (data ?? []) as Array<{ user_id: string }>) done.add(r.user_id);
  }
  return new Set(people.filter((id) => !done.has(id)));
}

/** The ledger kind that says the one first-pass re-run is settled for this person. $0; `model` = 'ran' | 'not_needed'. */
export const FIRST_PASS_RERUN = 'first_pass_rerun';
/** The Google sources whose first sync the re-run waits for. */
export const GOOGLE_PROVIDERS = ['gmail', 'google_calendar', 'google_docs'];
/** What those sources leave in raw_content. */
const GOOGLE_CONTENT_TYPES = ['gmail', 'calendar', 'google_docs'];
/** Jobs that read a connected source (a daily self-test, 'reconcile', is not one and is not waited for). */
const SYNC_JOB_TYPES = ['oauth_sync', 'initial_backfill', 'incremental_sync'];

export type FirstPassRerunOutcome = 'ran' | 'not_needed';
export type FirstPassRerunStep = (userId: string) => Promise<FirstPassRerunOutcome | null>;

/**
 * The domains the re-run may write (review of PR #176, H1; F391): who the person is and what they do.
 * It runs because mail, calendar and documents have just arrived, so it must never re-derive `want` or
 * `in_the_way`: those rest on what the person said or typed, and connector data only ever proposes.
 */
export const RERUN_DOMAINS: readonly string[] = ['who', 'do'];

export interface FirstPassRerunDeps {
  checkSpend?: (userId: string) => Promise<{ allowed: boolean; message?: string }>;
  run?: (userId: string) => Promise<{ cost: CostLine[]; poolSize: number }>;
  /** The model under the default `run` (the real first pass, limited to RERUN_DOMAINS). Ignored when `run` is given. */
  model?: FirstPassModel;
  ambientOn?: (userId: string) => Promise<boolean>;
  db?: typeof supabase;
  now?: () => Date;
}

/**
 * The first pass, once more, after the first Google sync has settled (B95, quick win Q3).
 *
 * Since F341 the first pass no longer waits for connected data: it runs minutes after the last
 * onboarding answer, usually before any mail or calendar has been read, and it ran once per person.
 * So the one broad "who is this person" read stood on the profile alone, for good. This runs it a
 * second time, ONCE per person, when all of this is true:
 *  - the first pass has run (a `first_pass` row), and no `first_pass_rerun` row exists;
 *  - they have a connected Google source, and every connected one has synced successfully once;
 *  - nothing is still being fetched or read (no sync job queued or running, no entry waiting), and
 *    nothing has arrived for QUIET_MS;
 *  - ambient is on, and the daily spend cap allows it.
 * If no Google material arrived after the first pass started, the pass already saw it all: the mark
 * is written as 'not_needed' and no model is called. Otherwise the mark ('ran') is written BEFORE
 * the run and never taken back, so a run that fails or is cut off is not tried again: one re-run,
 * whatever happens. It asks only the background domains (RERUN_DOMAINS: who, do), so at most two
 * model calls, and the `want` / `in_the_way` answers are never touched by what a sync brought in.
 * A re-run updates each guess in place (one first-pass derivation per question, run-first-pass.ts);
 * it never adds a second.
 *
 * Returns null while it is waiting (or when anything it needs could not be read: fail closed).
 */
export function makeFirstPassRerunStep(deps: FirstPassRerunDeps = {}): FirstPassRerunStep {
  const checkSpend = deps.checkSpend ?? checkDailySpend;
  const db = deps.db ?? supabase;
  const run = deps.run ?? ((userId: string) => runFirstPass(userId, { db, domains: RERUN_DOMAINS, ...(deps.model ? { model: deps.model } : {}) }));
  const ambientOn = deps.ambientOn ?? ((userId: string) => isAmbientOn(userId, db));
  const clock = deps.now ?? (() => new Date());
  const wait = (userId: string, what: string, code?: string) => {
    console.error(`[first-pass-rerun] user=${userId} not started: ${what} could not be read code=${code ?? 'unknown'}`);
    return null;
  };
  return async (userId) => {
    const now = clock();
    const marks = await db.from(Tables.SPEND_LEDGER).select('kind,at').eq('user_id', userId).in('kind', ['first_pass', FIRST_PASS_TRY, FIRST_PASS_RERUN]).order('at', { ascending: false }).limit(50);
    if (marks.error) return wait(userId, 'its marks', marks.error.code);
    const rows = (marks.data ?? []) as Array<{ kind: string; at: string }>;
    if (rows.some((r) => r.kind === FIRST_PASS_RERUN)) return null;
    const byTime = (a: { at: string }, b: { at: string }) => Date.parse(a.at) - Date.parse(b.at);
    const firstDone = rows.filter((r) => r.kind === 'first_pass').sort(byTime)[0]?.at;
    if (!firstDone) return null;
    // The pass read what was there when it STARTED: its try row, else (older rows) the mark it left at the end.
    const firstStarted = rows.filter((r) => r.kind === FIRST_PASS_TRY && Date.parse(r.at) <= Date.parse(firstDone)).sort(byTime).pop()?.at ?? firstDone;

    const connections = await db.from(Tables.INTEGRATION_CONNECTIONS).select('id').eq('user_id', userId).eq('status', 'connected').in('provider_id', GOOGLE_PROVIDERS);
    if (connections.error) return wait(userId, 'their sources', connections.error.code);
    const ids = ((connections.data ?? []) as Array<{ id: string }>).map((c) => c.id);
    if (ids.length === 0) return null;
    const states = await db.from(Tables.INTEGRATION_SYNC_STATES).select('connection_id,last_success_at').in('connection_id', ids);
    if (states.error) return wait(userId, 'their sync states', states.error.code);
    const synced = new Set(((states.data ?? []) as Array<{ connection_id: string; last_success_at: string | null }>).filter((r) => r.last_success_at).map((r) => r.connection_id));
    if (!ids.every((id) => synced.has(id))) return null;

    const [jobs, waiting, latest] = await Promise.all([
      db.from(Tables.INTEGRATION_JOBS).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('status', ['queued', 'leased', 'running']).in('job_type', SYNC_JOB_TYPES),
      db.from(Tables.RAW_CONTENT).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('processing_status', ['pending', 'processing']),
      db.from(Tables.RAW_CONTENT).select('created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    ]);
    if (jobs.error) return wait(userId, 'their sync jobs', jobs.error.code);
    if (waiting.error) return wait(userId, 'their unread entries', waiting.error.code);
    if (latest.error) return wait(userId, 'their latest arrival', latest.error.code);
    if ((jobs.count ?? 0) > 0 || (waiting.count ?? 0) > 0) return null;
    const lastArrivalAt = (latest.data as { created_at?: string } | null)?.created_at ?? null;
    if (lastArrivalAt && now.getTime() - new Date(lastArrivalAt).getTime() < QUIET_MS) return null;

    const settle = async (model: FirstPassRerunOutcome) => {
      const { error } = await db.from(Tables.SPEND_LEDGER).insert({ user_id: userId, at: now.toISOString(), kind: FIRST_PASS_RERUN, usd: 0, model });
      if (error) console.error(`[first-pass-rerun] user=${userId} could not be marked (${model}) code=${error.code ?? 'unknown'}`);
      return !error;
    };
    const since = await db.from(Tables.RAW_CONTENT).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('content_type', GOOGLE_CONTENT_TYPES).gt('created_at', firstStarted);
    if (since.error) return wait(userId, 'what arrived since', since.error.code);
    if ((since.count ?? 0) === 0) {
      // Everything Google sent was already there when the first pass read: nothing to add, and never asked again.
      return (await settle('not_needed')) ? 'not_needed' : null;
    }

    if (!(await ambientOn(userId))) return null;
    const spend = await checkSpend(userId);
    if (!spend.allowed) {
      console.warn(`[first-pass-rerun] user=${userId} waiting: ${spend.message ?? 'over the spending limit'}`);
      return null;
    }
    // Marked before the run (fail closed): whatever happens next, this person is not re-run again.
    if (!(await settle('ran'))) return null;
    try {
      const report = await run(userId);
      const paid = report.cost.some((l) => l.usd > 0);
      let written = 0;
      for (let i = 0; paid && written === 0 && i < COST_WRITE_TRIES; i++) written = await recordSpend(userId, 'first_pass', report.cost, { db, now: clock() });
      if (paid && written === 0) console.error(`[first-pass-rerun] user=${userId} cost not recorded after ${COST_WRITE_TRIES} tries`);
      console.log(`[first-pass-rerun] user=${userId} ran pool=${report.poolSize} new_since_first=${since.count ?? 0}`);
    } catch (err) {
      // Provider errors can carry the person's words: the name only.
      console.error(`[first-pass-rerun] user=${userId} failed code=${(err as { code?: string }).code ?? (err as Error).name}; not tried again`);
    }
    return 'ran';
  };
}

/** The real re-run step, one per person at a time in this process. */
export const defaultFirstPassRerunStep: FirstPassRerunStep = (() => {
  const step = makeFirstPassRerunStep();
  const running = new Set<string>();
  return async (userId) => {
    if (running.has(userId)) return null;
    running.add(userId);
    try {
      return await step(userId);
    } finally {
      running.delete(userId);
    }
  };
})();

/**
 * Of these people, the ones a first-pass re-run could still be owed to: no `first_pass_rerun` row
 * and at least one connected Google source. Two reads per 500 people, so the minute tick does not
 * look at each person's sync state for three days. When either cannot be asked, nobody is named.
 */
export async function firstPassRerunPending(people: string[], db: typeof supabase = supabase): Promise<Set<string>> {
  const pending = new Set<string>();
  for (const part of chunks(people, 500)) {
    const ask = async (q: () => PromiseLike<{ data: unknown; error: { code?: string } | null }>) =>
      Promise.resolve().then(q).then((r) => r, () => ({ data: null, error: { code: 'call_failed' } }));
    const settled = await ask(() => db.from(Tables.SPEND_LEDGER).select('user_id').eq('kind', FIRST_PASS_RERUN).in('user_id', part));
    const google = settled.error ? settled : await ask(() => db.from(Tables.INTEGRATION_CONNECTIONS).select('user_id').eq('status', 'connected').in('provider_id', GOOGLE_PROVIDERS).in('user_id', part));
    if (settled.error || google.error) {
      console.warn(`[first-pass-rerun] could not ask who is owed a re-run code=${(settled.error ?? google.error)?.code ?? 'unknown'}; none started this tick`);
      return new Set();
    }
    const over = new Set(((settled.data ?? []) as Array<{ user_id: string }>).map((r) => r.user_id));
    for (const r of (google.data ?? []) as Array<{ user_id: string }>) if (!over.has(r.user_id)) pending.add(r.user_id);
  }
  return pending;
}

/** The real steps behind advanceOnboarding. */
export const defaultAdvanceDeps: AdvanceDeps = {
  loadFacts: (userId) => loadOnboardingFacts(userId),
  firstPass: onePerPerson(makeFirstPassStep()),
  // One episode run per person at a time in this process: a retried POST /onboarding/advance (the
  // caller timed out) must not start a second one before the first's trace says "running" (review, finding 7).
  // The goals step runs beside it (Q1), so the Goals tab fills while the episode is being made.
  makeEpisode: withGoals(onePerPerson(makeEpisodeStep()) as AdvanceDeps['makeEpisode'], defaultGoalsStep),
  mayMakeEpisode: async (userId) => (await checkDailySpend(userId)).allowed,
};

/** People mid-onboarding: accounts, or onboarding answers, from the last three days. */
const ONBOARDING_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const inFlight = new Set<string>();

/**
 * One advance per person at a time in this process, shared by the cron tick and
 * POST /onboarding/advance (review, finding 7). `busy` is answered when one is already running.
 */
export async function advanceOnce<T>(userId: string, run: () => Promise<T>, busy: () => Promise<T> | T): Promise<T> {
  if (inFlight.has(userId)) return busy();
  inFlight.add(userId);
  try {
    return await run();
  } finally {
    inFlight.delete(userId);
  }
}

/**
 * Accounts from the window, plus anyone whose onboarding answers arrived in it:
 * someone invited after waiting more than three days answers long after their
 * account was made, and would otherwise never be stepped (review, #144).
 */
export async function peopleMidOnboarding(since: string, db: typeof supabase = supabase): Promise<string[] | null> {
  // Both reads page: more than 1,000 sign-ups, or answers, in three days used to be cut off silently (audit C2, B201).
  const [accounts, answering] = await Promise.all([
    selectAll<{ id: string }>((from, to) => db.from(Tables.USERS).select('id').gte('created_at', since).order('id').range(from, to))
      .then((rows) => ({ rows, error: null as string | null }), (err: Error) => ({ rows: [] as Array<{ id: string }>, error: err.message })),
    peopleWithMaterialSince(since, { contentType: 'onboarding_profile', db })
      .then((ids) => ({ ids, error: null as string | null }), (err: Error) => ({ ids: [] as string[], error: err.message })),
  ]);
  if (accounts.error) {
    console.error('[onboarding-pipeline] could not list new accounts:', accounts.error);
    return null;
  }
  if (answering.error) console.error(`[onboarding-pipeline] could not list recent answers: ${answering.error}`);
  const ids = new Set(accounts.rows.map((r) => r.id));
  for (const id of answering.ids) ids.add(id);
  return [...ids];
}

/**
 * The people this tick can do nothing for: a first episode is ready, or it
 * ended quiet and nothing has arrived since (onboarding_settled, migration 166).
 * Asked in one call so they are not each read with 13 queries every minute for
 * three days (audit C11). Anyone the call does not name is stepped the long
 * way, and when the call fails nobody is dropped.
 */
export async function settledPeople(people: string[], db: typeof supabase = supabase): Promise<Set<string>> {
  const settled = new Set<string>();
  for (const part of chunks(people, 500)) {
    const { data, error }: { data: unknown; error: { code?: string } | null } = await Promise.resolve()
      .then(() => db.rpc('onboarding_settled', { p_users: part }))
      .then((r) => r, () => ({ data: null, error: { code: 'call_failed' } }));
    if (error) {
      console.warn(`[onboarding-pipeline] could not ask who is settled code=${error.code ?? 'unknown'}; stepping everyone`);
      return new Set();
    }
    for (const r of (data ?? []) as Array<{ user_id: string }>) settled.add(r.user_id);
  }
  return settled;
}

/** One instance steps a person at a time; a step can run a first pass and an episode, so the lease is renewed while it works. */
const PERSON_LEASE_SECONDS = 300;

/**
 * advanceOnce, plus the per-person lease the minute tick takes (review of PR #176, L1). POST /onboarding/advance
 * used to hold only the in-process guard, so the route on one instance and the tick on another (every deploy
 * runs two) could each start the goals step and pay for two goal reads. With the same `onboarding:<id>` lease,
 * whoever comes second starts nothing and answers `busy()`. When the lease cannot be asked for, nothing is
 * started either (the tick comes round again in a minute); without migration 166 it runs unguarded, as before.
 */
export async function advanceLeased<T>(userId: string, run: () => Promise<T>, busy: () => Promise<T> | T, lease: WithLeaseOptions = {}): Promise<T> {
  return advanceOnce(userId, async () => {
    const leased = await withLease(`onboarding:${userId}`, run, { ttlSeconds: PERSON_LEASE_SECONDS, ...lease });
    return leased.ran ? leased.value : busy();
  }, busy);
}

export interface OnboardingTickOptions {
  /** Who is mid-onboarding; the database by default. */
  people?: () => Promise<string[] | null>;
  /** Who of them is finished; the database by default. */
  settled?: (people: string[]) => Promise<Set<string>>;
  lease?: WithLeaseOptions;
  /** Whose onboarding goals step is not over; the database by default. */
  goalsPending?: (people: string[]) => Promise<Set<string>>;
  /** The onboarding goals step (Q1); the real one by default. */
  goals?: GoalsStep;
  /** Who could still be owed the one first-pass re-run (Q3); the database by default. */
  rerunPending?: (people: string[]) => Promise<Set<string>>;
  /** The first-pass re-run (Q3); the real one by default. */
  rerun?: FirstPassRerunStep;
}

/** Stages at which the first pass has left its answers: the goals step may run. */
const PAST_UNDERSTANDING = new Set(['making_episode', 'quiet', 'ready']);

/**
 * Every minute: move each person mid-onboarding along (the first pass and the
 * episode in one go, F341; then the goals step, Q1, and the one first-pass re-run, Q3). One person at a time per tick, and never two ticks on the same person at once:
 * not in this process (advanceOnce) and not across instances (a lease per person, audit C5, B204: during a
 * deploy the old and the new instance both tick, and both used to run the first pass and the first episode).
 *
 * There is no tick-wide guard on purpose: a tick spends minutes on one person's episode, and the next
 * tick is what moves everyone else on meanwhile.
 */
export async function runOnboardingPipeline(deps: AdvanceDeps = defaultAdvanceDeps, options: OnboardingTickOptions = {}): Promise<void> {
  const since = new Date(Date.now() - ONBOARDING_WINDOW_MS).toISOString();
  const everyone = await (options.people ?? (() => peopleMidOnboarding(since)))();
  if (!everyone) return;
  const settled = everyone.length > 0 ? await (options.settled ?? ((ids: string[]) => settledPeople(ids)))(everyone) : new Set<string>();
  // Q1: the goals step is the last thing onboarding does. Most people get it beside their first episode
  // (withGoals); this is the catch-up for everyone else past the first pass: the episode ended quiet, its
  // tries ran out, or the step's own try was refused. Settled people are asked about in one read, not each.
  const goalsPending = everyone.length > 0 ? await (options.goalsPending ?? ((ids: string[]) => goalsStepPending(ids)))(everyone) : new Set<string>();
  const goals = options.goals ?? defaultGoalsStep;
  // Q3 (B95): the first pass once more, after the first Google sync settles. By then most people are
  // settled (their episode is ready), so they are asked about here in two reads, not skipped.
  const rerunPending = everyone.length > 0 ? await (options.rerunPending ?? ((ids: string[]) => firstPassRerunPending(ids)))(everyone) : new Set<string>();
  const rerun = options.rerun ?? defaultFirstPassRerunStep;
  for (const id of everyone) {
    const isSettled = settled.has(id);
    if (isSettled && !goalsPending.has(id) && !rerunPending.has(id)) continue;
    try {
      const stepped = await advanceOnce(
        id,
        async () => {
          const leased = await withLease(`onboarding:${id}`, async () => {
            const step = isSettled ? null : await advanceTowardEpisode(id, deps);
            // Settled people skipped stageFor, which is what holds back someone suspended: asked here instead.
            const past = isSettled ? !(await nothingMadeYetFor(id)) : (step !== null && PAST_UNDERSTANDING.has(step.stage));
            // A failure here is the goals step's own: it never undoes or re-runs the step above.
            if (past && goalsPending.has(id)) await goals(id).catch((err) => console.warn(`[onboarding-goals] user=${id} failed code=${(err as { code?: string }).code ?? (err as Error).name}`));
            if (past && rerunPending.has(id)) await rerun(id).catch((err) => console.warn(`[first-pass-rerun] user=${id} failed code=${(err as { code?: string }).code ?? (err as Error).name}`));
            return step;
          }, { ttlSeconds: PERSON_LEASE_SECONDS, ...options.lease });
          return leased.ran ? leased.value : null;
        },
        () => null,
      );
      if (stepped && stepped.action !== 'nothing_to_do' && stepped.action !== 'waiting_for_reading') {
        console.log(`[onboarding-pipeline] user=${id} stage=${stepped.stage} -> ${stepped.action}`);
      }
    } catch (err) {
      console.error(`[onboarding-pipeline] user=${id} failed:`, err instanceof Error ? err.message : err);
    }
  }
}
