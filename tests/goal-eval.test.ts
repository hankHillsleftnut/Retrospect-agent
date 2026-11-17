import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { freshDatabase, insertUser } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { buildSheetRows, renderSheet, countRatings } from '../src/eval/goal-eval';
import { parseArgs, assertAllowed, runAccount, outputPath } from '../scripts/goal-eval';

const allowed = async () => ({ allowed: true as const, spentUsd: 0, capUsd: 15 });

test('person-level reads: evidence, judge, dropped codes, ratings and partial cap result', async () => {
  const { db } = await freshDatabase();
  try {
    const accounts = [await insertUser(db), await insertUser(db)];
    const results = [];
    let charges = 0;
    for (const [index, user] of accounts.entries()) {
      await db.query(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'fixture')`, [user]);
      const entity = (await db.query<{ id: string }>(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'self') RETURNING id`, [user])).rows[0]!.id;
      const ids: string[] = [];
      for (let i = 0; i < 6; i++) {
        const f = (await db.query<{ id: string }>(`INSERT INTO assertions (user_id, subject_entity_id, predicate, object_value, confidence, origin_key, assertion_kind) VALUES ($1,$2,'stated_goal',$3,0.8,$4,'observed') RETURNING id`, [user, entity, JSON.stringify({ raw: `I want to walk outdoors ${i}` }), `eval-${i}`])).rows[0]!;
        // Their own entry and the excerpt read from it: only that may be quoted as "You said" (SHA-108).
        const raw = (await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', $2) RETURNING id`, [user, `I want to walk outdoors ${i}`])).rows[0]!;
        const e = (await db.query<{ id: string }>(`INSERT INTO assertion_evidence (user_id, assertion_id, raw_content_id, evidence_role, excerpt) VALUES ($1,$2,$3,'supports',$4) RETURNING id`, [user, f.id, raw.id, `I want to walk outdoors ${i}`])).rows[0]!;
        ids.push(`ex:${e.id}`);
      }
      let checks = 0;
      results.push(await runAccount(user, accounts, {
        db: supabaseOnPglite(db) as never, fake: false,
        checkSpend: async () => index === 1 && ++checks > 2
          ? { allowed: false as const, spentUsd: 15, capUsd: 15, scope: 'person' as const, message: 'cap' } : allowed(),
        model: async () => ({ data: { lines: {
          wants: { text: 'You said "walk outdoors".', cites: [ids[0]!] },
          whereTheyAre: { text: 'DROPPED_SENTINEL', cites: [ids[1]!] },
          shootingToward: { text: 'You said "walk outdoors" again.', cites: [ids[2]!] },
        } }, usage: { inputTokens: 1, outputTokens: 1 } }),
        judge: async (line, evidence) => {
          assert.ok(!line.includes('DROPPED_SENTINEL'));
          assert.equal(evidence.length, 1);
          assert.match(evidence[0]!, /walk outdoors/);
          return { verdict: 'partly', reason: 'Only the quote is supported.', usage: { inputTokens: 2, outputTokens: 1 } };
        },
        recordSpend: async (_u, kind, lines) => { if (kind === 'goal_eval') { charges++; assert.ok(lines.length); } return 0; },
      }));
    }
    assert.equal(results[1]!.stopped, true);
    assert.equal(results[1]!.judged.length, 1);
    const rows = results.flatMap((r) => buildSheetRows(r.reads, r.judged));
    assert.equal(rows.filter((r) => r.kind === 'kept').length, 4);
    assert.equal(charges, 2);
    const sheet = renderSheet(rows);
    assert.equal((sheet.match(/^rating:/gm) ?? []).length, 4);
    assert.equal((sheet.match(/quote:.*walk outdoors/g) ?? []).length, 4);
    assert.match(sheet, /judge: partly/);
    assert.match(sheet, /no_quote/);
    assert.ok(!sheet.includes('DROPPED_SENTINEL'));
    assert.match(sheet, /kept=4 dropped=2 judge_disagreements=3/);
    const counts = countRatings(sheet.replace(/^rating: *$/m, 'rating: good').replace(/^rating: *$/m, 'rating: wrong'));
    assert.equal(counts.wants.good, 1);
    assert.equal(counts.shootingToward.wrong, 1);
    assert.ok(!JSON.stringify(counts).includes('walk outdoors'));
    assert.equal((await db.query(`SELECT * FROM goals`)).rows.length, 0);
  } finally { await db.close(); }
});

test('guard rejects before work, CLI nonzero, output ignored', async () => {
  assert.throws(() => parseArgs(['--user', '00000000-0000-4000-8000-000000000001']));
  assert.throws(() => assertAllowed('unrequested', ['requested']));
  await assert.rejects(runAccount('unrequested', ['requested'], {} as never));
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/goal-eval.ts', '--user', '00000000-0000-4000-8000-000000000001'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.ok(!result.stdout.includes('00000000'));
  const path = outputPath(new Date('2026-11-03T12:00:00Z'));
  assert.equal(path, 'scripts/outputs/goal-eval-2026-11-03.md');
  assert.equal(execFileSync('git', ['check-ignore', path], { encoding: 'utf8' }).trim(), path);
});

test('missing cited evidence fails closed without a judge call', async () => {
  const { db } = await freshDatabase();
  try {
    const user = await insertUser(db);
    const checked = { v: 1, lines: { wants: { text: 'You said "outdoors".', cites: ['fact:00000000-0000-4000-8000-000000000001'], guess: false } }, dropped: {} };
    await db.query(`INSERT INTO goal_reads (user_id, version, run_key, model, read, checked, checked_at) VALUES ($1,1,'eval','fake',$2,$3,now())`, [user, JSON.stringify({ v: 2, lines: {}, guesses: [] }), JSON.stringify(checked)]);
    let calls = 0;
    await assert.rejects(runAccount(user, [user], {
      db: supabaseOnPglite(db) as never, fake: true, checkSpend: allowed,
      judge: async () => { calls++; throw new Error('unexpected'); },
    }), /missing_evidence/);
    assert.equal(calls, 0);
  } finally { await db.close(); }
});

test('ratings parser ignores indented evidence and returns counts for all fields', () => {
  const counts = countRatings('## wants\n    rating: wrong\nrating: good\n## couldAchieve\nrating: ok\n');
  assert.deepEqual(counts, {
    wants: { good: 1, ok: 0, wrong: 0 }, shootingToward: { good: 0, ok: 0, wrong: 0 },
    whereTheyAre: { good: 0, ok: 0, wrong: 0 }, couldAchieve: { good: 0, ok: 1, wrong: 0 },
  });
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/goal-eval.ts', '--ratings', 'tests/goal-eval.test.ts'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    wants: { good: 0, ok: 0, wrong: 0 }, shootingToward: { good: 0, ok: 0, wrong: 0 },
    whereTheyAre: { good: 0, ok: 0, wrong: 0 }, couldAchieve: { good: 0, ok: 0, wrong: 0 },
  });
});
