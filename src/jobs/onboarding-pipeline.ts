import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { runFirstPass } from '../questions/run-first-pass';
import { runPodcast, type PodcastResult } from '../pipelines/podcast';
import { checkDailySpend } from '../pipelines/spend-guard';
import { recordSpend } from '../pipelines/spend-ledger';
import type { CostLine } from '../pipelines/trace';
import { advanceTowardEpisode, loadOnboardingFacts, FIRST_EPISODE_TRY, FIRST_EPISODE_NOTE, type AdvanceDeps } from '../onboarding/pipeline';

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

/** The real steps behind advanceOnboarding. */
export const defaultAdvanceDeps: AdvanceDeps = {
  loadFacts: (userId) => loadOnboardingFacts(userId),
  firstPass: onePerPerson(makeFirstPassStep()),
  // One episode run per person at a time in this process: a retried POST /onboarding/advance (the
  // caller timed out) must not start a second one before the first's trace says "running" (review, finding 7).
  makeEpisode: onePerPerson(makeEpisodeStep()) as AdvanceDeps['makeEpisode'],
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
async function peopleMidOnboarding(since: string): Promise<string[] | null> {
  const [accounts, answering] = await Promise.all([
    supabase.from(Tables.USERS).select('id').gte('created_at', since),
    supabase.from(Tables.RAW_CONTENT).select('user_id').eq('content_type', 'onboarding_profile').gte('created_at', since),
  ]);
  if (accounts.error) {
    console.error('[onboarding-pipeline] could not list new accounts:', accounts.error.message);
    return null;
  }
  if (answering.error) console.error(`[onboarding-pipeline] could not list recent answers code=${answering.error.code ?? 'unknown'}`);
  const ids = new Set(((accounts.data ?? []) as Array<{ id: string }>).map((r) => r.id));
  for (const r of (answering.data ?? []) as Array<{ user_id: string }>) ids.add(r.user_id);
  return [...ids];
}

/**
 * Every minute: move each person mid-onboarding along (the first pass and the
 * episode in one go, F341). One person at a time per tick, and never two ticks on the same person at once.
 */
export async function runOnboardingPipeline(deps: AdvanceDeps = defaultAdvanceDeps): Promise<void> {
  const since = new Date(Date.now() - ONBOARDING_WINDOW_MS).toISOString();
  const people = await peopleMidOnboarding(since);
  if (!people) return;
  for (const id of people) {
    try {
      const stepped = await advanceOnce(id, () => advanceTowardEpisode(id, deps), () => null);
      if (stepped && stepped.action !== 'nothing_to_do' && stepped.action !== 'waiting_for_reading') {
        console.log(`[onboarding-pipeline] user=${id} stage=${stepped.stage} -> ${stepped.action}`);
      }
    } catch (err) {
      console.error(`[onboarding-pipeline] user=${id} failed:`, err instanceof Error ? err.message : err);
    }
  }
}
