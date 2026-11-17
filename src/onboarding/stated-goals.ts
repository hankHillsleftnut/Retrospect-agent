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
 * "what done looks like", only when the person said so. What is kept for each
 * is the person's OWN WORDS, as found in their answers, never the model's
 * sentence about them (review of PR #176, M3): the model only points at where
 * they said it. No words found, nothing kept. The shape stays backward-compatible: title, description,
 * reasoning and quote are unchanged and always present; the new keys are
 * optional and simply absent otherwise.
 */

import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { verifyExcerpt } from '../brain/verify-span';
import { config } from '../config';

/** Up to 8 since Q6 (F390, 16 Nov 2026); it was 5. Fewer is still fine. */
export const MAX_STATED_GOALS = 8;
/** `why` and `doneLooksLike` are a short passage of the person's words; anything longer is cut here (still their words, word for word). */
export const MAX_DETAIL_CHARS = 300;

export interface StatedGoal {
  title: string;
  description: string;
  /** One sentence on why it matters, or ''. Always a string: the backend and the app read it as one. */
  reasoning: string;
  /** Their exact words the goal rests on, verified present in the answers. */
  quote: string;
  /**
   * Why they want it: the person's own words, copied from their answers (M3). Present ONLY when the model
   * pointed at words (`whyQuote`) that were found in the answers; otherwise the key is absent (Q6). Never
   * the model's sentence. `whyQuote` is the same words, kept so the shape does not change.
   */
  why?: string;
  whyQuote?: string;
  /**
   * What "done" looks like for them (a date, a number, a concrete outcome): the person's own words, copied
   * from their answers (M3). Present ONLY when `doneQuote` was found there; otherwise absent (Q6).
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
- why: ONLY if they said why they want this: one sentence saying it. With it, whyQuote: the exact words where they said why, copied character for character. If they did not say why, leave both out. Never guess a reason. Only the whyQuote is kept, so without their exact words there is no why.
- doneLooksLike: ONLY if they said what reaching it looks like (a date, a number, a concrete outcome): one sentence saying it. With it, doneQuote: the exact words where they said so, copied character for character. If they did not say, leave both out. Never set a target for them. Only the doneQuote is kept.
- Write to them as "you". Never assume pronouns. Do not use em dashes.

Reply with JSON only: {"goals": [{"title": "...", "description": "...", "reasoning": "...", "quote": "...", "why": "...", "whyQuote": "...", "doneLooksLike": "...", "doneQuote": "..."}]}`;

export type StatedGoalsModel = (system: string, user: string) => Promise<{ data: { goals?: unknown }; usage: ClaudeUsage }>;

export interface StatedGoalsResult {
  goals: StatedGoal[];
  /** Goals the model returned but whose quote is not in the answers. */
  dropped: number;
  /** A "why" or "done looks like" the model returned with no quote, or a quote that is not in the answers: left off, the goal kept. */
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
  /**
   * A detail is the person's own words or nothing (M3). The model's sentence (`value`) only says a detail
   * exists; what is kept is the quote, as it stands in the answers (matchedText, not the model's copy of it).
   * A sentence with no quote, or a quote that is not in the answers, is dropped and counted.
   */
  const detail = (value: unknown, quote: unknown): string | null => {
    const words = clean(quote);
    if (!words && !clean(value)) return null;
    const found = words ? verifyExcerpt(words, text) : null;
    if (!found?.ok) {
      detailsDropped += 1;
      return null;
    }
    return found.matchedText.trim().slice(0, MAX_DETAIL_CHARS).trim();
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
      ...(why ? { why, whyQuote: why } : {}),
      ...(done ? { doneLooksLike: done, doneQuote: done } : {}),
    });
    if (goals.length === MAX_STATED_GOALS) break;
  }
  return { goals, dropped, detailsDropped, usage, model: config.anthropic.questionsModel };
}

/** Product rule: no em dashes in anything the person reads. */
function clean(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s*—\s*/g, ', ').trim() : '';
}
