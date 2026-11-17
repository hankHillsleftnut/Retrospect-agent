/**
 * The onboarding pipeline: from "they just connected their data" to "their
 * first episode is ready", with nobody running anything by hand.
 *
 * Founder, 19 October 2026: the first episode should arrive without a tap,
 * once everything they connected has been read. Until now the first guess at
 * the 36 questions (the first pass) only ever ran when someone typed a command,
 * so a new tester would never have had one.
 *
 * Stages, in order:
 *   reading         still answering the onboarding questions (access approved or
 *                   waitlisted). Someone who has finished the questions is
 *                   never held here for their connected data (F341): the first
 *                   episode stands on their answers, and mail that is still
 *                   being read feeds what comes after. Only a person with no
 *                   answers on record waits for their data to be read.
 *   understanding   read; the first pass at the 36 questions comes next
 *   making_episode  answered; the first episode comes next (or is being made)
 *   quiet           the first episode was tried and came to nothing to say
 *                   (planner v2 quiet_week / nothing_safe_to_say, or the old
 *                   writer on thin data); it is not tried again (BR.quiet)
 *   ready           a finished episode exists -- the app can bring them in
 *
 * advanceOnboarding() does the next step and is safe to call repeatedly.
 *
 * Goals are the last thing it leaves (Q1, 16 Nov 2026): once the first pass has
 * run, the goal rows and the goal read are made beside the first episode, not
 * only by the 05:00 UTC job (jobs/onboarding-pipeline.ts, makeGoalsStep).
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';

export type OnboardingStage = 'reading' | 'understanding' | 'making_episode' | 'quiet' | 'ready';

/** Failed first-episode tries allowed per person per rolling 24 hours (BR.quiet). */
export const FIRST_EPISODE_TRIES_PER_DAY = 3;
/** The ledger kind every first-episode attempt that made no episode leaves behind. */
export const FIRST_EPISODE_TRY = 'first_episode_try';
/** Marks that end the first episode: a state, not a failure. */
export const QUIET_OUTCOMES = ['quiet_week', 'nothing_safe_to_say'] as const;
/**
 * The note every first-episode podcast run carries in its trace: the fallback
 * try count matches on it, so a weekly or manual run never uses up a try.
 * (Planner v2 prefixes its own tag, hence a contains match.)
 */
export const FIRST_EPISODE_NOTE = 'first episode (onboarding pipeline)';

export interface OnboardingFacts {
  /** Integration jobs still queued or running. */
  outstandingJobs: number;
  /** Entries still waiting to be read. */
  outstandingRows: number;
  /** When the latest material arrived. */
  lastArrivalAt: string | null;
  /** When onboarding began (their account was created). */
  startedAt: string;
  answers: number;
  /**
   * First passes already tried: their spend_ledger rows (kind 'first_pass').
   * One run that finds nothing to answer still counts, so it is not re-run
   * every tick until the spending cap trips.
   */
  firstPassRuns: number;
  episodesReady: number;
  /** An episode run started in the last 15 minutes and not finished. */
  episodeRunning: boolean;
  /**
   * A first-episode try ended quiet (spend_ledger kind 'first_episode_try',
   * model quiet_week or nothing_safe_to_say) and nothing has arrived since:
   * the first episode is over, no writer runs again for it. Material that
   * lands after the mark (a slow import past the reading timeout) reopens it,
   * bounded by firstEpisodeTries24h.
   */
  firstEpisodeQuiet: boolean;
  /**
   * First-episode tries in the last 24 hours: at most FIRST_EPISODE_TRIES_PER_DAY
   * run. The larger of the ledger marks and the podcast traces the runs write
   * themselves, so a mark that keeps failing to write still cannot rerun the
   * writer every tick.
   */
  firstEpisodeTries24h: number;
  /**
   * users.access (backend migration 007). 'approved' or 'waitlisted' means they
   * are still answering the onboarding questions: the app calls
   * POST /v2/onboarding/complete after the last answer, which makes them 'member'.
   * null where the column does not exist yet (behaves as before).
   */
  access: string | null;
  /**
   * They have answered the onboarding questions: a composed profile row exists
   * (backend src/onboarding/store.ts writes one per answer). With this and an
   * access past the questions, the first episode no longer waits for connected
   * data to be read (F341, B08: it waited 18 minutes on 150 mails).
   * Optional so a caller that never set it behaves as before.
   */
  hasOwnAnswers?: boolean;
}

/**
 * Still answering the questions: nothing is made from their answers until they
 * finish. Suspended: nothing is made for them at all (no model spend).
 */
const NOTHING_MADE_YET = new Set(['approved', 'waitlisted', 'suspended']);

