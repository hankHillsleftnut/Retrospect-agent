/**
 * Change 19: the re-tag, against a database built from the migrations (PGlite, in memory).
 * Protected: the tests pin what it may never do.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freshDatabase, insertUser, type PGlite } from './support/fresh-database';
import { supabaseOnPglite } from './support/supabase-on-pglite';
import { supabase } from '../src/db/supabase';
import { planRetag, retagTrustClasses, summariseRetag, undoRetag, type RetagRow } from '../src/brain/trust-retag';
import { stampTrustClasses } from '../src/brain/trust-stamp';
import { trustOfItems, TRUST_LABEL } from '../src/search/answer';

let db: PGlite;
before(async () => {
  ({ db } = await freshDatabase());
  const fake = supabaseOnPglite(db);
  Object.assign(supabase, { from: fake.from, rpc: fake.rpc });
});

const SECRET = 'zebracorn-private-words';
async function row(userId: string, content_type: string, trust_class: string | null, o: { authorship?: string; metadata?: object; content?: string } = {}) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO raw_content (user_id, content_type, content, metadata, authorship, trust_class) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [userId, content_type, o.content ?? SECRET, JSON.stringify(o.metadata ?? {}), o.authorship ?? 'unknown', trust_class]);
  return rows[0]!.id;
}
const classOf = async (id: string) => (await db.query<{ trust_class: string | null }>(`SELECT trust_class FROM raw_content WHERE id = $1`, [id])).rows[0]!.trust_class;
const snapshot = async (id: string) => (await db.query(`SELECT content, authorship, metadata, content_type, processing_status FROM raw_content WHERE id = $1`, [id])).rows[0];

/** One person's bank as an older rule left it: everything below filed "someone else". */
async function mislabelled(email?: string) {
  const user = await insertUser(db, email);
  return {
    user,
    resume: await row(user, 'google_docs', 'third_party', { metadata: { title: 'Resume' } }),
    note: await row(user, 'note', 'third_party'),
    draft: await row(user, 'gmail', 'third_party', { metadata: { labels: ['DRAFT'], from: 'Asha <asha@example.com>' } }),
    chatUser: await row(user, 'chatgpt', 'third_party', { metadata: { role: 'user' } }),
    chatBot: await row(user, 'chatgpt', 'third_party', { metadata: { role: 'assistant' } }),
    link: await row(user, 'link', 'third_party'),
    fromPriya: await row(user, 'gmail', 'third_party', { authorship: 'other', metadata: { labels: ['INBOX'], from: 'Priya Raman <priya@example.com>' } }),
    othersDoc: await row(user, 'google_docs', 'third_party', { authorship: 'other' }),
    journal: await row(user, 'journal_entry', 'own_words', { authorship: 'self' }),
    unread: await row(user, 'note', null),
  };
}

test('migration 162: the database accepts own_material and still refuses a made-up class', async () => {
  const user = await insertUser(db);
  await row(user, 'google_docs', 'own_material');
  await assert.rejects(row(user, 'google_docs', 'mine'), /check|constraint/i);
  for (const c of ['own_words', 'record', 'third_party', 'automated', 'reference']) await row(user, 'note', c);
});

test('the report writes nothing: every row keeps its class', async () => {
  const b = await mislabelled();
  const r = await retagTrustClasses({ userId: b.user });
  assert.equal(r.applied, false);
  assert.equal(r.written, 0);
  assert.equal(r.scanned, 8, 'only the rows filed third_party are read');
  assert.deepEqual(r.summary, {
    'chatgpt: third_party -> automated': 1, 'chatgpt: third_party -> own_material': 1, 'gmail: third_party -> own_words': 1,
    'google_docs: third_party -> own_material': 1, 'link: third_party -> reference': 1, 'note: third_party -> own_material': 1,
  });
  for (const id of [b.resume, b.note, b.draft, b.chatUser, b.chatBot, b.link, b.fromPriya, b.othersDoc]) assert.equal(await classOf(id), 'third_party');
});

