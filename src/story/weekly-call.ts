/** Evidence in, a finished call out, in the shape the weekly episode already uses. Null means: run today's episode instead. */
import { config } from '../config';
import { claudeJsonCompletion, JsonReplyError, type ClaudeUsage } from '../services/anthropic';
import { gatherPerson, stillThere } from './gather';
import { readPerson, type PersonReading, type StoryModel } from './read-person';
import { BEATS, writeCall, type WeeklyCall } from './write-call';
import type { WrittenEpisode } from '../writer/write-episode';

export interface StoryWeek { reading: PersonReading; call: WeeklyCall; episode: WrittenEpisode }
export interface StoryModels { reader?: StoryModel; skeptic?: StoryModel; writer?: StoryModel; checker?: StoryModel }
export interface StoryOptions { now: Date; tone?: string | null; models?: StoryModels; /** Told about every model call as it happens, so a story that fails halfway is still paid for on paper. */ spent?: (u: ClaudeUsage, model: string) => void }

/** One call may take this long, and no new one starts after the deadline: today's episode still has to fit in the run. */
const CALL_MS = 180_000, DEADLINE_MS = 10 * 60_000;

export function asEpisode(call: WeeklyCall): WrittenEpisode {
  const beats = BEATS.filter((b) => call.lines.some((l) => l.beat === b));
  return {
    title: call.title,
    sections: beats.map((b) => ({ id: `story:${b}`, register: b === 'guess' ? 'asked' as const : 'stated' as const, kept: call.lines.filter((l) => l.beat === b).map((l) => l.text), cut: [] })),
    stats: { sentences: call.lines.length + call.cut.length, kept: call.lines.length, cut: call.cut.length, sectionsWithEvidence: beats.filter((b) => call.lines.some((l) => l.beat === b && l.supports.length)).length, sections: beats.length, words: call.words },
    // Already counted, call by call, through `spent`.
    usage: { writer: { inputTokens: 0, outputTokens: 0 }, guard: { inputTokens: 0, outputTokens: 0 } },
  };
}

/** Every entry the call stands on. */
export function entriesBehind(w: Pick<StoryWeek, 'reading' | 'call'>): string[] {
  const r = w.reading;
  return [...new Set([r.since, r.thread, r.guess, r.goal, r.decision, ...r.readings, ...w.call.lines].flatMap((x) => x?.supports ?? []).concat(r.picks.map((p) => p.item)).map((s) => s.id))];
}

/** What next week needs to know: what this was about, the step as it was spoken, and the entries that must still exist for either to be used. */
export function remember(w: Pick<StoryWeek, 'reading' | 'call'>): { planner: 'story'; about: string; step: string | null; from: string[] } {
  const { thread, readings } = w.reading;
  return {
    planner: 'story', about: thread ? `${thread.wants} / ${thread.does}` : readings[0]?.claim ?? w.call.title,
    step: w.call.lines.filter((l) => l.beat === 'next' && l.stance === 'suggest').map((l) => l.text).join(' ') || null,
    from: entriesBehind(w),
  };
}

/** The guess in the words that were really spoken, or null when it was cut. */
export function askedGuess(w: Pick<StoryWeek, 'reading' | 'call'>): { question: string; supports: NonNullable<PersonReading['guess']>['supports'] } | null {
  const spoken = w.call.lines.filter((l) => l.beat === 'guess' && l.stance === 'ask').map((l) => l.text).join(' ');
  return w.reading.guess && spoken ? { question: spoken, supports: w.reading.guess.supports } : null;
}

/** Pure of the network: one model, counted on success and on an unreadable reply, and refused once time is up. */
export function counted(model: StoryModel, spent: (u: ClaudeUsage) => void, until: number, clock: () => number = Date.now): StoryModel {
  return async (system, prompt) => {
    if (clock() > until) throw new Error('story: out of time');
    try { const res = await model(system, prompt); spent(res.usage); return res; }
    catch (err) { if (err instanceof JsonReplyError) spent(err.usage); throw err; }
  };
}

export async function storyWeek(userId: string, options: StoryOptions): Promise<StoryWeek | null> {
  const until = Date.now() + DEADLINE_MS;
  // Each call is counted under the model that made it: they cost different amounts.
  const model = (given: StoryModel | undefined, name: string, maxTokens: number) => counted(
    given ?? ((s, u) => claudeJsonCompletion(s, u, { model: name, maxTokens, timeoutMs: CALL_MS, maxRetries: 1 })), (u) => options.spent?.(u, name), until);
  const { storyModel, storyCheckModel } = config.anthropic;
  const m = options.models ?? {};
  const person = await gatherPerson(userId, options);
  const reading = await readPerson(person, { reader: model(m.reader, storyModel, 16000), skeptic: model(m.skeptic, storyCheckModel, 12000) });
  const call = await writeCall(reading, { asOf: person.asOf, writer: model(m.writer, storyModel, 16000), checker: model(m.checker, storyCheckModel, 12000) });
  // Something forgotten while the call was being written must not be spoken.
  if (!call || !(await stillThere(userId, entriesBehind({ reading, call })))) return null;
  return { reading, call, episode: asEpisode(call) };
}
