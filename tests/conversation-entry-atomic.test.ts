/** Real SQL checks for the linked-entry privacy boundary (app 034/044, brain 160/165). */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';

let db: PGlite;
before(async () => {
  const fresh = await freshDatabase();
  db = fresh.db;
  for (const file of ['160_forget_stamped_reply.sql', '165_conversation_entry_atomic.sql']) {
    assert.deepEqual(fresh.results.find((r) => r.file === file), { file, ok: true });
  }
  // App migration 034 owns this table. Its fields and constraints relevant to these RPCs.
  await db.exec(`CREATE TABLE entry_tombstones (user_id uuid NOT NULL REFERENCES users(id), entry_id uuid NOT NULL, client_entry_id text, deleted_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, entry_id)); CREATE UNIQUE INDEX entry_tombstones_client ON entry_tombstones (user_id, client_entry_id) WHERE client_entry_id IS NOT NULL`);
});
const stamp = '2026-11-15T18:00:00Z';
const clientId = '00000000-0000-4000-8000-000000000901';
async function entry(user: string, legacy = false): Promise<string> {
  const { rows } = await db.query<{ id: string }>(`INSERT INTO raw_content (user_id, content_type, content, metadata) VALUES ($1, 'journal_entry', 'their words', $2::jsonb) RETURNING id`, [user, JSON.stringify(legacy ? {} : { client_entry_id: clientId })]);
  return rows[0]!.id;
}
const begin = (user: string, raw: string) => supabaseOnPglite(db).rpc('conversation_entry_begin', { p_user: user, p_raw: raw, p_text: 'their words', p_created_at: stamp });
const save = (user: string, raw: string, used: unknown[] = []) => supabaseOnPglite(db).rpc('conversation_entry_reply_save', { p_user: user, p_raw: raw, p_text: 'A reply.', p_used: used, p_created_at: stamp });
async function count(user: string): Promise<number> {
  return (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM conversation_turns WHERE user_id = $1', [user])).rows[0]!.n;
}

test('165: both helpers hold the exact app044 entry advisory lock, with or without client metadata', async () => {
  for (const legacy of [false, true]) {
    const user = await insertUser(db);
    const raw = await entry(user, legacy);
    for (const rpc of [begin, save]) {
      await db.exec('BEGIN');
      try {
        await db.exec('SET LOCAL ROLE service_role');
        const result = await rpc(user, raw);
        assert.equal(result.error, null);
        assert.equal(result.data.accepted ?? result.data.saved, true);
        const { rows } = await db.query<{ held: boolean }>(`WITH k AS (SELECT hashtextextended('entry_link:' || $1::uuid::text || ':' || $2::uuid::text, 0) AS n) SELECT EXISTS (SELECT 1 FROM pg_locks, k WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND mode = 'ExclusiveLock' AND classid::bigint = ((k.n >> 32) & 4294967295) AND objid::bigint = (k.n & 4294967295) AND objsubid = 1) AS held`, [user, raw]);
        assert.equal(rows[0]!.held, true, 'the lock must serialize even a legacy NULL client key with app044');
      } finally {
        await db.exec('ROLLBACK');
      }
    }
    assert.equal(await count(user), 0, 'test transactions rolled back');
  }
});

test('165: another user cannot reuse or save a reply to an owned entry', async () => {
  const owner = await insertUser(db);
  const other = await insertUser(db);
  const raw = await entry(owner);
  assert.deepEqual(await begin(other, raw), { data: { accepted: false }, error: null });
  assert.deepEqual(await save(other, raw), { data: { saved: false }, error: null });
  assert.equal(await count(other), 0);
});

test('165: a tombstone found by client id also refuses a surviving raw entry', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  await db.query(`INSERT INTO entry_tombstones (user_id, entry_id, client_entry_id) VALUES ($1, '00000000-0000-4000-8000-000000000999', $2)`, [user, clientId]);
  assert.deepEqual(await begin(user, raw), { data: { accepted: false }, error: null });
  assert.deepEqual(await save(user, raw), { data: { saved: false }, error: null });
  assert.equal(await count(user), 0);
});

