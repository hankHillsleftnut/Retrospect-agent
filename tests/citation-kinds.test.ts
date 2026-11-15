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
import { readFileSync } from 'node:fs';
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
      assert.ok(returned || exempt, `${name}: DELETE FROM ${d.table} returns its key into v_gone`);
    }
  }
});
