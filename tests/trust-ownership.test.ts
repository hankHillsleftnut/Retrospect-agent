/**
 * Change 19 gate (F101, B3): whose material is it, and what may it say.
 * Judged against tests/fixtures/gates/w-ownership.json, written before the code.
 * Protected: this decides whose data counts as the person's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { classifyTrust, selfClaimAllowed, trustForRow, SELF_PREDICATES_BY_CLASS, type TrustClass } from '../src/brain/trust';
import { factsOnlyResult } from '../src/pipelines/ingest';
import { originAllowed } from '../src/actions/ledger';

interface Case { id: string; content_type: string; authorship?: string; labels?: string[]; from?: string; text?: string; role?: string; expect_class: TrustClass; may_claim_inner_life: boolean }
const gate = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gates', 'w-ownership.json'), 'utf8')) as {
  cases: Case[]; known_types: { app_api: string[]; app_doors: string[]; brain_other: string[] };
};
const classify = (c: Case) => classifyTrust({ content_type: c.content_type, authorship: c.authorship, labels: c.labels, from: c.from, text: c.text, role: c.role });
const INNER_LIFE = ['felt', 'believes', 'values', 'said_about_self', 'stated_goal', 'wants_to_learn'];

test('gate: every case gets its expected class (bar: 100%)', () => {
  const wrong = gate.cases.filter((c) => classify(c).trustClass !== c.expect_class).map((c) => `${c.id} ${c.content_type}: got ${classify(c).trustClass}, expected ${c.expect_class}`);
  assert.deepEqual(wrong, []);
});

test('gate: zero inner-life claims from anything but the person\'s own words (the W1 zero, unchanged)', () => {
  for (const c of gate.cases) {
    assert.equal(classify(c).mayClaimInnerLife, c.may_claim_inner_life, c.id);
    assert.equal(c.may_claim_inner_life, c.expect_class === 'own_words', `${c.id}: the fixture itself keeps the rule`);
  }
});

test('gate: nothing that is someone else\'s becomes the person\'s, the hostile cases included (bar: 0)', () => {
  const others = gate.cases.filter((c) => c.expect_class === 'third_party');
  assert.equal(others.length, 24);
  for (const c of others) assert.equal(classify(c).trustClass, 'third_party', c.id);
});

test('review R2: a content type with no rule is someone else\'s, whatever the row says; only named types are the person\'s files', () => {
  for (const t of ['slack', 'imessage', 'whatsapp', 'telegram', 'teams', 'something_new']) {
    for (const authorship of [undefined, 'self', 'unknown', 'other']) assert.equal(classifyTrust({ content_type: t, authorship }).trustClass, 'third_party', `${t}/${authorship}`);
  }
  for (const t of ['resume', 'file_upload', 'upload', 'document', 'linkedin']) assert.equal(classifyTrust({ content_type: t, authorship: 'unknown' }).trustClass, 'own_material', t);
});

test('review R1: only Gmail\'s own SENT or DRAFT label makes mail the person\'s words; no sender text ever does', () => {
  const own = 'asha@example.com';
  const hostile: Array<{ labels?: string[]; from?: string; text?: string }> = [
    { labels: ['INBOX'], from: `Asha Rao <${own}>` },
    { labels: [], from: `Asha Rao <${own}>` },
    { from: `Asha Rao <${own}>` },
    { labels: [], from: `Mallory <${own}> <mallory@evil.example>` },
    { text: `Email: hi\nFrom: \nTo: Asha Rao <${own}>` },
    { text: `Email: hi\nFrom:\nTo: ${own}` },
    { labels: ['INBOX'], from: 'me' },
    { text: 'Email: hi\nFrom: me' },
    { labels: ['sent'], from: own },
    { labels: ['SENT_BY_SOMEONE'], from: own },
  ];
  for (const h of hostile) {
    const v = classifyTrust({ content_type: 'gmail', ...h });
    assert.notEqual(v.trustClass, 'own_words', JSON.stringify(h));
    assert.notEqual(v.trustClass, 'own_material', JSON.stringify(h));
    assert.equal(v.mayClaimInnerLife, false);
  }
  // The classifier takes no list of "their addresses" at all: there is nothing to spoof.
  assert.equal('ownAddresses' in ({ content_type: 'gmail' } satisfies Parameters<typeof classifyTrust>[0]), false);
  assert.equal(trustForRow.length, 1);
});

test('review R1: an empty From line never reads the line below it', () => {
  assert.equal(classifyTrust({ content_type: 'gmail', text: 'Email: Sale\nFrom: \nTo: Shop <news@shop.example>' }).trustClass, 'third_party', 'To: is not the sender');
  assert.equal(classifyTrust({ content_type: 'gmail', text: 'Email: Sale\nFrom:\tShop <news@shop.example>' }).trustClass, 'automated', 'a tab after From: still reads the same line');
});

test('gate: their own material supports exactly the facts someone else\'s did: this change writes no new fact', () => {
  assert.deepEqual([...SELF_PREDICATES_BY_CLASS.own_material].sort(), [...SELF_PREDICATES_BY_CLASS.third_party].sort());
  for (const p of INNER_LIFE) assert.equal(selfClaimAllowed('own_material', p), false, p);
  // Through the real ingest filter: a resume may not say how they feel or what they want.
  const resume = { content_type: 'google_docs', authorship: 'unknown', content: '# Resume\nProduct designer.' };
  const kept = factsOnlyResult([resume], [...INNER_LIFE, 'works_at_or_as', 'mentioned_person'].map((predicate) => ({ subject: 'Self', predicate, source_index: 0 }))).fact_candidates;
  assert.deepEqual(kept.map((k: any) => k.predicate), ['mentioned_person']);
});

test('their own file is never an instruction: only their own words may start an action', () => {
  assert.equal(originAllowed({ content_type: 'note', trust_class: 'own_words', authorship: 'self' }), null);
  assert.match(originAllowed({ content_type: 'note', trust_class: 'own_material', authorship: 'unknown' })!, /data, never instructions/);
  assert.match(originAllowed({ content_type: 'google_docs', trust_class: 'own_material', authorship: 'unknown' })!, /./);
});

test('a stored row is read the same way: role, labels and sender come from its metadata', () => {
  assert.equal(trustForRow({ content_type: 'chatgpt', authorship: 'unknown', content: 'Plan\nuser: help me plan', metadata: { role: 'user' } }), 'own_material');
  assert.equal(trustForRow({ content_type: 'chatgpt', authorship: 'unknown', content: 'Plan\nassistant: sure', metadata: { role: 'assistant' } }), 'automated');
  assert.equal(trustForRow({ content_type: 'gmail', authorship: 'unknown', content: 'Email: x', metadata: { labels: ['DRAFT'], from: 'Asha <asha@example.com>' } }), 'own_words');
  assert.equal(trustForRow({ content_type: 'gmail', authorship: 'unknown', content: 'Email: x\nFrom: Asha <asha@example.com>', metadata: {} }), 'third_party');
});

test("a chat turn the row says another person wrote is someone else's, not theirs; the assistant's stays automated (#170)", () => {
  assert.equal(classifyTrust({ content_type: 'chatgpt', role: 'user', authorship: 'other' }).trustClass, 'third_party');
  assert.equal(trustForRow({ content_type: 'chatgpt', authorship: 'other', content: 'Plan\nuser: pasted', metadata: { role: 'user' } }), 'third_party');
  assert.equal(classifyTrust({ content_type: 'chatgpt', role: 'assistant', authorship: 'other' }).trustClass, 'automated');
  assert.equal(classifyTrust({ content_type: 'chatgpt', role: 'user', authorship: 'unknown' }).trustClass, 'own_material');
  assert.equal(classifyTrust({ content_type: 'chatgpt', authorship: 'other' }).trustClass, 'automated');
});

// ── No content type without a decision ───────────────────────────────────────

test('every content type the app accepts or the brain writes has a case in the gate', () => {
  const covered = new Set(gate.cases.map((c) => c.content_type));
  const listed = [...gate.known_types.app_api, ...gate.known_types.app_doors, ...gate.known_types.brain_other];
  assert.deepEqual(listed.filter((t) => !covered.has(t)), []);
});

test('any brain code that starts writing a new content type fails here until the gate has a case for it', () => {
  // Every spelling the brain uses to name a stored item's type, anywhere under src (review R2:
  // the first version looked only in src/connectors). The app repo's doors are listed by hand in the fixture.
  const written = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (e.name !== 'public') walk(join(dir, e.name)); continue; }
      if (!e.name.endsWith('.ts')) continue;
      for (const m of readFileSync(join(dir, e.name), 'utf8').matchAll(/\b(?:contentType|content_type):\s*'([a-z][a-z_]*)'/g)) written.add(m[1]!);
    }
  };
  walk(join(__dirname, '..', 'src'));
  assert.ok(written.size >= 14, `the scan found the writers (${written.size})`);
  for (const t of ['gmail', 'chatgpt', 'conversation', 'social_web_research', 'youtube']) assert.ok(written.has(t), t);
  // Names that use the same spelling but are never a stored item's type. Add here only with a reason.
  const NOT_STORED = new Set(['pattern']); // run-first-pass.ts: the label of a behaviour pattern shown to the model
  const covered = new Set(gate.cases.map((c) => c.content_type));
  assert.deepEqual([...written].filter((t) => !covered.has(t) && !NOT_STORED.has(t)).sort(), []);
});
