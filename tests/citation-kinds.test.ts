/**
 * Review 4 (H3): a reply may cite only kinds that every check and sweep knows. Three times a new
 * citation kind (turn, fact, saved) slipped past the forget. This fails when:
 *   - the brain can cite a kind that conversation_reply_save (brain 160) has no existence check for;
 *   - conversation_reply_save stops failing closed on unknown kinds;
 *   - forget_entry or delete_integration_connection_data deletes a row without RETURNING its key
 *     into the swept set (a hand list again).
 * The app's thread_reply_finish has the same test against 041 (backend tests/threads-citation-kinds.test.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CITATION_KINDS } from '../src/conversation/reply';

const sql = readFileSync(join(__dirname, '..', 'supabase', 'migrations', '160_forget_stamped_reply.sql'), 'utf8');
const fn = (name: string) => {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  assert.ok(start >= 0, `${name} is declared in 160`);
  return sql.slice(start, sql.indexOf('\n$$;', start));
};
/** Each checkable kind and the table its id must still be in. */
const CHECKED: Record<string, string> = { entry: 'raw_content', item: 'raw_content', raw_content: 'raw_content', fact: 'assertions', answer: 'question_answers', pattern: 'behavior_patterns', saved: 'reference_items' };

test('every kind the brain can cite has an existence check in conversation_reply_save, and anything else is refused', () => {
  const save = fn('conversation_reply_save');
  const allow = save.match(/NOT IN \(([^)]*)\)/);
  assert.ok(allow, 'an allow-list: a kind not on it is refused');
  const allowed = [...allow[1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
  for (const kind of CITATION_KINDS) {
    assert.ok(allowed.includes(kind), `${kind} is on the allow-list`);
    assert.ok(CHECKED[kind], `${kind} has a known table (add it to CHECKED and to the SQL)`);
    const clause = new RegExp(`'${kind}'[^]*?NOT EXISTS \\(SELECT 1 FROM ${CHECKED[kind]}\\b`);
    assert.match(save, clause, `${kind} is checked against ${CHECKED[kind]}`);
  }
  for (const kind of allowed) assert.ok(CHECKED[kind], `allow-listed ${kind} is checked`);
});

test('CITATION_KINDS is the shared contract fixture (and matches the app\'s copy when it is checked out alongside)', () => {
  const mine = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'citation-kinds.json'), 'utf8')) as { kinds: string[] };
  assert.deepEqual([...CITATION_KINDS].sort(), [...mine.kinds].sort(), 'a new citation kind changes tests/fixtures/citation-kinds.json AND the app\'s copy (its backend must map and check it)');
  // The app repo, when it sits next to this one (the pipeline's worktrees, a dev machine). In CI it is absent and skipped.
  const app = [process.env.RETROSPECT_APP_DIR, join(__dirname, '..', '..', 'w-T-threads'), join(__dirname, '..', '..', 'retrospect')]
    .filter((d): d is string => !!d).map((d) => join(d, 'docs', 'team', 'contracts', 'fixtures', '02', 'citation-kinds.json')).find((f) => existsSync(f));
  if (app) assert.deepEqual((JSON.parse(readFileSync(app, 'utf8')) as { kinds: string[] }).kinds.sort(), [...mine.kinds].sort(), `the app's copy (${app}) matches`);
});

test('the forgets sweep by what they deleted: every DELETE returns its key into the swept set', () => {
  for (const name of ['forget_entry', 'delete_integration_connection_data']) {
    const body = fn(name);
    assert.doesNotMatch(body, /v_gone := ARRAY\[p_raw::text\] \|\|/, `${name}: no hand list`);
    const deletes = [...body.matchAll(/DELETE FROM (\w+)/g)].map((m) => ({ table: m[1]!, at: m.index! }));
    for (const d of deletes) {
      const before = body.slice(Math.max(0, d.at - 40), d.at);
      const returned = /d AS \(\s*$/.test(before);
      // Allowed without RETURNING: the sweeps themselves, the entry row last of all (its id is the first key), the connection row (no citable id).
      const exempt = ['conversation_turns', 'journal_messages'].includes(d.table) && /used/.test(body.slice(d.at, d.at + 200))
        || (name === 'forget_entry' && d.table === 'raw_content')
        || (name === 'delete_integration_connection_data' && d.table === 'integration_connections');
      assert.ok(returned || exempt, `${name}: DELETE FROM ${d.table} returns its key`);
      if (exempt) continue;
      // ...and those keys reach the swept set before the next DELETE (review 5 L17): RETURNING alone proves nothing.
      const next = deletes.find((x) => x.at > d.at);
      const between = body.slice(d.at, next ? next.at : body.length);
      assert.match(between, /INTO [^;]*v_ids[^;]*;[^]*?v_gone := v_gone \|\| v_ids;/, `${name}: DELETE FROM ${d.table}'s keys are added to v_gone`);
      assert.ok(between.indexOf('v_gone := v_gone || v_ids;') < (between.search(/WITH d AS \(|, d AS \(/) > 0 ? between.search(/WITH d AS \(|, d AS \(/) : Infinity), `${name}: DELETE FROM ${d.table}'s keys are added before the next statement collects`);
    }
  }
});
