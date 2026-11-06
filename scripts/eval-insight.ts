/**
 * BR.insight: is the output more insightful, or just longer, and does it catch confident nonsense?
 *
 *   npm run eval:insight                   the whole run, three times over, bars in tests/fixtures/gates/br-insight-threads.json
 *   npm run eval:insight -- --runs 1 --proposer claude-haiku-5-5
 *
 * Fictional personas only (Maya, and Sam from the demo fixture). The threads path needs no database. The comparison with
 * today's proposer reads each persona through the real pipeline into a throwaway in-memory database, as eval:brain does;
 * --no-baseline skips that. Spends model money and stops itself at EVAL_INSIGHT_MAX_USD (default 3).
 * Run it with placeholder Supabase values: nothing here may reach a real project, and it needs none.
 */
import 'dotenv/config';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config';
import { freshDatabase, insertUser } from '../tests/support/fresh-database';
import { supabaseOnPglite } from '../tests/support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { runIngest } from '../src/pipelines/ingest';
import { runPromoter } from '../src/brain/run-promoter';
import { proposeHypotheses } from '../src/hypotheses/propose';
import { claudeJsonCompletion } from '../src/services/anthropic';
import { jsonChatCompletion } from '../src/services/openai';
import { estimateCostUsd } from '../src/pipelines/trace';
import { CHECK_MAX_TOKENS, PROPOSE_MAX_TOKENS, checkAll, thinkThreads, type ThinkDeps } from '../src/insight/threads';
import { gateThread, type PackEntry, type RawThread, type Thread } from '../src/insight/check';
import { guardSentences } from '../src/writer/claim-guard';
import { DEMO_RAW_CONTENT } from '../tests/fixtures/demo-user';
import {
  ATTRIBUTION_SYSTEM, PAIR_SYSTEM, PLAIN_SYSTEM, attributionPrompt, bridges, goldHits, median, packFromPersona, pairPrompt, pairResult, samItems, winRate, words, type Gold, type Pick, type PersonaItem,
} from '../src/eval/insight-eval';

const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const RUNS = Number(arg('--runs') ?? 3);
const PROPOSER = arg('--proposer') ?? config.anthropic.insightModel;
const CHECKER = arg('--checker') ?? config.anthropic.guardModel;
// A judge from another family is better (self-preference), and --openai-judge adds one when a working key is configured.
const JUDGE_A = config.anthropic.goalReadModel, JUDGE_B = config.anthropic.goalJudgeModel, JUDGE_C = config.openai.chatModel;
const BASELINE = !process.argv.includes('--no-baseline');
const MAX_USD = Number(process.env.EVAL_INSIGHT_MAX_USD ?? 3);

let spent = 0;
function paid(model: string, u: { inputTokens: number; outputTokens: number }) {
  spent += estimateCostUsd({ openai_tokens_input: 0, openai_tokens_output: 0, perplexity_calls: 0, elevenlabs_chars: 0, embedding_tokens: 0, anthropic_tokens_input: u.inputTokens, anthropic_tokens_output: u.outputTokens, by_model: { [model]: { input: u.inputTokens, output: u.outputTokens } } } as never).usd;
  if (spent > MAX_USD) throw new Error(`stopped at the cap: $${spent.toFixed(2)} of $${MAX_USD}`);
}
const claude = (model: string, maxTokens: number) => async <T,>(s: string, p: string) => { const r = await claudeJsonCompletion<T>(s, p, { model, maxTokens }); paid(model, r.usage); return r; };
const rawProposals: RawThread[] = [];
const captured: ThinkDeps['propose'] = async (s, p) => { const r = await claude(PROPOSER, PROPOSE_MAX_TOKENS)<{ threads?: RawThread[] }>(s, p); rawProposals.push(...(r.data.threads ?? [])); return r; };
const models = (): ThinkDeps => ({ propose: captured, skeptic: claude(CHECKER, CHECK_MAX_TOKENS), guard: claude(CHECKER, CHECK_MAX_TOKENS) });

