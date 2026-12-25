/**
 * Reads the invented people in tests/fixtures/story and writes each one's weekly call.
 *   npx tsx scripts/story/run.ts [--out <folder>] [--person eli]
 * Uses the local Claude command line. Touches no database and no real person's data.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../src/config';
import { readPerson, type PersonReading } from '../../src/story/read-person';
import { callText, writeCall } from '../../src/story/write-call';
import type { Person } from '../../src/story/evidence';
import { cliModel, spent } from './cli-model';

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);

export function loadPerson(name: string): Person {
  const f = JSON.parse(readFileSync(join(process.env.STORY_PEOPLE ?? 'tests/fixtures/story', `${name}.json`), 'utf8'));
  return { asOf: f.as_of, name: f.name, wantsToBeSpokenTo: f.wants_to_be_spoken_to, evidence: f.evidence, guesses: f.guesses, calls: f.calls };
}

async function one(name: string) {
  const started = Date.now();
  const p = loadPerson(name);
  // --readings <folder> reuses saved readings, so a change to the writing is tested on the same material.
  const saved = arg('--readings') && join(arg('--readings')!, `${name}.reading.json`);
  const reading: PersonReading = saved && existsSync(saved) ? JSON.parse(readFileSync(saved, 'utf8')) : await readPerson(p, { reader: cliModel(config.anthropic.storyModel), skeptic: cliModel(config.anthropic.storyCheckModel) });
  const call = await writeCall(reading, { asOf: p.asOf, name: p.name, writer: cliModel(config.anthropic.storyModel), checker: cliModel(config.anthropic.storyCheckModel) });
  const report = [
    `===== ${name} · ${call ? `"${call.title}", ${call.words} words` : 'no call (too little to go on)'} · ${Math.round((Date.now() - started) / 1000)}s =====`,
    call ? callText(call) : '',
    `\n--- tone: ${reading.tone}`,
    ...reading.readings.map((r) => `--- ${r.kind}: ${r.claim} [${r.supports.map((s) => s.id).join(' ')}]`),
    `--- guess: ${reading.guess?.question ?? 'none'} [${reading.guess?.supports.map((s) => s.id).join(' ') ?? ''}]`,
    ...reading.dropped.map((d) => `--- dropped (${d.why}): ${d.what}`),
    ...(call?.cut ?? []).map((c) => `--- cut (${c.why}): ${c.text}`),
  ].join('\n');
  return { name, report, reading, script: call ? callText(call) : '' };
}

async function main() {
  const people = arg('--person') ? [arg('--person')!] : ['eli', 'maya', 'ruth', 'dev', 'eli-week2', 'thin'];
  const done = await Promise.all(people.map(one));
  const out = arg('--out');
  if (out) { mkdirSync(out, { recursive: true }); for (const d of done) { writeFileSync(join(out, `${d.name}.txt`), d.report); writeFileSync(join(out, `${d.name}.script.txt`), d.script); writeFileSync(join(out, `${d.name}.reading.json`), JSON.stringify(d.reading, null, 1)); } }
  console.log(done.map((d) => d.report).join('\n\n'));
  console.log(`\nlist cost $${spent.usd.toFixed(3)} over ${spent.calls} calls`);
}
if (process.argv[1]?.endsWith('run.ts')) void main();
