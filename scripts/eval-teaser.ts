/**
 * The notification teaser against real models (change 52): the real writer and the real claim
 * guard on the 25 invented weeks of tests/fixtures/gates/n-teaser.json. Reads and writes no
 * database: the weeks are invented, so there is no person to charge. The run has its own hard
 * cap instead (EVAL_TEASER_CAP_USD, default $0.50) and stops before the call that could pass it.
 *
 *   npm run eval:teaser            all weeks
 *   npm run eval:teaser -- 5       the first five
 *
 * Prints, per week, what would be sent (the weeks are invented, so the words may be shown), and
 * at the end: kept and plain counts, first-try refusals by reason, calls and dollars.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config';
import { claudeJsonCompletion } from '../src/services/anthropic';
import { writeTeaser, teaserCostUsd, teaserIssue, tidy, type TeaserModel } from '../src/notifications/teaser';

interface Week { id: string; kind: 'episode' | 'brief'; minutes?: number; script: string; expect: string }
const gate = JSON.parse(readFileSync(join(__dirname, '..', 'tests', 'fixtures', 'gates', 'n-teaser.json'), 'utf8')) as { cases: Week[] };
const limit = Number(process.argv[2]) || Infinity;
const weeks = gate.cases.filter((c) => c.expect === 'teaser').slice(0, limit);
const CAP = Number(process.env.EVAL_TEASER_CAP_USD) || 0.5;
/** The most one teaser can cost (the bar's worst case). */
const WORST = 0.02;
const anon = (reason: string) => reason.replace(/"[^"]*"/g, '"…"');

async function main(): Promise<void> {
  let spent = 0;
  const rows: Array<{ id: string; source: string; writerCalls: number; guardCalls: number; usd: number; title: string; body: string; reason: string | null; tries: unknown[] }> = [];
  const firstTry: Record<string, number> = {};
  for (const w of weeks) {
    if (spent + WORST > CAP) {
      console.log(`stopped at the cap: $${spent.toFixed(4)} of $${CAP}`);
      break;
    }
    const tries: Array<{ title: string; body: string; issue: string | null }> = [];
    const model: TeaserModel = async (system, prompt) => {
      const out = await claudeJsonCompletion<{ title?: unknown; body?: unknown }>(system, prompt, { model: config.anthropic.teaserModel, maxTokens: 600 });
      const t = { title: tidy(out.data?.title), body: tidy(out.data?.body) };
      tries.push({ ...t, issue: teaserIssue(t, w.script) });
      return out;
    };
    const r = await writeTeaser({ kind: w.kind, script: w.script, minutes: w.minutes, asOf: '2026-11-14' }, { model });
    const usd = teaserCostUsd(r);
    spent += usd;
    const codeIssue = tries[0]?.issue ?? null;
    const first = codeIssue ?? (r.attempts > 1 || (r.source === 'plain' && r.guardCalls > 0) ? 'guard: the script does not say it' : null);
    if (first) firstTry[anon(first)] = (firstTry[anon(first)] ?? 0) + 1;
    rows.push({ id: w.id, source: r.source, writerCalls: r.attempts, guardCalls: r.guardCalls, usd, title: r.title, body: r.body, reason: r.reason, tries });
    console.log(`${w.id}  ${r.source}  writer=${r.attempts} guard=${r.guardCalls}  $${usd.toFixed(5)}\n    ${r.title}\n    ${r.body}${r.reason ? `\n    (${r.reason})` : ''}`);
  }
  const kept = rows.filter((r) => r.source === 'model').length;
  const firstGo = rows.filter((r) => r.source === 'model' && r.writerCalls === 1).length;
  console.log(`\nweeks ${rows.length}  kept ${kept} (${((kept / Math.max(1, rows.length)) * 100).toFixed(0)}%)  on the first try ${firstGo}  plain ${rows.length - kept}`);
  console.log(`first-try refusals: ${JSON.stringify(firstTry)}`);
  console.log(`calls: writer ${rows.reduce((n, r) => n + r.writerCalls, 0)}, guard ${rows.reduce((n, r) => n + r.guardCalls, 0)}  cost $${spent.toFixed(4)}  (${config.anthropic.teaserModel} + ${config.anthropic.guardModel})`);
  if (process.env.EVAL_TEASER_OUT) {
    writeFileSync(process.env.EVAL_TEASER_OUT, JSON.stringify({ at: new Date().toISOString(), models: [config.anthropic.teaserModel, config.anthropic.guardModel], spent, rows }, null, 1));
  }
}

main().catch((err) => {
  // The name only: an error message from the client can echo the request.
  console.error(err instanceof Error ? err.name : 'failed');
  process.exit(1);
});