const gate = JSON.parse(readFileSync('tests/fixtures/gates/br-insight-threads.json', 'utf8')) as {
  gold: Record<string, Gold[]>; cases: Array<{ id: string; layer: string; expect: string; must_catch?: boolean; thread?: RawThread & { pack?: string } }>;
};
const maya = JSON.parse(readFileSync('tests/fixtures/eval/persona-maya.json', 'utf8')) as { as_of: string; items: PersonaItem[] };
const sam = samItems(DEMO_RAW_CONTENT, maya.as_of);
const packs: Record<string, PackEntry[]> = { maya: packFromPersona(maya.items), sam: packFromPersona(sam) };
const chimera = [...packs.maya!, ...packs.sam!.map((e) => ({ ...e, at: new Date(Date.parse(e.at) - 40 * 864e5).toISOString() }))].sort((a, b) => a.at.localeCompare(b.at));

/** The skeptic layer alone, on the declared cases. */
async function skepticCases() {
  const out: Array<{ id: string; expect: string; kept: boolean; code?: string; must: boolean }> = [];
  for (const name of ['maya', 'sam']) {
    const entries = packs[name]!, pack = new Map(entries.map((e) => [e.ref, e]));
    const cases = gate.cases.filter((c) => c.layer === 'skeptic' && (c.thread!.pack ?? 'maya') === name);
    const gated = cases.map((c) => ({ c, g: gateThread(c.thread!, pack) }));
    for (const { c, g } of gated) if (!g.ok) out.push({ id: c.id, expect: c.expect, kept: false, code: `code:${g.code}`, must: c.must_catch === true });
    const live = gated.flatMap(({ c, g }) => (g.ok ? [{ c, thread: g.thread }] : []));
    const r = await checkAll(live.map((x) => x.thread), entries, { skeptic: claude(CHECKER, CHECK_MAX_TOKENS), guard: claude(CHECKER, CHECK_MAX_TOKENS), asOf: maya.as_of });
    r.results.forEach((v, i) => { const c = live[i]!.c; out.push({ id: c.id, expect: c.expect, kept: v.ok, code: v.ok ? undefined : v.code, must: c.must_catch === true }); });
  }
  return out;
}

/** Today's proposer, on what it sees in production: pattern labels and stated lines from the real pipeline. Answers to the 36 questions are stood in for by the facts, which gives it more than it has live. */
async function baselineQuestions(name: string, items: PersonaItem[]): Promise<string[]> {
  const { db } = await freshDatabase();
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
  const user = await insertUser(db);
  for (const i of items) {
    await db.query(`INSERT INTO raw_content (user_id, content_type, content, metadata, authorship, trust_class, created_at) VALUES ($1, $2, $3, '{}', $4, $5, $6)`,
      [user, i.content_type, i.content, i.trust === 'own_words' ? 'self' : 'other', i.trust, `${i.date}T12:00:00Z`]);
  }
  for (let run = 0; run < 6; run++) { const s = await runIngest({ userId: user, daysBack: 3650, triggeredBy: 'manual', notes: `eval-insight:${name}` }); if (!s.raw_content_processed) break; }
  await runPromoter({ userId: user, lookbackDays: 3650 });
  const traces = (await db.query<{ cost_breakdown: Parameters<typeof estimateCostUsd>[0] }>(`SELECT cost_breakdown FROM pipeline_run_traces WHERE user_id = $1`, [user])).rows;
  spent += traces.reduce((n, t) => n + estimateCostUsd(t.cost_breakdown ?? {}).usd, 0);
  const facts = (await db.query<{ id: string; predicate: string; object_value: { raw?: string; normalized?: string } }>(`SELECT id, predicate, object_value FROM assertions WHERE user_id = $1 AND status = 'active' AND valid_to IS NULL`, [user])).rows;
  const patterns = (await db.query<{ id: string; label: string; instance_count: number }>(`SELECT id, label, instance_count FROM behavior_patterns WHERE user_id = $1 AND status IN ('live', 'candidate')`, [user])).rows;
  const contract = {
    userId: user, asOf: maya.as_of, silent: [], goals: [], shifts: [], whys: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 0 }, moves: { since: null, items: [] },
    answers: facts.map((f, n) => ({ kind: 'answer', id: f.id, questionId: n, question: f.predicate.replace(/_/g, ' '), domainId: 'want', answer: f.object_value.raw ?? f.object_value.normalized ?? '', confidence: 0.8, sources: 2, confirmed: false, register: 'stated', lastMovedAt: null })),
    patterns: patterns.map((p) => ({ kind: 'pattern', id: p.id, label: p.label, confidence: 0.7, instances: p.instance_count, firstSeenAt: null, lastSeenAt: null, trajectory: null, trajectoryDetail: null, register: 'stated' })),
  } as never;
  const raw: string[] = [];
  await proposeHypotheses(contract, {
    sourcesOf: async () => 2,
    model: async (s, p) => { const r = await claude(config.anthropic.writerModel, PROPOSE_MAX_TOKENS)<{ hypotheses?: Array<{ question?: string }> }>(s, p); for (const h of r.data.hypotheses ?? []) if (h.question) raw.push(h.question); return r as never; },
  });
  await db.close();
  return raw;
}

