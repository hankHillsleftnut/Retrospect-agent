/**
 * The weekly call: a reading of the person, told as a short story.
 *
 * Every line says what it is (a fact, a thought, a question, a suggestion or plain craft) and which
 * items it rests on. Facts are checked against those items alone. A thought must sound like one
 * ("I think"). What fails is cut; the writer gets one chance to replace it, and is checked again.
 */
import { config } from '../config';
import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { styleIssue } from '../writer/style';
import { spokenIssue } from '../writer/spoken-check';
import { isClinical } from '../hypotheses/validate';
import { evidenceLine, factLine, type Numbered } from './evidence';
import { refusedBefore, supportsOf } from './gates';
import { checkLines } from './check-lines';
import type { PersonReading, StoryModel } from './read-person';

export const BEATS = ['open', 'attention', 'tension', 'guess', 'next', 'worth_your_time', 'close'] as const;
export type Beat = (typeof BEATS)[number];
export type Stance = 'fact' | 'think' | 'ask' | 'suggest' | 'craft';
export interface Line { beat: Beat; stance: Stance; text: string; supports: Numbered[] }
export interface WeeklyCall {
  title: string;
  lines: Line[];
  cut: Array<{ text: string; why: string }>;
  words: number;
  usage: { writer: ClaudeUsage; checker: ClaudeUsage };
}

export const WRITER_SYSTEM = `You write what Retro says on a short weekly phone call to one person it knows well. It is heard, not read, and it is a story about their week, not a report on it.

ONE THREAD. Before writing, choose the single thing this call is about and leave out everything that doesn't serve it, however good. The listener should be able to say afterwards what it was about in one sentence.

The beats, in order. Skip any beat you have no material for.
- open: if SINCE LAST TIME is given, start there. Otherwise start inside one exact moment from their life that already holds the thread. No greeting, no "this week".
- attention: what has really had their attention, which may not be what they think.
- tension: the two true things that pull against each other. This is the heart of the call. Take your time here, and land it on one plain sentence that puts together two things they have never put together themselves, the one they would repeat to a friend. Give that sentence room: a short one before it, nothing clever after it.
- guess: what might be underneath, as one short question they can wave off in a word.
- next: ONE action, small enough to do in half an hour, with a when, that uses exactly what you just noticed about how they work. Not a list of actions, and nothing they have already done. Mention a choice in front of them only if the same step helps settle it, and never let one small number or event decide something big.
- worth_your_time: at most two sentences. The one saved thing that helps with this thread and why now; then, in a few words, permission to let the rest go. If nothing saved helps with this thread, skip the beat.
- close: one short line. No summary, no pep talk.

How it sounds:
- Second person. Retro is "I". Contractions. Mostly short sentences, with a longer one when the thought needs it. One idea per sentence.
- Follow HOW TO TALK TO THEM closely. It matters more than your own taste.
- The ear holds very little. In the whole call use at most three numbers and three dates, and quote them at most three times. Say the rest as a person would: "most Saturdays", "back in the spring".
- "Every", "each time", "only", "always" and "never" need every single case in the evidence. With two cases, say "twice".
- You don't know what time they are hearing this, so never say "tonight", "this morning" or "earlier today". Name the day the step is for.
- The step deals with the very thing the call opened on. If the call is about a message they haven't sent, the step sends it or lets it go for good.
- The first sentence names its subject. No "it" or "the one" before they know what you mean.
- Facts are there to earn the thought. After two of them, say what you make of it.
- You only see what they wrote down or connected. Never turn a gap into a fact ("you only play a few times a year", "you never asked her"). Say "that I know of", or leave it out.
- Never line up dated facts one after another. Tell the one that shows it best as a small scene, and let one short clause carry the rest.
- Each beat grows out of the one before it: the listener should feel "so" or "but" between them, never "also".
- Say what happened in their life, never that it was logged, tracked or in their data.
- No praise without the thing they did. No comfort that would fit anyone. Never clinical.
- Leave out: "here's the thing", "it's not X, it's Y", "and honestly", rhetorical warm-ups, and any line that announces what comes next.
- 240 to 340 words in total.

Each line is ONE sentence with:
- stance "fact": something in the evidence, exactly as it is there. Cite it. The date on an item is when it was written down, which may be after it happened. Say who, what and how many exactly as the item does.
- stance "think": your reading. It must say so in the sentence ("I think", "my guess is", "I wonder if", "it looks to me like"). Cite what it rests on.
- stance "ask": a question. Cite what it rests on.
- stance "suggest": something they could do or read.
- stance "craft": a connecting line that claims nothing about them.
Return JSON only: {"title":"<2 to 5 plain words>","lines":[{"beat":"<beat>","stance":"<stance>","text":"<one sentence>","because":[<item numbers>]}]}`;

