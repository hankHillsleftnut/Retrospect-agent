/**
 * Checks each line of the call against the items it rests on.
 *
 * The weekly episode's guard treats every line as a report, so it cuts "I think you build when
 * someone needs you" for not being written down anywhere. Here a thought is allowed to be a thought:
 * what it takes for granted must be true, and the leap itself must be marked as Retro's own.
 */
import type { ClaudeUsage } from '../services/anthropic';
import type { StoryModel } from './read-person';

export interface ToCheck { stance: 'fact' | 'think' | 'ask' | 'suggest' | 'craft'; text: string; evidence: string[] }

export const CHECK_SYSTEM = `You check lines from a personal phone call against evidence about the person. "You" in a line is that person; the evidence may call them by name, "I" or "they". Each line has a stance:
- fact: every checkable claim about the person must be stated in the evidence or plainly follow from it. Names, counts, days, order of events and quotes must match exactly. Something on their calendar was planned: fail a line that says it happened, or counts how often, unless other evidence shows it.
- think: the speaker's own reading, marked as such. Do NOT fail it because the reading is unproven. Fail it only if (a) a concrete event, count, date or quote inside it is wrong or missing from the evidence, or (b) it states what the person feels or intends as settled, with no "I think", "maybe" or similar in the line.
  Also fail it if (c) it says "every", "each time", "only", "always" or "never" about them and the evidence doesn't show every case.
- ask: fail it only if it takes a concrete event for granted that the evidence doesn't show. What it wonders about need not be proven.
- suggest: fail it only if it takes for granted something about the person that the evidence contradicts or doesn't show.
- craft: fail it if it slips in any claim about the person.
When ALREADY REFUSED is given, fail any line that brings one of those ideas back, in any wording.
Ordinary figurative language is fine. Their name, today's date and simple date arithmetic are fine.
Reply with JSON only: {"lines":[{"i":<number>,"ok":true|false,"why":"<the exact claim that is wrong, or empty>"}]}`;

export function checkPrompt(lines: ToCheck[], asOf: string, refused: string[] = [], name?: string | null): string {
  // Evidence is shared by many lines, so it is listed once and pointed at.
  const all = [...new Set(lines.flatMap((l) => l.evidence))];
  const at = new Map(all.map((e, i) => [e, i + 1]));
  return `TODAY: ${asOf}${name ? `\nTHE PERSON: ${name}` : ''}\n\nEVIDENCE\n${all.map((e, i) => `(${i + 1}) ${e}`).join('\n') || '(none)'}${refused.length ? `\n\nALREADY REFUSED\n${refused.map((r) => `- ${r}`).join('\n')}` : ''}\n\nLINES\n${lines.map((l, i) => `${i}. [${l.stance}] ${l.text} (rests on: ${l.evidence.map((e) => at.get(e)).join(', ') || 'nothing'})`).join('\n')}`;
}

/** One reason per line, or null when it may be said. A line the model did not judge does not pass. */
export async function checkLines(lines: ToCheck[], model: StoryModel, asOf: string, refused: string[] = [], name?: string | null): Promise<{ problems: Array<string | null>; usage: ClaudeUsage }> {
  if (!lines.length) return { problems: [], usage: { inputTokens: 0, outputTokens: 0 } };
  const { data, usage } = await model(CHECK_SYSTEM, checkPrompt(lines, asOf, refused, name));
  const verdicts = new Map((Array.isArray(data?.lines) ? data.lines : []).map((v: any) => [Number(v?.i), v]));
  return {
    problems: lines.map((_, i) => {
      const v = verdicts.get(i) as { ok?: unknown; why?: unknown } | undefined;
      if (!v) return 'not checked';
      return v.ok === true ? null : `not supported: ${typeof v.why === 'string' ? v.why : ''}`;
    }),
    usage,
  };
}