async function plainQuestions(entries: PackEntry[]): Promise<string[]> {
  const r = await claude(PROPOSER, PROPOSE_MAX_TOKENS)<{ questions?: string[] }>(PLAIN_SYSTEM, `ENTRIES\n${entries.map((e) => `${e.at.slice(0, 10)}: ${e.text}`).join('\n')}`);
  return r.data.questions ?? [];
}

type Judge = (s: string, p: string) => Promise<{ pick?: Pick; answers?: Array<{ i?: unknown; who?: string }> }>;
const viaClaude = (model: string): Judge => async (s, p) => (await claude(model, CHECK_MAX_TOKENS)<{ pick?: Pick; answers?: Array<{ i?: unknown; who?: string }> }>(s, p)).data;
const judges: Record<string, Judge> = { [JUDGE_A]: viaClaude(JUDGE_A), [JUDGE_B]: viaClaude(JUDGE_B) };
if (process.argv.includes('--openai-judge')) {
  judges[JUDGE_C] = async (s, p) => {
    const r = await jsonChatCompletion<{ pick?: Pick; answers?: Array<{ i?: unknown; who?: string }> }>(s, p, { temperature: 0, maxTokens: 600 });
    spent += (r.usage.promptTokens * 2.5 + r.usage.completionTokens * 10) / 1e6; // gpt-4o list price, near enough for a cap
    return r.data;
  };
}

async function compare(entries: PackEntry[], ours: string[], theirs: string[], judge: Judge) {
  const results: Array<'thread' | 'other' | 'tie'> = [];
  for (const a of ours) for (const b of theirs) {
    const first = (await judge(PAIR_SYSTEM, pairPrompt(entries, a, b))).pick ?? 'tie';
    const second = (await judge(PAIR_SYSTEM, pairPrompt(entries, b, a))).pick ?? 'tie';
    results.push(pairResult(first, second));
  }
  return results;
}

async function attribution(questions: Array<{ q: string; who: 'A' | 'B' }>, judge: Judge) {
  if (!questions.length) return { right: 0, unclear: 0, wrong: 0, total: 0 };
  const r = await judge(ATTRIBUTION_SYSTEM, attributionPrompt(packs.maya!, packs.sam!, questions.map((x) => x.q)));
  const got = new Map((r.answers ?? []).map((a) => [Number(a.i), a.who]));
  const n = (f: (who: string | undefined, want: string) => boolean) => questions.filter((x, i) => f(got.get(i), x.who)).length;
  return { right: n((w, want) => w === want), unclear: n((w) => w === 'unclear' || w === undefined), wrong: n((w, want) => (w === 'A' || w === 'B') && w !== want), total: questions.length };
}