/** Quiet for this long with nothing outstanding counts as "everything read". */
export const QUIET_MS = 2 * 60 * 1000;
/** Never keep someone waiting on reading longer than this. */
export const READING_TIMEOUT_MS = 20 * 60 * 1000;

export function stageFor(f: OnboardingFacts, now: Date): OnboardingStage {
  // Before the timeout below: someone who waited for an invite is past 20 minutes on their first tick.
  if (f.access !== null && NOTHING_MADE_YET.has(f.access)) return 'reading';
  const sinceStart = now.getTime() - new Date(f.startedAt).getTime();
  const quietFor = f.lastArrivalAt ? now.getTime() - new Date(f.lastArrivalAt).getTime() : Infinity;
  const nothingOutstanding = f.outstandingJobs === 0 && f.outstandingRows === 0;
  // Finished the questions (access is known and past them) with answers on record: go now (F341).
  const answered = f.access !== null && f.hasOwnAnswers === true;
  const readingDone = answered || (nothingOutstanding && quietFor >= QUIET_MS) || sinceStart >= READING_TIMEOUT_MS;
  if (!readingDone) return 'reading';
  // The first pass runs once per person: after one try, even one that answered nothing, the episode comes next.
  if (f.answers === 0 && f.firstPassRuns === 0) return 'understanding';
  if (f.episodesReady > 0) return 'ready';
  // Tried, and there was nothing to say: over, not retried (a quiet week is a state, not a failure).
  if (f.firstEpisodeQuiet) return 'quiet';
  return 'making_episode';
}

