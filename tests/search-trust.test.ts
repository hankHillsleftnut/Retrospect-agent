/** #170: search reads full text only when Gmail needs its From line. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { supabase } from '../src/db/supabase';
import { trustForRow } from '../src/brain/trust';
import { trustOfItems } from '../src/search/answer';

type Row = Parameters<typeof trustForRow>[0] & { id: string; trust_class: string | null };

function bank(t: TestContext, rows: Row[]) {
  const reads: Array<{ columns: string[]; ids: string[] }> = [];
  const from = supabase.from;
  t.after(() => { Object.assign(supabase, { from }); });
  Object.assign(supabase, { from: (table: string) => {
    assert.equal(table, 'raw_content');
    return { select: (selection: string) => ({ in: async (column: string, ids: string[]) => {
      assert.equal(column, 'id');
      const columns = selection.split(',').map((s) => s.trim());
      reads.push({ columns, ids });
      return {
        data: rows.filter((r) => ids.includes(r.id)).map((r) => Object.fromEntries(columns.map((c) => [c, r[c as keyof Row]]))),
        error: null,
      };
    } }) };
  } });
  return reads;
}

test('search never selects content for documents, uploads or Gmail with a stored sender', async (t) => {
  const rows: Row[] = [
    { id: 'doc', content_type: 'google_docs', authorship: 'unknown', metadata: {}, trust_class: 'third_party', content: 'Document text' },
    { id: 'upload', content_type: 'file_upload', authorship: 'other', metadata: {}, trust_class: 'own_material', content: 'Uploaded text' },
    { id: 'mail', content_type: 'gmail', metadata: { from: 'Priya <priya@example.com>' }, trust_class: 'automated', content: 'From: Shop <news@shop.example>' },
  ];
  const reads = bank(t, rows);
  const trust = await trustOfItems(rows.map((r) => r.id));
  assert.ok(reads.length > 0);
  assert.ok(reads.every((r) => !r.columns.includes('content')), 'these trust classes need no full text');
  assert.deepEqual([...trust], [['doc', 'own_material'], ['upload', 'third_party'], ['mail', 'third_party']]);
});

test('search reads only Gmail missing a sender and preserves the From-line trust classes', async (t) => {
  const rows: Row[] = [
    { id: 'doc', content_type: 'google_docs', authorship: 'self', metadata: {}, trust_class: null, content: 'Document text' },
    { id: 'old-mail', content_type: 'gmail', metadata: {}, trust_class: 'third_party', content: 'Email: Sale!\nFrom: Shop <news@shop.example>' },
    { id: 'human-mail', content_type: 'gmail', metadata: null, trust_class: 'automated', content: 'Email: Climbing?\nFrom: Priya <priya@example.com>' },
    { id: 'empty-sender', content_type: 'gmail', metadata: { from: '' }, trust_class: null, content: 'From: Shop <news@shop.example>' },
    { id: 'invalid-sender', content_type: 'gmail', metadata: { from: 42 }, trust_class: null, content: 'From: Shop <news@shop.example>' },
    { id: 'sent', content_type: 'gmail', metadata: { labels: ['SENT'] }, trust_class: 'third_party', content: 'From: Shop <news@shop.example>' },
    { id: 'stored-sender', content_type: 'gmail', metadata: { from: 'Shop <news@shop.example>' }, trust_class: null, content: 'From: Priya <priya@example.com>' },
  ];
  const reads = bank(t, rows);
  const trust = await trustOfItems(rows.map((r) => r.id));
  assert.deepEqual([...trust], rows.map((r) => [r.id, trustForRow(r)]), 'classes match classification with every full row');
  assert.equal(trust.get('old-mail'), 'automated', 'the From line still identifies machine mail');
  assert.equal(trust.get('human-mail'), 'third_party');
  assert.equal(trust.get('empty-sender'), 'automated');
  assert.ok(!reads[0]!.columns.includes('content'), 'read the metadata before requesting any text');
  assert.deepEqual(reads.filter((r) => r.columns.includes('content')).flatMap((r) => r.ids), [
    'old-mail', 'human-mail', 'empty-sender', 'invalid-sender', 'sent',
  ]);
});