const HEDGE = /\b(i think|i wonder|i'd guess|i suspect|my guess|my read|maybe|might|looks to me|seems to me|i keep thinking|i don't think|part of me)\b/i;
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const cite = (s: Numbered[]) => `[rests on ${s.map((x) => x.n).join(', ')}]`;

export function writerPrompt(r: PersonReading, asOf: string, name?: string | null): string {
  const used = new Map<number, Numbered>();
  const see = (s: Numbered[]) => { s.forEach((x) => used.set(x.n, x)); return cite(s); };
  const parts = [
    `TODAY: ${asOf}`,
    name ? `THEIR NAME: ${name} (use it once at most)` : null,
    `HOW TO TALK TO THEM: ${r.tone}`,
    r.since ? `SINCE LAST TIME (open with this, in one or two plain sentences, no scolding and no gold star)\n${r.since.what} ${see(r.since.supports)}` : null,
    r.openStep ? `LAST CALL'S STEP (nothing shows what became of it)\n${r.openStep}\nThe very first sentence of the call asks how that went, in under twelve words, stance "ask", the way a friend would ("Did you ever ring the dentist?"). Don't guess the answer, don't mention it again, and go straight on to the moment.` : null,
    r.thread ? `THE TENSION\nThey want: ${r.thread.wants}\nThey do: ${r.thread.does} ${see(r.thread.supports)}` : null,
    r.readings.length ? `WHAT IT ADDS UP TO (thoughts, not facts)\n${r.readings.map((x) => `- (${x.kind}) ${x.claim} ${see(x.supports)}`).join('\n')}` : null,
    r.guess ? `THE ONE GUESS TO ASK\n${r.guess.question} ${see(r.guess.supports)}` : null,
    r.goal ? `THE GOAL\n${r.goal.goal}\nWhere they are: ${r.goal.whereTheyAre} ${see(r.goal.supports)}${r.goal.firstStep ? `\nFirst step: ${r.goal.firstStep}` : ''}` : null,
    r.decision ? `A CHOICE IN FRONT OF THEM\n${r.decision.choice}\nWhat should settle it: ${r.decision.whatItTurnsOn} ${see(r.decision.supports)}` : null,
    r.refused.length ? `THEY SAID NO TO THESE (never bring them back, even as a hint)\n${r.refused.map((x) => `- ${x}`).join('\n')}` : null,
    r.picks.length ? `WHAT THEY SAVED\n${r.picks.map((p) => { used.set(p.item.n, p.item); return `- [${p.item.n}] ${p.item.text} ${p.verdict.toUpperCase()}: ${p.why}`; }).join('\n')}` : null,
  ].filter(Boolean);
  const evidence = [...used.values()].sort((a, b) => a.n - b.n).map(evidenceLine).join('\n');
  return `${parts.join('\n\n')}\n\nTHE EVIDENCE BEHIND IT\n${evidence}`;
}