export async function loadOnboardingFacts(userId: string, db: typeof supabase = supabase, now = new Date()): Promise<OnboardingFacts> {
  const count = async (q: PromiseLike<{ count: number | null }>) => (await q).count ?? 0;
  // The gates that stop model spend fail closed: an unknown count stops this tick rather than counting as zero.
  const countOrThrow = async (what: string, q: PromiseLike<{ count: number | null; error: { code?: string } | null }>) => {
    const r = await q;
    if (r.error) throw new Error(`could not count ${what} code=${r.error.code ?? 'unknown'}`);
    return r.count ?? 0;
  };
  const recent = new Date(now.getTime() - 15 * 60 * 1000).toISOString();
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const [user, access, outstandingJobs, outstandingRows, latest, answers, firstPassRuns, episodesReady, running, quietMark, ledgerTries24h, traceTries24h, ownAnswers] = await Promise.all([
    db.from(Tables.USERS).select('created_at').eq('id', userId).single(),
    loadAccess(userId, db),
    count(db.from(Tables.INTEGRATION_JOBS).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('status', ['queued', 'leased', 'running'])),
    count(db.from(Tables.RAW_CONTENT).select('id', { count: 'exact', head: true }).eq('user_id', userId).in('processing_status', ['pending', 'processing'])),
    db.from(Tables.RAW_CONTENT).select('created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    count(db.from(Tables.QUESTION_ANSWERS).select('id', { count: 'exact', head: true }).eq('user_id', userId)),
    count(db.from(Tables.SPEND_LEDGER).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('kind', 'first_pass')),
    count(db.from(Tables.PODCAST_EPISODES).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('status', 'ready')),
    count(db.from(Tables.PIPELINE_RUN_TRACES).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('kind', 'podcast').eq('status', 'running').gte('started_at', recent)),
    db.from(Tables.SPEND_LEDGER).select('at').eq('user_id', userId).eq('kind', FIRST_EPISODE_TRY).in('model', [...QUIET_OUTCOMES]).order('at', { ascending: false }).limit(1).maybeSingle(),
    countOrThrow('first-episode tries', db.from(Tables.SPEND_LEDGER).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('kind', FIRST_EPISODE_TRY).gte('at', dayAgo)),
    countOrThrow('first-episode runs', db.from(Tables.PIPELINE_RUN_TRACES).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('kind', 'podcast').like('notes', `%${FIRST_EPISODE_NOTE}%`).gte('started_at', dayAgo)),
    count(db.from(Tables.RAW_CONTENT).select('id', { count: 'exact', head: true }).eq('user_id', userId).eq('content_type', 'onboarding_profile')),
  ]);
  if (quietMark.error) throw new Error(`could not read the quiet mark code=${quietMark.error.code ?? 'unknown'}`);
  // An unknown latest arrival must not pass a stale quiet mark off as current.
  if (latest.error) throw new Error(`could not read the latest arrival code=${latest.error.code ?? 'unknown'}`);
  const quietAt = (quietMark.data as { at?: string } | null)?.at ?? null;
  const lastArrivalAt = (latest.data as { created_at?: string } | null)?.created_at ?? null;
  return {
    outstandingJobs,
    outstandingRows,
    lastArrivalAt,
    startedAt: (user.data as { created_at?: string } | null)?.created_at ?? now.toISOString(),
    answers,
    firstPassRuns,
    episodesReady,
    episodeRunning: running > 0,
    firstEpisodeQuiet: quietAt !== null && (lastArrivalAt === null || new Date(lastArrivalAt).getTime() <= new Date(quietAt).getTime()),
    firstEpisodeTries24h: Math.max(ledgerTries24h, traceTries24h),
    access,
    hasOwnAnswers: ownAnswers > 0,
  };
}

/** Postgres "undefined column": a database without backend migration 007. */
const UNDEFINED_COLUMN = '42703';

/**
 * Nothing may be made for this person right now: still answering the questions, or suspended.
 * For steps that do not go through stageFor (the goals catch-up for someone already settled).
 * Throws when access cannot be read, so the caller stops rather than spends.
 */
export async function nothingMadeYetFor(userId: string, db: typeof supabase = supabase): Promise<boolean> {
  const access = await loadAccess(userId, db);
  return access !== null && NOTHING_MADE_YET.has(access);
}

async function loadAccess(userId: string, db: typeof supabase): Promise<string | null> {
  const { data, error } = await db.from(Tables.USERS).select('access').eq('id', userId).maybeSingle();
  if (error?.code === UNDEFINED_COLUMN) return null;
  // Any other failure stops this tick rather than treating them as finished.
  if (error) throw new Error(`could not read access code=${error.code ?? 'unknown'}`);
  return (data as { access?: string | null } | null)?.access ?? null;
}

export interface AdvanceDeps {
  loadFacts: (userId: string) => Promise<OnboardingFacts>;
  firstPass: (userId: string) => Promise<unknown>;
  makeEpisode: (userId: string) => Promise<unknown>;
  mayMakeEpisode: (userId: string) => Promise<boolean>;
  now?: () => Date;
}

export type AdvanceAction =
  | 'waiting_for_reading'
  | 'ran_first_pass'
  | 'made_episode'
  | 'episode_already_running'
  /** FIRST_EPISODE_TRIES_PER_DAY first-episode tries in the last 24 hours: no model call until one ages out. */
  | 'tries_used_today'
  | 'over_spending_limit'
  /** Another advance for this person is running in this process (cron tick or an earlier request). */
  | 'already_advancing'
  | 'nothing_to_do';

export async function advanceOnboarding(userId: string, deps: AdvanceDeps): Promise<{ stage: OnboardingStage; action: AdvanceAction }> {
  const now = (deps.now ?? (() => new Date()))();
  const facts = await deps.loadFacts(userId);
  const stage = stageFor(facts, now);
  switch (stage) {
    case 'reading':
      return { stage, action: 'waiting_for_reading' };
    case 'understanding':
      await deps.firstPass(userId);
      return { stage, action: 'ran_first_pass' };
    case 'making_episode':
      if (facts.episodeRunning) return { stage, action: 'episode_already_running' };
      if (facts.firstEpisodeTries24h >= FIRST_EPISODE_TRIES_PER_DAY) return { stage, action: 'tries_used_today' };
      if (!(await deps.mayMakeEpisode(userId))) return { stage, action: 'over_spending_limit' };
      await deps.makeEpisode(userId);
      return { stage, action: 'made_episode' };
    default:
      return { stage, action: 'nothing_to_do' };
  }
}

/**
 * The next step, and the episode straight after it when the first step was the
 * first pass AND that pass left its mark (F341): the cron and
 * POST /onboarding/advance used to take one step per tick, so the episode
 * started a tick after the first pass ended with nothing in between.
 *
 * The first pass is never run twice in one call (PR #173 review, finding 1):
 * after it, the facts are read again, and only a person who is no longer at
 * "understanding" is stepped on. A pass that left no mark (refused by the cap,
 * its cost unwritten, nothing to read) is reported as it was and waits for a
 * later tick and its own back-off (jobs/onboarding-pipeline.ts).
 */
export async function advanceTowardEpisode(userId: string, deps: AdvanceDeps): Promise<{ stage: OnboardingStage; action: AdvanceAction }> {
  const first = await advanceOnboarding(userId, deps);
  if (first.action !== 'ran_first_pass') return first;
  const now = (deps.now ?? (() => new Date()))();
  if (stageFor(await deps.loadFacts(userId), now) === 'understanding') return first;
  const second = await advanceOnboarding(userId, deps);
  // Raced back to "understanding" between the two reads: advanceOnboarding ran the step again, which its own bounds cover.
  return second;
}