test('165: absent app tombstone schema is an explicit failure, never an unguarded write', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  await db.exec('ALTER TABLE entry_tombstones RENAME TO entry_tombstones_unavailable');
  try {
    for (const rpc of [begin, save]) {
      const result = await rpc(user, raw);
      assert.equal(result.error?.code, '55000');
      assert.match(result.error?.message ?? '', /entry_tombstones/);
      assert.equal(result.data, null);
    }
    assert.equal(await count(user), 0);
  } finally {
    await db.exec('ALTER TABLE entry_tombstones_unavailable RENAME TO entry_tombstones');
  }
});

test('165: reply save uses canonical160 citation checks, including real earlier entry ids', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const earlier = await entry(user, true);
  assert.equal((await save(user, raw, [{ kind: 'entry', id: earlier }])).data.saved, true);
  assert.equal((await save(user, raw, [{ kind: 'said_today', id: stamp }])).data.saved, false);
  await db.query('DELETE FROM raw_content WHERE id = $1', [earlier]);
  assert.equal((await save(user, raw, [{ kind: 'entry', id: earlier }])).data.saved, false);
  assert.equal(await count(user), 1);
});

test('165: only service_role can execute the security-definer helpers', async () => {
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    try {
      const result = await begin('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002');
      assert.equal(result.error?.code, '42501');
    } finally {
      await db.exec('RESET ROLE');
    }
  }
  const { rows } = await db.query<{ proname: string; prosecdef: boolean; proconfig: string[] }>(`SELECT proname, prosecdef, proconfig FROM pg_proc WHERE proname IN ('conversation_entry_begin', 'conversation_entry_reply_save') ORDER BY proname`);
  assert.equal(rows.length, 2);
  for (const fn of rows) {
    assert.equal(fn.prosecdef, true);
    assert.ok(fn.proconfig.includes('search_path=public, pg_temp'));
    assert.ok(fn.proconfig.includes('lock_timeout=5s'));
  }
});


test('165: reply save holds the entry lock for directly cited entries too', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const cited = await entry(user, true);
  await db.exec('BEGIN');
  try {
    const result = await save(user, raw, [{ kind: 'entry', id: cited }]);
    assert.equal(result.error, null);
    assert.equal(result.data.saved, true);
    for (const id of [raw, cited]) {
      const { rows } = await db.query<{ held: boolean }>(`WITH k AS (SELECT hashtextextended('entry_link:' || $1::uuid::text || ':' || $2::uuid::text, 0) AS n) SELECT EXISTS (SELECT 1 FROM pg_locks, k WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND classid::bigint = ((k.n >> 32) & 4294967295) AND objid::bigint = (k.n & 4294967295) AND objsubid = 1) AS held`, [user, id]);
      assert.equal(rows[0]!.held, true);
    }
  } finally {
    await db.exec('ROLLBACK');
  }
});


const requestKey = '00000000-0000-4000-8000-000000000991';
const markedBegin = (user: string, raw: string) => supabaseOnPglite(db).rpc('conversation_entry_begin', { p_user: user, p_raw: raw, p_text: 'their words', p_created_at: stamp, p_client_turn_id: requestKey });
const markedSave = (user: string, raw: string, person: string, text = 'A reply.', used: unknown[] = []) => supabaseOnPglite(db).rpc('conversation_entry_reply_save', { p_user: user, p_raw: raw, p_person: person, p_text: text, p_used: used, p_created_at: stamp });
async function marker(person: string) {
  return (await db.query<{ client_turn_id: string | null; reply_state: string | null; reply_turn_id: string | null }>('SELECT client_turn_id, reply_state, reply_turn_id FROM conversation_turns WHERE id = $1', [person])).rows[0];
}

test('165 completion: linked begin marks only supplied request keys, preserving unmarked legacy rows', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const legacy = await begin(user, raw);
  assert.equal(legacy.error, null);
  assert.deepEqual(await marker(legacy.data.id), { client_turn_id: null, reply_state: null, reply_turn_id: null });
  const started = await markedBegin(user, raw);
  assert.equal(started.error, null);
  assert.deepEqual(await marker(started.data.id), { client_turn_id: requestKey, reply_state: 'pending', reply_turn_id: null });
});

