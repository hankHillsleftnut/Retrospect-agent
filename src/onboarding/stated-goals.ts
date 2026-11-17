/**
 * The goals someone states in onboarding, read straight from their answers.
 *
 * Onboarding used to get its goals by running the whole ingest pipeline and
 * then reading the portrait that Cook 0 rewrote. That took minutes (the "94%"
 * hang) and, since facts-only reading stopped running Cook 0 on new material
 * (#31), would return nothing for a new user. This is one model call over the
 * answers themselves, in seconds. The answers are still read in full by the
 * pipeline afterwards; this only decides what the screen shows.
 *
 * Goal 7 (understanding reported goals): every goal must quote the person's own
 * words, checked against the answers, so nothing is invented.
 *
 * Q6 (F387/F390, 16 Nov 2026): up to 8 goals, and each may carry a "why" and a
 * "what done looks like", only when the person said so (each with its own
 * verified quote). The shape stays backward-compatible: title, description,
 * reasoning and quote are unchanged and always present; the new keys are
 * optional and simply absent otherwise.
 */

import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { verifyExcerpt } from '../brain/verify-span';
import { config } from '../config';

/** Up to 8 since Q6 (F390, 16 Nov 2026); it was 5. Fewer is still fine. */
export const MAX_STATED_GOALS = 8;
/** `why` and `doneLooksLike` are one sentence each; anything longer is cut here. */
export const MAX_DETAIL_CHARS = 300;

export interface StatedGoal {
  title: string;
  description: string;
  /** One sentence on why it matters, or ''. Always a string: the backend and the app read it as one. */
  reasoning: string;
  /** Their exact words the goal rests on, verified present in the answers. */
  quote: string;
  /**
   * Why they want it, in one sentence. Present ONLY when the person said why, and the words they said
   * it in (`whyQuote`) were found in their answers; otherwise the key is absent (Q6).
   */
  why?: string;
  whyQuote?: string;
  /**
   * What "done" looks like for them (a date, a number, a concrete outcome), in one sentence. Present
   * ONLY when the person said so, and `doneQuote` was found in their answers; otherwise absent (Q6).
   */
  doneLooksLike?: string;
  doneQuote?: string;
}

export const STATED_GOALS_SYSTEM = `You read a person's answers to a few onboarding questions and list the goals they have stated or clearly expressed wanting.

Rules:
- Only goals they actually expressed. Never invent one, never add a goal they "should" have.
- At most ${MAX_STATED_GOALS}, most important first. Fewer is fine. None is fine if they expressed none. Two things they named separately are two goals; do not merge them, and do not split one into several.
- title: a few words, in their framing, not therapy language.
- description: one sentence on what the goal is really about, grounded in what they wrote.
- reasoning: one sentence on why it matters to them, from their own words. Empty if they didn't say.
- quote: the exact words from their answers the goal rests on, copied character for character. 5 to 30 words.
- why: ONLY if they said why they want this: one sentence saying it. With it, whyQuote: the exact words where they said why, copied character for character. If they did not say why, leave both out. Never guess a reason.
- doneLooksLike: ONLY if they said what reaching it looks like (a date, a number, a concrete outcome): one sentence saying it. With it, doneQuote: the exact words where they said so, copied character for character. If they did not say, leave both out. Never set a target for them.
- Write to them as "you". Never assume pronouns. Do not use em dashes.

Reply with JSON only: {"goals": [{"title": "...", "description": "...", "reasoning": "...", "quote": "...", "why": "...", "whyQuote": "...", "doneLooksLike": "...", "doneQuote": "..."}]}`;

export type StatedGoalsModel = (system: string, user: string) => Promise<{ data: { goals?: unknown }; usage: ClaudeUsage }>;

export interface StatedGoalsResult {
  goals: StatedGoal[];
  /** Goals the model returned but whose quote is not in the answers. */
  dropped: number;
  /** A "why" or "done looks like" the model returned whose quote is not in the answers: left off, the goal kept. */
  detailsDropped: number;
  usage: ClaudeUsage;
  model: string;
}

export async function extractStatedGoals(
  answersText: string,
  model: StatedGoalsModel = (system, user) =>
    claudeJsonCompletion<{ goals?: unknown }>(system, user, { model: config.anthropic.questionsModel, maxTokens: 3000 }),
): Promise<StatedGoalsResult> {
  const text = answersText.trim();
  const empty = { goals: [], dropped: 0, detailsDropped: 0, usage: { inputTokens: 0, outputTokens: 0 }, model: config.anthropic.questionsModel };
  if (!text) return empty;

  const { data, usage } = await model(STATED_GOALS_SYSTEM, `ONBOARDING ANSWERS\n${text}`);
  const raw = Array.isArray(data.goals) ? data.goals : [];

  const goals: StatedGoal[] = [];
  let dropped = 0;
  let detailsDropped = 0;
  /** A detail is kept only with its own verified quote: "when the person said so" is checked, not trusted. */
  const detail = (value: unknown, quote: unknown): { text: string; quote: string } | null => {
    const said = clean(value).slice(0, MAX_DETAIL_CHARS);
    const words = clean(quote);
    if (!said) return null;
    if (!words || !verifyExcerpt(words, text).ok) {
      detailsDropped += 1;
      return null;
    }
    return { text: said, quote: words };
  };
  for (const g of raw) {
    const goal = (g ?? {}) as Partial<StatedGoal>;
    const title = clean(goal.title);
    const quote = clean(goal.quote);
    if (!title || !verifyExcerpt(quote, text).ok) {
      dropped += 1;
      continue;
    }
    const why = detail(goal.why, goal.whyQuote);
    const done = detail(goal.doneLooksLike, goal.doneQuote);
    goals.push({
      title, description: clean(goal.description), reasoning: clean(goal.reasoning), quote,
      ...(why ? { why: why.text, whyQuote: why.quote } : {}),
      ...(done ? { doneLooksLike: done.text, doneQuote: done.quote } : {}),
    });
    if (goals.length === MAX_STATED_GOALS) break;
  }
  return { goals, dropped, detailsDropped, usage, model: config.anthropic.questionsModel };
}

/** Product rule: no em dashes in anything the person reads. */
function clean(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s*—\s*/g, ', ').trim() : '';
}
