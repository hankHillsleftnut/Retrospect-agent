/**
 * BR.forget-mark: a forgotten entry is MARKED in the understanding document (migration 159), not rewritten.
 * Real migrations (PGlite) as service_role. Also proves 159 kept 158's step 6d (reads deleted, epoch bumped).
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { forgetEntry, type ForgetDeps } from '../src/forget/entry';
import { FORGOTTEN_REASON, MIN_CLAIM_CHARS, redactForgotten, forgottenOf, forgottenBlock } from '../src/forget/marks';
import { formatUserUnderstanding } from '../src/pipelines/podcast';
import { runCook0, writeNewDocumentVersion } from '../src/agents/cook0-agent';
import { patchDocument, PORTRAIT_SLOTS, emptyBlock } from '../src/brain/portrait';
import { completeDocument } from '../src/brain/complete-document';
import { Trace } from '../src/pipelines/trace';
import type { UserUnderstandingDocument } from '../src/types';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const key = () => Math.random().toString(36).slice(2);
const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('SET ROLE service_role');
  try { return await fn(); } finally { await db.exec('RESET ROLE'); }
}
const logs: string[] = [];
const deps: ForgetDeps = { db: supabase, storage: () => ({ remove: async (p: string[]) => ({ data: p.map((name) => ({ name })), error: null }) }), log: (l) => logs.push(l) };
const forget = (user: string, raw: string) => asServiceRole(() => forgetEntry(user, raw, deps));

const CLAIM_INF = 'a careful planner who maps the week';
const CLAIM_FACT = 'long runs on sunday';
const DOC: UserUnderstandingDocument = {
  identity_core: 'A careful planner who maps the week on sunday. Likes long runs.',
  active_goals: [{ goal_id: null, title: 'Run a marathon', what_its_really_about: 'staying strong' }],
  behavioral_patterns: 'Plans ahead.', emotional_baseline: 'Steady.', live_tensions: ['time vs rest'],
  track_record: 'Consistent.', forward_focus: 'A calm year.', emerging_dimensions: [],
};

async function person(withDoc = true) {
  const user = await insertUser(db);
  const self = await one(`INSERT INTO entities (user_id, entity_type, canonical_name) VALUES ($1, 'identity', 'Self') RETURNING id`, [user]);
  const raw = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'my entry') RETURNING id`, [user]);
  const inf = await one(
    `INSERT INTO identity_inferences (user_id, content, domain, confidence_score, supporting_raw_content_ids) VALUES ($1, $2, 'self_concept', 0.7, $3::uuid[]) RETURNING id`, [user, CLAIM_INF, [raw]]);
  const keep = await one(
    `INSERT INTO identity_inferences (user_id, content, domain, confidence_score, supporting_raw_content_ids) VALUES ($1, 'kept one', 'self_concept', 0.7, '{}') RETURNING id`, [user]);
  await one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: user, subject_entity_id: self, predicate: 'skipped_or_avoided',
    object_value: { raw: CLAIM_FACT }, origin_key: `k-${key()}`, evidence: [{ raw_content_id: raw, excerpt: 'x' }] })]);
  if (withDoc) await db.query(`INSERT INTO user_understanding (user_id, version, document, inference_ids_at_version, generation_notes) VALUES ($1, 1, $2::jsonb, $3::uuid[], 'v1')`, [user, JSON.stringify(DOC), [inf, keep]]);
  return { user, raw, inf, keep };
}
const versions = async (user: string) => (await db.query<{ version: number; document: Record<string, unknown>; inference_ids_at_version: string[]; generation_notes: string }>(
  `SELECT version, document, inference_ids_at_version, generation_notes FROM user_understanding WHERE user_id = $1 ORDER BY version`, [user])).rows;

test('(a) a forget writes a new document version carrying the mark; v1 is untouched', async () => {
  const p = await person();
  await forget(p.user, p.raw);
  const [v1, v2, v3] = await versions(p.user);
  assert.equal(v3, undefined);
  assert.deepEqual(v1!.document, DOC);
  const { forgotten, ...rest } = v2!.document as Record<string, unknown> & { forgotten: Array<{ at: string; reason: string; claims: string[] }> };
  assert.deepEqual(rest, DOC);
  assert.equal(forgotten.length, 1);
  assert.equal(forgotten[0]!.reason, 'user_deleted_entry', 'the tombstone carries a reason code (F265), the default for a deleted entry');
  assert.ok(!Number.isNaN(Date.parse(forgotten[0]!.at)));
  assert.deepEqual(forgotten[0]!.claims, [CLAIM_INF, CLAIM_FACT]);
  assert.deepEqual(v2!.inference_ids_at_version, [p.keep]);
  assert.equal(v2!.generation_notes, 'forget: 2 claim(s) marked');
  assert.ok(logs.some((l) => l.includes(`user=${p.user}`) && l.includes('marked=1')));
});

test('(F265) the tombstone carries the reason the caller passes; an unknown reason is refused and nothing changes', async () => {
  const p = await person();
  const r = await asServiceRole(() => forgetEntry(p.user, p.raw, deps, 'user_said_wrong'));
  assert.equal(r.forgotten, true);
  const latest = (await versions(p.user)).at(-1)!.document as { forgotten: Array<{ reason: string; claims: string[] }> };
  assert.equal(latest.forgotten.at(-1)!.reason, 'user_said_wrong');
  assert.ok(!JSON.stringify(latest.forgotten).includes('my entry'), 'no entry text beyond the one-line gist');
  const q = await person();
  await db.exec('SET ROLE service_role');
  try {
    await assert.rejects(db.query(`SELECT forget_entry($1, $2, '{}'::jsonb, '{}'::jsonb, 'because')`, [q.user, q.raw]), /unknown reason/);
  } finally { await db.exec('RESET ROLE'); }
  assert.equal((await db.query(`SELECT 1 FROM raw_content WHERE id = $1`, [q.raw])).rows.length, 1, 'nothing was forgotten');
});

test('(b) no document: nothing written; nothing to mark: no new version', async () => {
  const p = await person(false);
  await forget(p.user, p.raw);
  assert.equal((await versions(p.user)).length, 0);
  const q = await person();
  const bare = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'nothing learned') RETURNING id`, [q.user]);
  logs.length = 0;
  await forget(q.user, bare);
  assert.equal((await versions(q.user)).length, 1);
  assert.ok(logs.some((l) => l.includes(`user=${q.user}`) && l.includes('marked=0')));
});

test('(c) idempotent: forgetting twice writes one new version', async () => {
  const p = await person();
  await forget(p.user, p.raw);
  await forget(p.user, p.raw);
  assert.equal((await versions(p.user)).length, 2);
});

test('(d) all or nothing: a failing insert on user_understanding rolls the whole forget back', async () => {
  const p = await person();
  await db.exec(`CREATE FUNCTION boom_uu() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
                 CREATE TRIGGER boom_uu BEFORE INSERT ON user_understanding FOR EACH ROW EXECUTE FUNCTION boom_uu()`);
  try {
    await assert.rejects(forget(p.user, p.raw));
  } finally {
    await db.exec(`DROP TRIGGER boom_uu ON user_understanding; DROP FUNCTION boom_uu()`);
  }
  assert.equal((await db.query(`SELECT 1 FROM raw_content WHERE id = $1`, [p.raw])).rows.length, 1);
  assert.equal((await db.query(`SELECT 1 FROM identity_inferences WHERE id = $1`, [p.inf])).rows.length, 1);
  assert.equal((await db.query(`SELECT 1 FROM assertions WHERE user_id = $1`, [p.user])).rows.length, 1);
  assert.equal((await versions(p.user)).length, 1);
});

test('(158 kept) after 159 a forget still deletes the person\'s goal reads and bumps the epoch', async () => {
  const p = await person();
  await db.query(`INSERT INTO goal_reads (user_id, version, run_key, model, read) VALUES ($1, 1, 'k', 'm', '{}'::jsonb)`, [p.user]);
  const epoch = async () => Number((await db.query<{ n: string }>(`SELECT COALESCE((SELECT n FROM goal_forget_epoch WHERE user_id = $1), 0) AS n`, [p.user])).rows[0]!.n);
  const before = await epoch();
  await forget(p.user, p.raw);
  assert.equal((await db.query(`SELECT 1 FROM goal_reads WHERE user_id = $1`, [p.user])).rows.length, 0);
  assert.equal(await epoch(), before + 1);
  assert.ok(logs.some((l) => l.includes('reads=1')));
});

const marked = (claims: string[]): UserUnderstandingDocument & { forgotten: unknown[] } =>
  ({ ...DOC, live_tensions: [`worry about ${CLAIM_FACT} again`, 'time vs rest'], forgotten: [{ at: '2026-11-03T00:00:00.000Z', reason: FORGOTTEN_REASON, claims }] });

test('(e) redactForgotten is pure and drops only what rests on a claim of 12+ characters', () => {
  assert.equal(MIN_CLAIM_CHARS, 12);
  const doc = { ...marked([CLAIM_INF, CLAIM_FACT]), active_goals: [...DOC.active_goals, { goal_id: null, title: 'a careful planner who maps the week', what_its_really_about: '' }] };
  const { doc: out, removed } = redactForgotten(doc);
  assert.equal(out.identity_core, 'Likes long runs.');
  assert.deepEqual(out.live_tensions, ['time vs rest']);
  assert.deepEqual(out.active_goals.map((g) => g.title), ['Run a marathon']);
  assert.equal(removed, 3);
  assert.ok(!('forgotten' in out));
  const twelve = 'long runs on'; // 12 chars: matches
  const eleven = 'long runs o'; // 11 chars: never matches
  assert.equal(twelve.length, 12);
  assert.equal(eleven.length, 11);
  assert.equal(redactForgotten(marked([eleven])).doc.identity_core, DOC.identity_core);
  assert.equal(redactForgotten(marked([eleven])).removed, 0);
  assert.equal(redactForgotten({ ...DOC, identity_core: 'Likes long runs on hills. Calm.', forgotten: [{ at: '', reason: FORGOTTEN_REASON, claims: [twelve] }] }).doc.identity_core, 'Calm.');
  // a kept sentence keeps its own newlines
  const layout = redactForgotten({ ...DOC, behavioral_patterns: 'one\nlong runs on sunday\nthree', forgotten: [{ at: '', reason: FORGOTTEN_REASON, claims: [CLAIM_FACT] }] });
  assert.equal(layout.doc.behavioral_patterns, 'one\nthree');
  const plain = redactForgotten(DOC);
  assert.deepEqual(plain.doc, DOC);
  assert.equal(plain.removed, 0);
});

test('(f) the podcast writer\'s understanding block holds neither claim (formatUserUnderstanding on the marked document)', () => {
  const text = formatUserUnderstanding(marked([CLAIM_INF, CLAIM_FACT]) as UserUnderstandingDocument).toLowerCase();
  assert.ok(!text.includes(CLAIM_INF) && !text.includes(CLAIM_FACT));
  assert.ok(text.includes('likes long runs'));
});

test('(g) Cook 0 sees the redacted document and the deleted block, and the mark survives its rewrite', async () => {
  const user = await insertUser(db);
  const doc = marked([CLAIM_INF, CLAIM_FACT]);
  let prompt = '';
  const result = await runCook0(
    { userId: user, currentDocument: doc, newInferenceIds: [] },
    (async (_sys: string, msg: string) => { prompt = msg; return { data: { document: { ...DOC, identity_core: 'rewritten' }, generation_notes: 'n' }, usage: { inputTokens: 1, outputTokens: 1 } }; }) as never,
  );
  assert.ok(prompt.includes('# DELETED BY THE PERSON'));
  assert.ok(prompt.includes(`- ${CLAIM_INF}`) && prompt.includes(`- ${CLAIM_FACT}`) && prompt.includes(FORGOTTEN_REASON));
  const prior = prompt.split('# DELETED BY THE PERSON')[0]!;
  assert.ok(!prior.toLowerCase().includes('maps the week on sunday'));
  assert.deepEqual(result.document.forgotten, doc.forgotten);
});

test('(h) the portrait patch and completeDocument keep `forgotten`', () => {
  const doc = marked([CLAIM_INF]);
  const blocks = Object.fromEntries(PORTRAIT_SLOTS.map((slot) => [slot, emptyBlock(slot)]));
  const portrait = { blocks: { ...blocks, live_tensions: { ...emptyBlock('live_tensions'), populated: true, lines: ['x'] } }, builtAt: '', emptySlots: [] } as never;
  assert.deepEqual(patchDocument(doc as never, portrait).forgotten, doc.forgotten);
  assert.deepEqual(completeDocument(doc)!.forgotten, doc.forgotten);
});

test('(i) a forget that lands while Cook 0 runs is not lost: the write unions the latest marks and redacts the prose', async () => {
  const p = await person();
  const stale = (await versions(p.user))[0]!.document as unknown as UserUnderstandingDocument;
  const result = await runCook0(
    { userId: p.user, currentDocument: stale, newInferenceIds: [] },
    (async () => {
      await forget(p.user, p.raw); // commits v2 with the mark while the model "thinks"
      return { data: { document: DOC, generation_notes: 'n' }, usage: { inputTokens: 1, outputTokens: 1 } }; // the stale prose, no mark
    }) as never,
  );
  assert.equal(result.document.forgotten, undefined);
  const { version: n, document: written } = await writeNewDocumentVersion({ userId: p.user, document: result.document, generationNotes: 'n', inferenceIdsAtVersion: [], sourceIngestionRunId: null });
  assert.equal(n, 3);
  // what a trace is given: the stored document, with the forgotten sentence gone and no stale copy
  assert.equal(written.identity_core, 'Likes long runs.');
  const { forgotten: _marks, ...prose } = written as UserUnderstandingDocument & { forgotten?: unknown };
  assert.ok(!JSON.stringify(prose).toLowerCase().includes('maps the week'));
  // the trace, as the Cook 0 route and after-reading write it: read back from the stored row, not from the return value
  const trace = await Trace.start({ userId: p.user, kind: 'cookA' });
  trace.setUserUnderstanding(written, n);
  await trace.complete();
  const stored = (await db.query<{ user_understanding_document: Record<string, unknown>; user_understanding_version: number }>(
    `SELECT user_understanding_document, user_understanding_version FROM pipeline_run_traces WHERE id = $1`, [trace.id])).rows[0]!;
  assert.equal(stored.user_understanding_version, 3);
  assert.equal(stored.user_understanding_document.identity_core, 'Likes long runs.');
  assert.ok(!('forgotten' in stored.user_understanding_document), 'the stored trace keeps no forgotten marks');
  assert.ok(!JSON.stringify(stored.user_understanding_document).toLowerCase().includes('maps the week'));
  assert.ok(!JSON.stringify(stored.user_understanding_document).toLowerCase().includes(CLAIM_FACT));
  const latest = (await versions(p.user)).at(-1)!.document as unknown as UserUnderstandingDocument;
  assert.deepEqual(forgottenOf(latest).flatMap((m) => m.claims), [CLAIM_INF, CLAIM_FACT]);
  assert.equal(latest.identity_core, 'Likes long runs.');
});

test('(j) claims: goals, raw/normalized/text fallback, de-dup, caps, a second mark appends, other people untouched', async () => {
  const p = await person();
  const other = await person();
  const self = await one(`SELECT id FROM entities WHERE user_id = $1`, [p.user]);
  const origin = () => `k-${key()}`;
  const addFact = (obj: unknown, raw = p.raw) => one(`SELECT write_fact($1::jsonb) AS id`, [JSON.stringify({ user_id: p.user, subject_entity_id: self, predicate: 'skipped_or_avoided', object_value: obj, origin_key: origin(), evidence: [{ raw_content_id: raw, excerpt: 'x' }] })]);
  await addFact({ normalized: 'from normalized' });
  await addFact({ text: 'from text field' });
  await addFact({ raw: CLAIM_FACT }); // a duplicate of the first fact's claim
  await addFact({ raw: `  ${'z'.repeat(250)}  ` });
  await db.exec(`ALTER TABLE goals ADD COLUMN IF NOT EXISTS origin_key TEXT`);
  const goalFact = await addFact({ raw: 'a fact behind a goal' });
  await db.query(`INSERT INTO goals (user_id, title, origin_key) VALUES ($1, 'Learn to sail a boat', $2)`, [p.user, `fact:${goalFact}`]);
  await forget(p.user, p.raw);
  const latest = (await versions(p.user)).at(-1)!.document as unknown as UserUnderstandingDocument;
  const claims = forgottenOf(latest)[0]!.claims;
  assert.ok(claims.includes('Learn to sail a boat'));
  assert.ok(claims.includes('from normalized') && claims.includes('from text field'));
  assert.equal(claims.filter((c) => c === CLAIM_FACT).length, 1);
  assert.ok(claims.every((c) => c === c.trim() && c.length <= 200 && c.length > 0));
  assert.ok(claims.length <= 50);
  assert.ok(claims.some((c) => c === 'z'.repeat(200)));
  assert.equal((await versions(other.user)).length, 1);
  const raw2 = await one(`INSERT INTO raw_content (user_id, content_type, content) VALUES ($1, 'journal_entry', 'second') RETURNING id`, [p.user]);
  await addFact({ raw: 'a second deleted claim' }, raw2);
  await forget(p.user, raw2);
  const after = (await versions(p.user)).at(-1)!.document as unknown as UserUnderstandingDocument;
  assert.equal(forgottenOf(after).length, 2);
  assert.deepEqual(forgottenOf(after)[0], forgottenOf(latest)[0]);
  assert.deepEqual(forgottenOf(after)[1]!.claims, ['a second deleted claim']);
});

test('(k) forgottenBlock lists each claim once and only strings', () => {
  const doc = { forgotten: [{ at: '', reason: FORGOTTEN_REASON, claims: ['alpha claim here', 42, 'alpha claim here'] }, { at: '', reason: FORGOTTEN_REASON, claims: ['alpha claim here', 'beta claim here'] }] };
  const block = forgottenBlock(doc as never);
  assert.equal(block.split('- alpha claim here').length, 2);
  assert.ok(block.includes('- beta claim here') && !block.includes('42'));
});
