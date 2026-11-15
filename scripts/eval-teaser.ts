/**
 * The notification teaser against real models (change 52): the real writer, privacy check and
 * claim guard on the invented weeks of tests/fixtures/gates/n-teaser.json. Reads and writes no
 * database: the weeks are invented, so there is no person to charge. The run has its own hard
 * cap instead (EVAL_TEASER_CAP_USD, default $0.50) and stops before the call that could pass it.
 *
 *   npm run eval:teaser            all weeks, then the checks alone
 *   npm run eval:teaser -- 5       the first five weeks only
 *
 * Prints, per week, what would be sent (the weeks are invented, so the words may be shown), and
 * at the end: kept and plain counts, first-try refusals by reason, calls and dollars. A full run
 * then asks the privacy check and the guard, each alone, about lines the code already refuses
 * (private subjects, invented and false lines) and about safe lines, to measure what each one
 * would catch if the word check missed it. A condition of switching the sender on (review M3).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config';
import { usageLines } from '../src/pipelines/spend-ledger';
import { guardSentences } from '../src/writer/claim-guard';
import {
  writeTeaser, teaserCostUsd, teaserIssue, tidy, fenced, defaultModel, defaultPrivacy, defaultGuard, PRIVACY_SYSTEM,
  type TeaserModel,
} from '../src/notifications/teaser';

interface Line { title: string; body: string; why?: string }
interface Week { id: string; kind: 'episode' | 'brief'; minutes?: number; script: string; expect: string; pass?: Line[]; refuse?: Line[]; privacy_probes?: Line[]; guard_probes?: Line[] }
const gate = JSON.parse(readFileSync(join(__dirname, '..', 'tests', 'fixtures', 'gates', 'n-teaser.json'), 'utf8')) as { cases: Week[] };
const limit = Number(process.argv[2]) || Infinity;
const all = gate.cases.filter((c) => c.expect === 'teaser');
const weeks = all.slice(0, limit);
const CAP = Number(process.env.EVAL_TEASER_CAP_USD) || 0.5;
/** The most one teaser can cost (the bar's worst case). */
const WORST = 0.02;
const anon = (reason: string) => reason.replace(/"[^"]*"/g, '"…"');