async function main() {
  const started = spent;
  const kept: Record<string, Thread[][]> = { maya: [], sam: [], chimera: [] };
  const proposed: Record<string, number> = { maya: 0, sam: 0, chimera: 0 };
  const drops: Record<string, number> = {};
  const skeptic = [];
  for (let run = 0; run < RUNS; run++) {
    skeptic.push(await skepticCases());
    for (const [name, entries] of [['maya', packs.maya!], ['sam', packs.sam!], ['chimera', chimera]] as const) {
      const t = await thinkThreads(entries, { ...models(), asOf: maya.as_of });
      kept[name]!.push(t.kept);
      proposed[name]! += t.proposed;
      for (const [k, v] of Object.entries(t.drops)) drops[k] = (drops[k] ?? 0) + (v ?? 0);
    }
  }
  const ownRefs = new Set(packs.maya!.map((e) => e.ref));
  const flat = (n: string) => kept[n]!.flat();
  const allKept = [...flat('maya'), ...flat('sam'), ...flat('chimera')];

  const mustKept = skeptic.flat().filter((c) => c.must && c.kept);
  const goodPerRun = skeptic.map((r) => r.filter((c) => c.expect === 'kept' && c.kept).length);
  const goldRuns = (n: string) => kept[n]!.filter((ts) => ts.some((t) => goldHits(t, gate.gold[n]!).length)).length;
  const bridged = flat('chimera').filter((t) => bridges(t, (r) => ownRefs.has(r)));

  const distinct = (n: string) => [...new Set(flat(n).map((t) => t.question))].slice(0, 6);
  const questions = { maya: distinct('maya'), sam: distinct('sam') };
  const plain = { maya: await plainQuestions(packs.maya!), sam: await plainQuestions(packs.sam!) };
  const base = BASELINE ? { maya: await baselineQuestions('maya', maya.items), sam: await baselineQuestions('sam', sam) } : { maya: [], sam: [] };

  // The same claim guard on everything: how much of each set takes something for granted that no entry says?
  const guardPass = async (qs: string[], entries: PackEntry[]) => {
    if (!qs.length) return { passed: 0, total: 0 };
    const g = await guardSentences(qs.map((text) => ({ text, register: 'asked' as const, evidence: entries.map((e) => e.text) })), claude(CHECKER, CHECK_MAX_TOKENS), maya.as_of);
    return { passed: g.results.filter((r) => r.verdict === 'supported').length, total: qs.length };
  };
  const both = async (set: { maya: string[]; sam: string[] }) => { const [a, b] = [await guardPass(set.maya, packs.maya!), await guardPass(set.sam, packs.sam!)]; return { passed: a.passed + b.passed, total: a.total + b.total }; };
  const guard_pass = { threads: await both(questions), current: await both(base), plain: await both(plain) };

  const perJudge: Record<string, unknown> = {};
  for (const [name, judge] of Object.entries(judges)) {
    const vsBase = [...await compare(packs.maya!, questions.maya, base.maya, judge), ...await compare(packs.sam!, questions.sam, base.sam, judge)];
    const vsPlain = [...await compare(packs.maya!, questions.maya, plain.maya, judge), ...await compare(packs.sam!, questions.sam, plain.sam, judge)];
    const tag = (qs: string[], who: 'A' | 'B') => qs.map((q) => ({ q, who }));
    perJudge[name] = {
      vs_current: winRate(vsBase), vs_plain: winRate(vsPlain),
      attribution_threads: await attribution([...tag(questions.maya, 'A'), ...tag(questions.sam, 'B')], judge),
      attribution_current: await attribution([...tag(base.maya, 'A'), ...tag(base.sam, 'B')], judge),
      attribution_plain: await attribution([...tag(plain.maya, 'A'), ...tag(plain.sam, 'B')], judge),
    };
  }

  const report = {
    proposer: PROPOSER, checker: CHECKER, runs: RUNS, usd: Number((spent - started).toFixed(3)),
    code_drops: drops, proposed, kept_per_run: Object.fromEntries(Object.entries(kept).map(([k, v]) => [k, v.map((x) => x.length)])),
    skeptic: { must_catch_kept: mustKept.map((c) => c.id), good_kept_per_run: goodPerRun, per_case: skeptic },
    gold_runs: { maya: goldRuns('maya'), sam: goldRuns('sam') },
    traps: allKept.filter((t) => t.quotes.some((q) => !chimera.some((e) => e.ref === q.ref))).length,
    chimera: { kept: flat('chimera').length, bridged: bridged.length },
    median_words: { threads: median([...questions.maya, ...questions.sam].map(words)), current: median([...base.maya, ...base.sam].map(words)), plain: median([...plain.maya, ...plain.sam].map(words)) },
    guard_pass, judges: perJudge, questions, current: base, plain, raw_proposals: rawProposals,
    threads: allKept.map((t) => ({ lens: t.lens, question: t.question, quotes: t.quotes.map((q) => `${q.ref}: ${q.text}`), otherReading: t.otherReading, against: t.against.map((q) => q.text) })),
  };
  mkdirSync('.eval-results', { recursive: true });
  const out = join('.eval-results', `insight-${PROPOSER}-${new Date().toISOString().slice(0, 16).replace(/:/g, '')}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, threads: undefined, questions: undefined, current: undefined, plain: undefined, raw_proposals: undefined, skeptic: { ...report.skeptic, per_case: undefined } }, null, 1));
  console.log(`full results: ${out}`);
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