test('apply re-files what is theirs and leaves what is genuinely someone else\'s', async () => {
  const b = await mislabelled();
  const before = await Promise.all([b.resume, b.fromPriya, b.journal].map(snapshot));
  const r = await retagTrustClasses({ userId: b.user, apply: true });
  assert.deepEqual([r.applied, r.written, r.skipped], [true, 6, 0]);
  assert.equal(await classOf(b.resume), 'own_material');
  assert.equal(await classOf(b.note), 'own_material');
  assert.equal(await classOf(b.draft), 'own_words');
  assert.equal(await classOf(b.chatUser), 'own_material');
  assert.equal(await classOf(b.chatBot), 'automated');
  assert.equal(await classOf(b.link), 'reference');
  // Someone else's stays someone else's.
  assert.equal(await classOf(b.fromPriya), 'third_party');
  assert.equal(await classOf(b.othersDoc), 'third_party');
  // Not asked about: untouched.
  assert.equal(await classOf(b.journal), 'own_words');
  assert.equal(await classOf(b.unread), null, 'a row never read is left for ingest');
  // Only the class changed: content, authorship, metadata, type and status are as they were.
  assert.deepEqual(await Promise.all([b.resume, b.fromPriya, b.journal].map(snapshot)), before);
});

test('running it twice changes nothing the second time', async () => {
  const b = await mislabelled();
  await retagTrustClasses({ userId: b.user, apply: true });
  const again = await retagTrustClasses({ userId: b.user, apply: true });
  assert.deepEqual([again.changes.length, again.written], [0, 0]);
});

test('one person named: another person\'s rows are never read or written', async () => {
  const a = await mislabelled(), other = await mislabelled();
  const r = await retagTrustClasses({ userId: a.user, apply: true });
  assert.ok(r.changes.every((c) => c.userId === a.user));
  assert.equal(await classOf(other.resume), 'third_party');
  assert.equal(await classOf(a.resume), 'own_material');
});

test('review R1: the re-tag never makes someone else\'s mail the person\'s words, however the sender is written', async () => {
  const user = await insertUser(db, 'asha@example.com');
  await db.query(`INSERT INTO integration_connections (user_id, provider_id, collection_mode, provider_account_label) VALUES ($1, 'gmail', 'oauth_api', 'asha@example.com')`, [user]);
  const hostile = [
    await row(user, 'gmail', 'third_party', { metadata: { labels: ['INBOX'], from: 'Asha Rao <asha@example.com>' } }),                       // spoofed, in the inbox
    await row(user, 'gmail', 'third_party', { metadata: { from: 'Mallory <asha@example.com> <mallory@evil.example>' } }),                    // address in the display name
    await row(user, 'gmail', 'third_party', { content: 'Email: hi\nFrom: \nTo: Asha Rao <asha@example.com>' }),                            // empty From, To below
    await row(user, 'gmail', 'third_party', { content: 'Email: Re: Thursday\nFrom: Asha Rao <asha@example.com>\nTo: Priya <priya@example.com>' }), // old row, no labels
    await row(user, 'gmail', 'third_party', { metadata: { labels: ['INBOX'], from: 'me' } }),
  ];
  const sent = await row(user, 'gmail', 'third_party', { metadata: { labels: ['SENT'], from: 'Asha Rao <asha@example.com>' } });
  const r = await retagTrustClasses({ userId: user, apply: true, scope: 'all' });
  for (const id of hostile) assert.equal(await classOf(id), 'third_party');
  assert.equal(await classOf(sent), 'own_words', 'only Gmail\'s own label does it');
  assert.equal(r.changes.filter((c) => c.to === 'own_words').length, 1);
});

test('review R2: other people\'s messages are never re-filed as the person\'s', async () => {
  const user = await insertUser(db);
  const ids = [await row(user, 'slack', 'third_party'), await row(user, 'imessage', 'third_party'), await row(user, 'whatsapp', 'third_party', { authorship: 'self' })];
  const r = await retagTrustClasses({ userId: user, apply: true, scope: 'all' });
  assert.equal(r.changes.length, 0);
  for (const id of ids) assert.equal(await classOf(id), 'third_party');
});