/** The most a listener can hold. The writer is asked for less; this is where it is sent back. */
export const MAX_WORDS = 380, MAX_NUMBERS = 5, MAX_SENTENCE = 45, MAX_GUESS = 28;
/** Past this after the rewrite, the call isn't made: it is too long to hear and is paid for by the character. */
export const TOO_LONG = 460;
const NUMBER = /\b(\d[\d,.:]*|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|twenty|thirty|forty|fifty|half a dozen)\b/gi;

/** What makes the call as a whole too much for one listen. Pure; measured, not judged. */
export function tooMuch(lines: Line[]): string[] {
  const all = lines.map((l) => l.text).join(' '), out: string[] = [];
  const words = all.split(/\s+/).filter(Boolean).length, numbers = (all.match(NUMBER) ?? []).length;
  if (words > MAX_WORDS) out.push(`the call is ${words} words; keep it under 340`);
  if (numbers > MAX_NUMBERS) out.push(`it says ${numbers} numbers and dates in figures or words; keep the three that matter and say the rest loosely`);
  for (const l of lines) if (l.text.split(/\s+/).length > MAX_SENTENCE) out.push(`too long to follow by ear: "${l.text}"`);
  // A long question answers itself by the time it ends.
  for (const l of lines) if (l.beat === 'guess' && l.stance === 'ask' && l.text.split(/\s+/).length > MAX_GUESS) out.push(`the question is too long to answer by ear; ask only its first half: "${l.text}"`);
  return out;
}

/** The reason a line can't be said, found without a model. Null when there is none. */
export function lineProblem(l: Line, refused: string[] = []): string | null {
  if (isClinical(l.text)) return 'clinical';
  if (l.stance !== 'fact' && refusedBefore(l.text, refused)) return 'they already said no to this';
  if (l.stance === 'fact' && !l.supports.length) return 'a fact with nothing behind it';
  if (l.stance === 'think' && !HEDGE.test(l.text)) return 'a thought said as if it were a fact';
  if (l.stance === 'ask' && !l.text.endsWith('?')) return 'meant to be a question';
  return styleIssue(l.text) ?? spokenIssue(l.text);
}

