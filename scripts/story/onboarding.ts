/**
 * A whole onboarding conversation with an invented person, who is played by a second model from their own history.
 *   npx tsx scripts/story/onboarding.ts [eli|maya|ruth|dev]
 * Uses the local Claude command line. Touches no database.
 */
import { config } from '../../src/config';
import { nextQuestion, type Turn } from '../../src/story/next-question';
import { evidenceLine, numbered } from '../../src/story/evidence';
import { cliModel, spent } from './cli-model';
import { loadPerson } from './run';

async function main() {
  const person = loadPerson(process.argv[2] ?? 'eli');
  const model = cliModel(config.anthropic.writerModel), life = numbered(person).map(evidenceLine).join('\n');
  const turns: Turn[] = [];
  let connected: string[] = [];
  for (let i = 0; i < 11; i++) {
    const r = await nextQuestion({ userId: 'invented', turnId: `t${i}`, turns, connected }, { gather: async () => person, model, keep: async () => {}, spent: () => {}, maySpend: async () => true });
    console.log(`\nRETRO [${r.stage}, ${r.questionId.split(':')[0]}] ${r.say}${r.basis.length ? `\n   because: ${r.basis.map((b) => `${b.kind} "${b.quote}"`).join('; ')}` : ''}`);
    turns.push({ role: 'retro', text: r.say, questionId: r.questionId });
    if (r.move === 'done') break;
    if (r.move === 'offer_connect') { connected = ['google']; turns.push({ role: 'person', text: 'Sure.', outcome: 'answered' }); console.log('THEM Sure.'); continue; }
    const { data } = await model('You play the person whose life is listed. Answer the question as they would out loud to an app they met five minutes ago: honest, a bit guarded, one to three short sentences, in their own voice. Do not volunteer things unasked. Reply with JSON only: {"text":"<answer>"}', `YOUR LIFE\n${life}\n\nTHE CONVERSATION\n${turns.map((t) => `${t.role === 'retro' ? 'APP' : 'YOU'}: ${t.text}`).join('\n')}`);
    turns.push({ role: 'person', text: String(data?.text ?? ''), outcome: 'answered', via: 'voice' });
    console.log(`THEM ${data?.text}`);
  }
  console.log(`\nlist cost $${spent.usd.toFixed(2)}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
