/**
 * Compares two folders of calls, person by person, without telling the judge which is newer.
 *   npx tsx scripts/story/judge.ts <before folder> <after folder>
 * Each pair is judged twice with the order swapped, so a taste for "the first one" cancels out.
 * Scores show direction only: a model that likes a call is not a person who felt seen.
 */
import { config } from '../../src/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cliModel, spent } from './cli-model';
import { loadPerson } from './run';
import { evidenceLine, numbered } from '../../src/story/evidence';

/** The questions every pass is judged on. */
export const ASKS = {
  founded: 'every claim about them is in the evidence, and counts and dates are right',
  insight: 'it tells them something true they had not said themselves; it does not hand facts back',
  personal: 'nobody else could be sent this call',
  seen: 'they would feel understood, not analysed, flattered or told off',
  tone: 'it sounds the way this person asked or tends to be spoken to',
  story: 'one thread runs through it, each part grows from the last, and it is paced for the ear',
  clear: 'easy to follow on one listen; not crammed with details',
  useful: 'the step, the choice and the reading pick are specific, realistic and lead from the insight',
} as const;

const SYSTEM = `You judge two versions of a weekly phone call written for one invented person. You see the evidence it was written from. Be hard to please: most calls deserve 5 or 6 out of 10, and 9 is rare.
Score each version from 1 to 10 on each of these:
${Object.entries(ASKS).map(([k, v]) => `- ${k}: ${v}`).join('\n')}
Also quote any line that states something the evidence does not support, and name the single worst fault in each version.
Reply with JSON only: {"A":{"scores":{${Object.keys(ASKS).map((k) => `"${k}":<n>`).join(',')}},"unsupported":["<line>"],"worst":"<one sentence>"},"B":{same shape},"better":"A"|"B"|"same","why":"<one sentence>"}`;

const [before, after] = process.argv.slice(2) as [string, string];
const model = cliModel(process.env.STORY_JUDGE_MODEL ?? config.anthropic.writerModel);
const read = (d: string, who: string) => { const f = join(d, `${who}.script.txt`); return existsSync(f) ? readFileSync(f, 'utf8') : ''; };

async function pair(who: string, swap: boolean) {
  const [a, b] = swap ? [after, before] : [before, after];
  const p = loadPerson(who);
  const { data } = await model(SYSTEM, `TODAY: ${p.asOf}. THEIR NAME: ${p.name}. An entry's date is when it was written, which may be after the event.\nEVIDENCE\n${numbered(p).map(evidenceLine).join('\n')}\n${p.wantsToBeSpokenTo ? `HOW THEY ASKED TO BE SPOKEN TO: ${p.wantsToBeSpokenTo}\n` : ''}\nVERSION A\n${read(a, who) || '(no call)'}\n\nVERSION B\n${read(b, who) || '(no call)'}`);
  return { who, before: swap ? data.B : data.A, after: swap ? data.A : data.B, winner: data.better === 'same' ? 'same' : (data.better === 'B') !== swap ? 'after' : 'before', why: data.why };
}

async function main() {
  const people = ['eli', 'maya', 'ruth', 'dev', 'eli-week2'].filter((w) => read(before, w) || read(after, w));
  const rows = await Promise.all(people.flatMap((w) => [pair(w, false), pair(w, true)]));
  const mean = (side: 'before' | 'after', k: string, who?: string) => { const r = rows.filter((x) => !who || x.who === who); return r.reduce((s, x) => s + Number(x[side].scores[k] ?? 0), 0) / r.length; };
  const out = [
    `          ${Object.keys(ASKS).map((k) => k.padEnd(9)).join('')}`,
    ...(['before', 'after'] as const).map((s) => `${s.padEnd(10)}${Object.keys(ASKS).map((k) => mean(s, k).toFixed(1).padEnd(9)).join('')}`),
    `wins: after ${rows.filter((r) => r.winner === 'after').length}, before ${rows.filter((r) => r.winner === 'before').length}, same ${rows.filter((r) => r.winner === 'same').length}`,
    ...rows.map((r) => `- ${r.who} (${r.winner}): ${r.why}\n    worst now: ${r.after.worst}${r.after.unsupported?.length ? `\n    unsupported now: ${r.after.unsupported.join(' | ')}` : ''}`),
  ].join('\n');
  writeFileSync(join(after, 'judged.txt'), out);
  console.log(out, `\nlist cost $${spent.usd.toFixed(3)}`);
}
if (process.argv[1]?.endsWith('judge.ts')) void main();