test('review R4: the planned list is handed over before any row changes, and undoes a run that failed part-way', async () => {
  const b = await mislabelled();
  const fake = supabaseOnPglite(db);
  const kept: { list: Awaited<ReturnType<typeof retagTrustClasses>>['changes'] | null } = { list: null };
  let classesWhenSaved: Array<string | null> = [];
  let updates = 0;
  // The second write fails, as a dropped connection or a refused class would.
  const failing = { ...fake, from: (t: string) => {
    const q = fake.from(t) as any;
    const update = q.update.bind(q);
    q.update = (v: unknown) => { updates += 1; if (updates === 2) throw new Error('connection lost'); return update(v); };
    return q;
  } };
  await assert.rejects(retagTrustClasses({
    db: failing as never, userId: b.user, apply: true,
    beforeWrite: async (planned) => { kept.list = planned; classesWhenSaved = await Promise.all(planned.map((c) => classOf(c.id))); },
  }), /connection lost/);
  assert.ok(kept.list, 'the list exists although the run failed');
  const saved = kept.list!;
  assert.equal(saved.length, 6);
  assert.ok(classesWhenSaved.every((c) => c === 'third_party'), 'nothing had been written when the list was handed over');
  const after = await Promise.all(saved.map((c) => classOf(c.id)));
  assert.ok(after.some((c) => c !== 'third_party') && after.some((c) => c === 'third_party'), 'the run really did stop part-way');
  // Undo from the planned list: rows it changed go back; rows it never reached are left alone.
  const n = await undoRetag(saved);
  assert.ok(n >= 1 && n < 6);
  assert.ok((await Promise.all(saved.map((c) => classOf(c.id)))).every((c) => c === 'third_party'));
});

test('a report never calls beforeWrite: nothing is planned to be written', async () => {
  const b = await mislabelled();
  let called = false;
  await retagTrustClasses({ userId: b.user, beforeWrite: () => { called = true; } });
  assert.equal(called, false);
});

test('review R6: a person named with an empty or broken id is refused, never read as everyone', async () => {
  const other = await mislabelled();
  for (const bad of ['', ' ', 'true', 'not-an-id']) await assert.rejects(retagTrustClasses({ userId: bad, apply: true }), /refusing to run for everyone/, JSON.stringify(bad));
  assert.equal(await classOf(other.resume), 'third_party');
});

test('a row re-filed by something else in between is left alone, and counted', async () => {
  const b = await mislabelled();
  const fake = supabaseOnPglite(db);
  let raced = false;
  const racing = { ...fake, from: (t: string) => {
    const q = fake.from(t) as any;
    const update = q.update.bind(q);
    q.update = (v: unknown) => { if (!raced) { raced = true; void db.query(`UPDATE raw_content SET trust_class = 'automated' WHERE id = $1`, [b.resume]); } return update(v); };
    return q;
  } };
  await db.query(`SELECT 1`);
  const r = await retagTrustClasses({ db: racing as never, userId: b.user, apply: true });
  assert.equal(await classOf(b.resume), 'automated', 'the newer class wins');
  assert.equal(r.skipped, 1);
  assert.equal(r.written, 5);
});

test('undo puts back exactly what a run changed, and nothing changed since', async () => {
  const b = await mislabelled();
  const r = await retagTrustClasses({ userId: b.user, apply: true });
  await db.query(`UPDATE raw_content SET trust_class = 'record' WHERE id = $1`, [b.link]); // changed after the run
  const n = await undoRetag(r.changes);
  assert.equal(n, 5);
  assert.equal(await classOf(b.resume), 'third_party');
  assert.equal(await classOf(b.draft), 'third_party');
  assert.equal(await classOf(b.link), 'record', 'not this run\'s to put back');
});

test('scope all also re-files other stamped classes the rules moved; the default never does', async () => {
  const user = await insertUser(db);
  const netflix = await row(user, 'netflix', 'automated');
  assert.equal((await retagTrustClasses({ userId: user, apply: true })).changes.length, 0);
  assert.equal(await classOf(netflix), 'automated');
  await retagTrustClasses({ userId: user, apply: true, scope: 'all' });
  assert.equal(await classOf(netflix), 'record');
});

