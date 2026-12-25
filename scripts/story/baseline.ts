/** What today's weekly episode says about the same invented people. The plan inputs are built by hand from the fixture. */
import { planEpisode } from '../../src/planner/plan';
import { writeEpisode, scriptText } from '../../src/writer/write-episode';
import { config } from '../../src/config';
import type { UnderstandingContract } from '../../src/understanding/read';
import { cliModel, spent } from './cli-model';

const pattern = (id: string, label: string, instances: number, trajectory: any = null) => ({ kind: 'pattern' as const, id, label, confidence: 0.75, instances, firstSeenAt: null, lastSeenAt: null, trajectory, trajectoryDetail: null, register: 'stated' as const });
const goal = (goalId: string, title: string, statedAt: string, hoursThisWeek: number, hoursUsualWeek: number, events: number, contentItems: number) => ({ goalId, title, said: { statedAt, lastMentionedAt: null }, did: { hoursThisWeek, hoursUsualWeek, events, contentItems, patterns: [] }, evidence: [] });
const group = (label: string, n: number) => ({ label, itemIds: Array.from({ length: n }, (_, i) => `${label}${i}`), titles: [], goalIds: [] });
const contract = (asOf: string, patterns: any[]): UnderstandingContract => ({ userId: 'fictional', asOf, answers: [], silent: [], patterns, whys: [], goals: [], shifts: [], time: { categories: [], otherShare: 0, weeksOfBaseline: 4 }, moves: { since: null, items: [] } });

const PEOPLE = {
  maya: { tone: null, c: contract('2026-10-19', [pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b91', 'goes to a woodworking class on Saturdays', 5, 'strengthening'), pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b92', 'says yes to extra work she did not want', 2), pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b93', 'skips the Saturday run after a late Friday', 3, 'weakening')]), svd: [goal('b81d0c55-19aa-4f0e-8d13-0c9e2f7a6141', 'Go part-time to make furniture', '2026-10-06', 2, 2, 5, 4)], content: [group('woodworking', 3)] },
  eli: { tone: "Straight. Don't hype me. If I'm doing the thing where I research instead of doing, just say it. But say it like a friend would.", c: contract('2026-12-06', [pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b91', 'goes to the kitchen shift on Saturdays', 31), pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b92', 'calls his dad on Sundays', 33), pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b93', 'skips the Saturday build block', 7), pattern('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b94', 'asks if he is behind late at night', 6)]), svd: [goal('b81d0c55-19aa-4f0e-8d13-0c9e2f7a6141', 'Start Kitchen Table for real', '2026-01-01', 0, 1, 4, 3), goal('b81d0c55-19aa-4f0e-8d13-0c9e2f7a6142', 'Run a half', '2026-01-01', 0, 2, 2, 0)], content: [] },
};

async function main() {
  await Promise.all(Object.entries(PEOPLE).map(async ([who, p]) => {
    const plan = planEpisode(p.c, { saidVsDid: p.svd as any, content: p.content as any });
    let raw: unknown = null;
    const write = cliModel(config.anthropic.writerModel);
    const ep = await writeEpisode(plan, { asOf: p.c.asOf, listener: { tone: p.tone }, writer: async (s, u) => { const r = await write(s, u); raw = r.data; return r; }, guard: cliModel(config.anthropic.guardModel) });
    console.log(`\n===== ${who} · today's episode =====\n${ep.title}\n\n${scriptText(ep)}\n\n(kept ${ep.stats.kept} of ${ep.stats.sentences} sentences, ${ep.stats.words} words)`);
    if (!ep.stats.sentences) console.log(`${who}: the writer returned nothing usable. Raw: ${JSON.stringify(raw).slice(0, 600)}`);
  }));
  console.log(`\nlist cost $${spent.usd.toFixed(3)} over ${spent.calls} calls`);
}
void main();
