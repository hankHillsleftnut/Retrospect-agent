import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { allowedIds } from './read';
import { forgottenOf, redactForgotten } from '../forget/marks';

const FRAMEWORK = 'goal.stillOnIt';
const DAY = 864e5;
export type QuestionSkipped = 'off' | 'not_allowed' | 'asked_this_week' | 'open_one' | 'no_goal' | 'forgotten';
export interface QuestionDeps { db?: typeof supabase; now?: Date }
interface Goal { id: string; title: string; created_at: string }
interface Question { supports: Array<{ kind: string; id: string }>; status: string; created_at: string; status_at: string }

async function rows<T>(query: PromiseLike<{ data: unknown; error: { code?: string } | null }>): Promise<T[]> {
  const { data, error } = await query;
  // Never carry database messages: an error can include the title being inserted.
  if (error) throw new Error('goal_question_db');
  return (data ?? []) as T[];
}

/** One gentle question through the existing guess cards; no model call. */
export async function askGoalQuestion(userId: string, deps: QuestionDeps = {}): Promise<{ asked: boolean; skipped: QuestionSkipped | null }> {
  const skip = (skipped: QuestionSkipped) => ({ asked: false, skipped });
  if (process.env.ENABLE_GOAL_QUESTIONS !== 'true') return skip('off');
  if (!allowedIds().has(userId)) return skip('not_allowed');
  const db = deps.db ?? supabase;
  const now = deps.now ?? new Date();
  const history = await rows<Question>(db.from(Tables.HYPOTHESES).select('supports,status,created_at,status_at')
    .eq('user_id', userId).eq('framework', FRAMEWORK));
  if (history.some((h) => Date.parse(h.created_at) >= now.getTime() - 7 * DAY)) return skip('asked_this_week');
  if (history.some((h) => h.status === 'stored' || h.status === 'offered')) return skip('open_one');

  // Forget deletes goals from the entry's facts/onboarding words (forget/entry.ts).
  // Capture its epoch before reading titles, and refuse a stale selection if it changes.
  const epoch = async () => (await rows<{ n: number | string }>(db.from(Tables.GOAL_FORGET_EPOCH).select('n').eq('user_id', userId)))[0]?.n ?? 0;
  const seen = String(await epoch());
  const goals = await rows<Goal>(db.from(Tables.GOALS).select('id,title,created_at').eq('user_id', userId).eq('status', 'active').order('created_at').order('id'));
  if (!goals.length) return skip('no_goal');
  const [understanding] = await rows<{ document: { forgotten?: unknown } }>(db.from(Tables.USER_UNDERSTANDING).select('document').eq('user_id', userId).order('version', { ascending: false }).limit(1));
  const remembered = goals.filter((g) => redactForgotten({
    forgotten: forgottenOf(understanding?.document),
    active_goals: [{ goal_id: g.id, title: g.title, what_its_really_about: '' }],
  }).removed === 0);
  const forGoal = (id: string) => history.filter((h) => h.supports.some((s) => s.kind === 'goal' && s.id === id));
  const latest = (id: string) => Math.max(-Infinity, ...forGoal(id).map((h) => Date.parse(h.created_at)));
  const candidates = remembered.filter((g) => !forGoal(g.id).some((h) => h.status === 'declined' && Date.parse(h.status_at) > now.getTime() - 60 * DAY));
  candidates.sort((a, b) => {
    const x = latest(a.id), y = latest(b.id);
    return (x === y ? 0 : x < y ? -1 : 1) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
  });
  const goal = candidates[0];
  if (!goal) return skip(remembered.length < goals.length ? 'forgotten' : 'no_goal');
  if (String(await epoch()) !== seen) return skip('forgotten');
  const [current] = await rows<Goal>(db.from(Tables.GOALS).select('id,title,created_at').eq('user_id', userId).eq('id', goal.id).eq('status', 'active'));
  if (!current) return skip('forgotten');
  await rows(db.from(Tables.HYPOTHESES).insert({
    user_id: userId, framework: FRAMEWORK, domain_id: null,
    question: 'is this goal still something you want?', // the title stays out of the row: forget never touches hypotheses
    rationale: 'you said this was on your mind', supports: [{ kind: 'goal', id: goal.id }],
    status: 'stored', model_version: 'goal-question-v1', created_at: now.toISOString(), status_at: now.toISOString(),
  }));
  return { asked: true, skipped: null };
}