test('the plan and the summary carry ids and class names, never a word of content', () => {
  const rows: RetagRow[] = [{ id: 'r1', user_id: 'u1', content_type: 'google_docs', authorship: 'unknown', content: SECRET, metadata: { title: SECRET }, trust_class: 'third_party' }];
  const changes = planRetag(rows);
  assert.deepEqual(changes, [{ id: 'r1', userId: 'u1', contentType: 'google_docs', from: 'third_party', to: 'own_material' }]);
  assert.doesNotMatch(JSON.stringify([changes, summariseRetag(changes)]), new RegExp(SECRET));
});

// The script, as the founder would run it. The host is a closed local port: nothing can be reached.
const scriptEnv = { ...process.env, SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_KEY: 'x', OPENAI_API_KEY: 'x' };
const run = (...args: string[]) => spawnSync(process.execPath, [join(__dirname, '..', 'node_modules', '.bin', 'tsx'), join(__dirname, '..', 'scripts', 'retag-trust-classes.ts'), ...args], { env: scriptEnv, encoding: 'utf8', timeout: 60_000 });

test('the script refuses to write without --confirm-host naming the database', { timeout: 120_000 }, () => {
  const noHost = run('--apply');
  assert.equal(noHost.status, 1);
  assert.match(noHost.stderr, /refusing to write: pass --confirm-host 127\.0\.0\.1:9/);
  const wrongHost = run('--apply', '--confirm-host', 'production.example');
  assert.equal(wrongHost.status, 1);
  assert.match(wrongHost.stderr, /refusing to write/);
});

test('review R6: the script stops on --user with no value, before reading or writing anything', { timeout: 120_000 }, () => {
  for (const args of [['--user', '', '--apply', '--confirm-host', '127.0.0.1:9'], ['--user', '--apply', '--confirm-host', '127.0.0.1:9'], ['--user='], ['--user', 'everyone']]) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /--user (needs a value|is not a person's id)/, args.join(' '));
    assert.match(r.stderr, /Nothing was read or written/);
    assert.doesNotMatch(r.stdout, /scanned=/);
  }
});

test('review m8: the script will not undo from a list made on another database', { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'retag-'));
  try {
    const file = join(dir, 'list.json');
    writeFileSync(file, JSON.stringify({ host: 'other.example', changes: [] }));
    const r = run('--undo', file, '--confirm-host', '127.0.0.1:9');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /made on other\.example, not 127\.0\.0\.1:9\. Nothing was written/);
    const empty = run('--undo', '--confirm-host', '127.0.0.1:9');
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /--undo needs a value/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── Ingest and search read the same rules ────────────────────────────────────

test('new rows are stamped own_material at ingest', async () => {
  const user = await insertUser(db);
  const id = await row(user, 'google_docs', null);
  const counts = await stampTrustClasses([{ id, content_type: 'google_docs', authorship: 'unknown', content: 'Resume', metadata: {} }]);
  assert.deepEqual(counts, { own_material: 1 });
  assert.equal(await classOf(id), 'own_material');
});

test('review R5: a database that does not know own_material yet files the row someone else\'s, never leaves it bare; other classes still land', async () => {
  const user = await insertUser(db);
  const doc = await row(user, 'google_docs', null), journal = await row(user, 'journal_entry', null, { authorship: 'self' }), cal = await row(user, 'calendar', null, { authorship: 'other' });
  // The database as it is before migration 162: the old five-value check.
  await db.query(`ALTER TABLE raw_content DROP CONSTRAINT raw_content_trust_class_check`);
  await db.query(`ALTER TABLE raw_content ADD CONSTRAINT raw_content_trust_class_check CHECK (trust_class IS NULL OR trust_class IN ('own_words', 'record', 'third_party', 'automated', 'reference')) NOT VALID`);
  const warn = console.warn; console.warn = () => {};
  try {
    const counts = await stampTrustClasses([
      { id: doc, content_type: 'google_docs', authorship: 'unknown', content: 'Resume', metadata: {} },
      { id: journal, content_type: 'journal_entry', authorship: 'self', content: 'x', metadata: {} },
      { id: cal, content_type: 'calendar', authorship: 'other', content: 'x', metadata: {} },
    ]);
    assert.deepEqual(counts, { third_party: 1, own_words: 1, record: 1 });
    assert.equal(await classOf(doc), 'third_party', 'the safe side until the migration is in');
    assert.equal(await classOf(journal), 'own_words');
    assert.equal(await classOf(cal), 'record');
    // Search still labels it by the rules: a file they keep, never unlabelled.
    assert.equal(TRUST_LABEL[(await trustOfItems([doc])).get(doc)!], ', a file you keep');
  } finally {
    console.warn = warn;
    await db.query(`ALTER TABLE raw_content DROP CONSTRAINT raw_content_trust_class_check`);
    await db.query(`ALTER TABLE raw_content ADD CONSTRAINT raw_content_trust_class_check CHECK (trust_class IS NULL OR trust_class IN ('own_words', 'own_material', 'record', 'third_party', 'automated', 'reference'))`);
  }
  // Once the migration is in, the default re-tag moves it to where it belongs.
  await retagTrustClasses({ userId: user, apply: true });
  assert.equal(await classOf(doc), 'own_material');
});