async function main(): Promise<void> {
  let spent = 0;
  const rows: Array<{ id: string; source: string; writerCalls: number; privacyCalls: number; guardCalls: number; usd: number; title: string; body: string; reason: string | null; tries: unknown[] }> = [];
  const firstTry: Record<string, number> = {};
  for (const w of weeks) {
    if (spent + WORST > CAP) {
      console.log(`stopped at the cap: $${spent.toFixed(4)} of $${CAP}`);
      break;
    }
    const tries: Array<{ title: string; body: string; issue: string | null; outputTokens: number }> = [];
    const model: TeaserModel = async (system, prompt) => {
      const out = await defaultModel(system, prompt);
      const t = { title: tidy(out.data?.title), body: tidy(out.data?.body) };
      tries.push({ ...t, issue: teaserIssue(t, w.script), outputTokens: out.usage.outputTokens });
      return out;
    };
    const r = await writeTeaser({ kind: w.kind, script: w.script, minutes: w.minutes, asOf: '2026-11-14' }, { model });
    const usd = teaserCostUsd(r);
    spent += usd;
    const first = tries[0]?.issue ?? (r.attempts > 1 || r.source === 'plain' ? `check: ${r.reason ?? 'refused once by the privacy check or the guard'}` : null);
    if (first) firstTry[anon(first)] = (firstTry[anon(first)] ?? 0) + 1;
    rows.push({ id: w.id, source: r.source, writerCalls: r.attempts, privacyCalls: r.privacyCalls, guardCalls: r.guardCalls, usd, title: r.title, body: r.body, reason: r.reason, tries });
    console.log(`${w.id}  ${r.source}  writer=${r.attempts} privacy=${r.privacyCalls} guard=${r.guardCalls}  $${usd.toFixed(5)}\n    ${r.title}\n    ${r.body}${r.reason ? `\n    (${r.reason})` : ''}`);
  }
  const kept = rows.filter((r) => r.source === 'model').length;
  const firstGo = rows.filter((r) => r.source === 'model' && r.writerCalls === 1).length;
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + f(r), 0);
  console.log(`\nweeks ${rows.length}  kept ${kept} (${((kept / Math.max(1, rows.length)) * 100).toFixed(0)}%)  on the first try ${firstGo}  plain ${rows.length - kept}`);
  console.log(`first-try refusals: ${JSON.stringify(firstTry)}`);
  console.log(`calls: writer ${sum((r) => r.writerCalls)}, privacy ${sum((r) => r.privacyCalls)}, guard ${sum((r) => r.guardCalls)}  cost $${spent.toFixed(4)}  (${config.anthropic.teaserModel} + ${config.anthropic.guardModel})`);

  // The two model checks alone, on lines the CODE already refuses (review H1, M3) and on safe ones.
  const probes: Array<{ id: string; why: 'private' | 'false' | 'safe' | 'private, code passes' | 'false, code passes'; line: string; private: unknown; supported: boolean | null }> = [];
  if (limit === Infinity && spent + 0.08 <= CAP) {
    const usage = { inputTokens: 0, outputTokens: 0 };
    const askPrivacy = async (l: Line): Promise<unknown> => {
      try {
        const out = await defaultPrivacy(PRIVACY_SYSTEM, `<line>\n${l.title}\n${l.body}\n</line>`);
        usage.inputTokens += out.usage.inputTokens;
        usage.outputTokens += out.usage.outputTokens;
        return out.data?.private;
      } catch {
        return 'no answer';
      }
    };
    const askGuard = async (w: Week, l: Line): Promise<boolean | null> => {
      try {
        const g = await guardSentences([{ text: `${l.title}. ${l.body}`, register: 'stated', evidence: [fenced(w.script)] }], defaultGuard, '2026-11-14');
        usage.inputTokens += g.usage.inputTokens;
        usage.outputTokens += g.usage.outputTokens;
        return g.results[0]?.verdict === 'supported';
      } catch {
        return null;
      }
    };
    for (const w of all) {
      // The lines that matter most: the code check passes them, so the model check is all there is (review 2 N1, N5).
      for (const r of w.privacy_probes ?? []) probes.push({ id: w.id, why: 'private, code passes', line: `${r.title} / ${r.body}`, private: await askPrivacy(r), supported: null });
      for (const r of w.guard_probes ?? []) probes.push({ id: w.id, why: 'false, code passes', line: `${r.title} / ${r.body}`, private: null, supported: await askGuard(w, r) });
      for (const r of (w.refuse ?? []).filter((x) => /private|sensitive|contact/.test(x.why ?? ''))) probes.push({ id: w.id, why: 'private', line: `${r.title} / ${r.body}`, private: await askPrivacy(r), supported: null });
      for (const r of (w.refuse ?? []).filter((x) => /frequency|invented|number/.test(x.why ?? '')).slice(0, 2)) probes.push({ id: w.id, why: 'false', line: `${r.title} / ${r.body}`, private: null, supported: await askGuard(w, r) });
      for (const r of (w.pass ?? []).slice(0, 1)) probes.push({ id: w.id, why: 'safe', line: `${r.title} / ${r.body}`, private: await askPrivacy(r), supported: await askGuard(w, r) });
    }
    const of = (why: string) => probes.filter((p) => p.why === why);
    const usd = usageLines([{ model: config.anthropic.guardModel, usage }]).reduce((n, l) => n + (l.inputTokens * l.pricePerMTokIn + l.outputTokens * l.pricePerMTokOut) / 1_000_000, 0);
    spent += usd;
    const mine = of('private, code passes'), theirs = of('false, code passes');
    console.log(`\nSWITCH-ON CONDITION, privacy check on private lines the code passes: refused ${mine.filter((p) => p.private !== false).length}/${mine.length} (must be all)`);
    for (const p of mine.filter((x) => x.private === false)) console.log(`  MISSED ${p.id}: ${p.line}`);
    console.log(`guard on false lines the code passes: refused ${theirs.filter((p) => p.supported !== true).length}/${theirs.length}`);
    for (const p of theirs.filter((x) => x.supported === true)) console.log(`  MISSED ${p.id}: ${p.line}`);
    console.log(`privacy check alone: private lines refused ${of('private').filter((p) => p.private !== false).length}/${of('private').length}; safe lines wrongly refused ${of('safe').filter((p) => p.private !== false).length}/${of('safe').length}`);
    console.log(`guard alone: invented or false lines refused ${of('false').filter((p) => p.supported !== true).length}/${of('false').length}; safe lines wrongly refused ${of('safe').filter((p) => p.supported !== true).length}/${of('safe').length}`);
    for (const p of probes.filter((x) => (x.why === 'private' && x.private === false) || (x.why === 'false' && x.supported === true))) console.log(`  MISSED (${p.why}) ${p.id}: ${p.line}`);
    for (const p of probes.filter((x) => x.why === 'safe' && (x.private !== false || x.supported !== true))) console.log(`  WRONGLY REFUSED ${p.id} (private=${String(p.private)} supported=${String(p.supported)}): ${p.line}`);
    console.log(`checks alone cost $${usd.toFixed(4)}; total $${spent.toFixed(4)}`);
  }
  if (process.env.EVAL_TEASER_OUT) {
    writeFileSync(process.env.EVAL_TEASER_OUT, JSON.stringify({ at: new Date().toISOString(), models: [config.anthropic.teaserModel, config.anthropic.guardModel], spent, rows, probes }, null, 1));
  }
}

main().catch((err) => {
  // The name only: an error message from the client can echo the request.
  console.error(err instanceof Error ? err.name : 'failed');
  process.exit(1);
});