test('165 completion: exact person pointer and companion are committed together; removing companion nulls the pointer', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const started = await markedBegin(user, raw);
  assert.equal(started.error, null);
  const result = await markedSave(user, raw, started.data.id);
  assert.equal(result.error, null);
  assert.equal(result.data.saved, true);
  assert.equal((await marker(started.data.id))?.reply_state, 'complete');
  assert.equal((await marker(started.data.id))?.reply_turn_id, result.data.id);
  const companion = (await db.query<{ role: string; text: string; raw_content_id: string }>('SELECT role, text, raw_content_id FROM conversation_turns WHERE id = $1', [result.data.id])).rows[0];
  assert.deepEqual(companion, { role: 'companion', text: 'A reply.', raw_content_id: raw });
  await db.query('DELETE FROM conversation_turns WHERE id = $1', [result.data.id]);
  assert.deepEqual(await marker(started.data.id), { client_turn_id: requestKey, reply_state: 'complete', reply_turn_id: null });
});

test('165 completion: failure updating completion rolls back companion insertion and leaves pending', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const started = await markedBegin(user, raw);
  assert.equal(started.error, null);
  await db.exec(`CREATE FUNCTION fail_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.reply_state = 'complete' THEN RAISE EXCEPTION 'completion unavailable' USING ERRCODE = '40001'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_completion BEFORE UPDATE ON conversation_turns FOR EACH ROW EXECUTE FUNCTION fail_completion()`);
  try {
    const result = await markedSave(user, raw, started.data.id);
    assert.equal(result.error?.code, '40001');
    assert.equal(await count(user), 1, 'only the original person row, no partly committed companion');
    assert.equal((await marker(started.data.id))?.reply_state, 'pending');
    assert.equal((await marker(started.data.id))?.reply_turn_id, null);
  } finally {
    await db.exec('DROP TRIGGER fail_completion ON conversation_turns; DROP FUNCTION fail_completion()');
  }
  const retry = await markedBegin(user, raw);
  assert.equal(retry.error, null);
  assert.notEqual(retry.data.id, started.data.id, 'a separate attempt may use the same request key');
  const saved = await markedSave(user, raw, retry.data.id);
  assert.equal(saved.error, null);
  assert.equal(saved.data.saved, true);
  assert.equal((await marker(started.data.id))?.reply_state, 'pending');
  assert.equal((await marker(retry.data.id))?.reply_state, 'complete');
  assert.equal((await marker(retry.data.id))?.reply_turn_id, saved.data.id);
});

test('165 completion: genuine silence and unsupported/deleted citation silence are explicit completed outcomes', async () => {
  for (const kind of ['empty', 'unsupported', 'deleted', 'tombstone'] as const) {
    const user = await insertUser(db);
    const raw = await entry(user);
    const cited = await entry(user, true);
    const started = await markedBegin(user, raw);
    assert.equal(started.error, null);
    if (kind === 'deleted') await db.query('DELETE FROM raw_content WHERE id = $1', [cited]);
    if (kind === 'tombstone') await db.query('INSERT INTO entry_tombstones (user_id, entry_id) VALUES ($1, $2)', [user, raw]);
    const result = await markedSave(user, raw, started.data.id, kind === 'empty' ? '' : 'A reply.', kind === 'unsupported' ? [{ kind: 'said_today', id: stamp }] : kind === 'deleted' ? [{ kind: 'entry', id: cited }] : []);
    assert.equal(result.error, null);
    assert.equal(result.data.saved, kind === 'empty');
    assert.deepEqual(await marker(started.data.id), { client_turn_id: requestKey, reply_state: 'complete', reply_turn_id: null });
    assert.equal(await count(user), 1, 'silence stores no second copy of the reply');
  }
});

test('165 completion: forget removes the person marker and a late save cannot recreate it', async () => {
  const user = await insertUser(db);
  const raw = await entry(user);
  const started = await markedBegin(user, raw);
  assert.equal(started.error, null);
  const forgotten = await supabaseOnPglite(db).rpc('forget_entry', { p_user: user, p_raw: raw, p_delete: {}, p_weaken: {} });
  assert.equal(forgotten.error, null);
  assert.equal(await marker(started.data.id), undefined);
  const result = await markedSave(user, raw, started.data.id);
  assert.equal(result.error, null);
  assert.equal(result.data.saved, false);
  assert.equal(await count(user), 0);
});