test('search labels a row by today\'s rules before the re-tag has run, and labels a row that was never stamped (F101 at deploy; review R5)', async () => {
  const b = await mislabelled();
  const neverStampedDoc = await row(b.user, 'google_docs', null);
  const neverStampedSlack = await row(b.user, 'slack', null);
  const trust = await trustOfItems([b.resume, b.fromPriya, b.link, b.journal, b.unread, neverStampedDoc, neverStampedSlack]);
  assert.equal(await classOf(b.resume), 'third_party', 'still mis-filed in the database');
  assert.equal(TRUST_LABEL[trust.get(b.resume)!], ', a file you keep');
  assert.equal(TRUST_LABEL[trust.get(b.fromPriya)!], ', someone else');
  assert.equal(TRUST_LABEL[trust.get(b.link)!], ', saved link');
  assert.equal(TRUST_LABEL[trust.get(b.journal)!], undefined, 'their own words need no label');
  // Never stamped: still labelled by the rules, never shown bare as if it were their own words.
  assert.equal(TRUST_LABEL[trust.get(b.unread)!], ', a file you keep');
  assert.equal(TRUST_LABEL[trust.get(neverStampedDoc)!], ', a file you keep');
  assert.equal(TRUST_LABEL[trust.get(neverStampedSlack)!], ', someone else');
});

test('#170: 162 adds the check NOT VALID and never validates; 164 validates alone, under a lock that lets reads and writes go on', async () => {
  const dir = join(__dirname, '..', 'supabase', 'migrations');
  const sql162 = readFileSync(join(dir, '162_trust_own_material.sql'), 'utf8').replace(/--.*$/gm, '');
  const sql164 = readFileSync(join(dir, '164_validate_trust_own_material.sql'), 'utf8');
  assert.doesNotMatch(sql162, /VALIDATE/i, 'a VALIDATE in 162 would scan under its ACCESS EXCLUSIVE lock');
  assert.match(sql162, /NOT VALID/);
  // A database built from every migration ends with the check validated.
  const validated = async () => (await db.query<{ v: boolean }>(`SELECT convalidated v FROM pg_constraint WHERE conname = 'raw_content_trust_class_check'`)).rows[0]!.v;
  assert.equal(await validated(), true);
  // As the migrate script runs it: 164 in a transaction of its own, after 162 left the check NOT VALID.
  await db.query(`ALTER TABLE raw_content DROP CONSTRAINT raw_content_trust_class_check`);
  await db.query(`ALTER TABLE raw_content ADD CONSTRAINT raw_content_trust_class_check CHECK (trust_class IS NULL OR trust_class IN ('own_words', 'own_material', 'record', 'third_party', 'automated', 'reference')) NOT VALID`);
  assert.equal(await validated(), false);
  await db.query('BEGIN');
  await db.exec(sql164);
  const modes = (await db.query<{ mode: string }>(`SELECT mode FROM pg_locks WHERE relation = 'public.raw_content'::regclass AND pid = pg_backend_pid()`)).rows.map((r) => r.mode);
  await db.query('COMMIT');
  assert.ok(modes.includes('ShareUpdateExclusiveLock'), modes.join(','));
  assert.ok(!modes.includes('AccessExclusiveLock'), modes.join(','));
  assert.equal(await validated(), true);
  // Run twice, it does nothing.
  await db.exec(sql164);
  assert.equal(await validated(), true);
});