export async function writeCall(r: PersonReading, options: { asOf: string; name?: string | null; writer?: StoryModel; checker?: StoryModel }): Promise<WeeklyCall | null> {
  // Without a tension or a reading there is nothing to tell. The caller falls back to today's episode.
  if (!r.thread && !r.readings.length) return null;
  const writer = options.writer ?? ((s, u) => claudeJsonCompletion(s, u, { model: config.anthropic.storyModel, maxTokens: 16000 }));
  const checker = options.checker ?? ((s, u) => claudeJsonCompletion(s, u, { model: config.anthropic.storyCheckModel, maxTokens: 12000 }));
  const usage = { writer: { inputTokens: 0, outputTokens: 0 }, checker: { inputTokens: 0, outputTokens: 0 } };
  const add = (k: 'writer' | 'checker', u: ClaudeUsage) => { usage[k].inputTokens += u.inputTokens; usage[k].outputTokens += u.outputTokens; };
  const cut: WeeklyCall['cut'] = [];
  // With no approved guess, a question about them would be one nobody checked and nobody would remember.
  const problem = (l: Line) => (l.beat === 'guess' && !r.guess ? 'no guess was approved' : lineProblem(l, r.refused));

  const parse = (raw: any): Line[] => (Array.isArray(raw?.lines) ? raw.lines : [])
    .map((l: any): Line => ({ beat: l?.beat, stance: l?.stance, text: text(l?.text), supports: supportsOf(l?.because, r.items) }))
    .filter((l: Line) => l.text && (BEATS as readonly string[]).includes(l.beat) && ['fact', 'think', 'ask', 'suggest', 'craft'].includes(l.stance));

  // A thought may lean on readings that already passed their own gates.
  const checked = [
    ...(r.since ? [r.since.what] : []), ...(r.openStep ? [`Last week's call left them with this step: ${r.openStep}`] : []),
    ...r.readings.map((x) => x.claim), ...(r.thread ? [r.thread.wants, r.thread.does] : []),
    ...(r.goal ? [r.goal.whereTheyAre, r.goal.firstStep].filter(Boolean) : []), ...(r.decision ? [r.decision.choice, r.decision.whatItTurnsOn] : []),
    ...r.picks.map((p) => `${p.item.text} ${p.why}`),
  ].map((c) => `Already checked: ${c}`);
  /** The reason each line fails, or null. */
  const check = async (lines: Line[]): Promise<Array<string | null>> => {
    const res = await checkLines(lines.map((l) => ({ stance: l.stance, text: l.text, evidence: [...l.supports.map(factLine), ...(l.stance === 'fact' || l.stance === 'craft' ? [] : checked)] })), checker, options.asOf, r.refused, options.name);
    add('checker', res.usage);
    return lines.map((l, i) => problem(l) ?? res.problems[i] ?? null);
  };

  const prompt = writerPrompt(r, options.asOf, options.name);
  const first = await writer(WRITER_SYSTEM, prompt);
  add('writer', first.usage);
  let title = first.data?.title, lines = parse(first.data);
  let problems = await check(lines);
  let much = tooMuch(lines);
  // Two rewrites with the reasons, so a cut never leaves a hole in the story. The second is only for lines that still can't be said.
  for (let round = 0; round < 2 && (problems.some(Boolean) || (round === 0 && much.length)); round++) {
    const again = await writer(WRITER_SYSTEM, `${prompt}\n\nYOUR DRAFT\n${JSON.stringify({ title, lines: lines.map((l) => ({ beat: l.beat, stance: l.stance, text: l.text, because: l.supports.map((s) => s.n) })) })}\n\nTHESE LINES CAN'T BE SAID\n${lines.flatMap((l, i) => (problems[i] ? [`- "${l.text}" (${problems[i]})`] : [])).join('\n') || '- (none)'}${much.length ? `\n\nTOO MUCH FOR ONE LISTEN\n${much.map((m) => `- ${m}`).join('\n')}` : ''}\n\nReturn the whole call again. If a line is true but cited the wrong items, keep it and cite the item that shows it. Fix or drop the others so it still flows, and leave the good lines alone. The call still needs its one step.`);
    add('writer', again.usage);
    lines.forEach((l, i) => { if (problems[i]) cut.push({ text: l.text, why: problems[i]! }); });
    lines = parse(again.data);
    title = again.data?.title;
    problems = await check(lines);
    much = tooMuch(lines);
  }
  const passed = lines.filter((l, i) => { if (problems[i]) cut.push({ text: l.text, why: problems[i]! }); return !problems[i]; });
  // Remarks about a step make no sense once the step itself is gone, and the close usually is one.
  const kept = passed.some((l) => l.beat === 'next' && l.stance === 'suggest') ? passed : passed.filter((l) => l.beat !== 'next' && l.beat !== 'close');
  if (!kept.some((l) => l.beat === 'tension' || l.beat === 'attention')) return null;
  kept.sort((a, b) => BEATS.indexOf(a.beat) - BEATS.indexOf(b.beat));
  const words = callText({ lines: kept }).split(/\s+/).filter(Boolean).length;
  if (words > TOO_LONG) return null;
  return { title: safeTitle(text(title)), lines: kept, cut, words, usage };
}

/** The title is seen on a lock screen, so it is short, never clinical, and plain when in doubt. */
export const safeTitle = (t: string): string => (t && t.length <= 48 && t.split(/\s+/).length <= 7 && !isClinical(t) && !styleIssue(t) ? t : 'Your week');

/** The spoken script, one paragraph per beat. */
export function callText(c: { lines: Line[] }): string {
  const out: string[] = [];
  let beat: Beat | null = null;
  for (const l of c.lines) {
    if (l.beat !== beat) { out.push(l.text); beat = l.beat; } else out[out.length - 1] += ` ${l.text}`;
  }
  return out.join('\n\n');
}
