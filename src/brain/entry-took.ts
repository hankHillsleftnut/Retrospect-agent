/**
 * What Retro took from an entry (BE1.6, brain half).
 *
 * `walkEvidence` (src/brain/lineage.ts) walks backward, claim -> sources.
 * This walks forward from one raw_content row: the claims that rest on it,
 * through the claim_edges view (migration 131):
 *
 *  - facts:    assertion_evidence rows on the entry;
 *  - answers:  answer_evidence rows on the entry (retired evidence is already
 *              out of the view);
 *  - patterns: one hop up from those facts, behavior_pattern_facts with
 *              role = 'supports' (a counter_evidence or weakly_related fact is
 *              not what a pattern rests on; same rule as BR.portrait-read).
 *
 * Live only, the rules the portrait uses: fact status = 'active' and
 * valid_to IS NULL; answer status = 'active' and user_verdict <> 'rejected';
 * pattern status = 'live'. A pattern is reached only through a live fact.
 * Order = the order Retro took them: claim created_at ascending, id as the
 * tiebreak, across kinds; at most MAX_ITEMS. `reading` comes from the entry's
 * processing_status: 'completed' -> 'read', anything else -> 'waiting' with no
 * items. An entry that is not this person's answers waiting with no items.
 *
 * No model call, no spend. Every query filters user_id (BEA.2). `text` is the
 * person's own words or a line written from them: the route is internal-secret
 * only, and nothing here logs it.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks, selectAll } from '../db/paged';

export const MAX_ITEMS = 50;

export type TookKind = 'fact' | 'answer' | 'pattern';

export interface TookItem {
  kind: TookKind;
  id: string;
  text: string;
  /** null when the claim carries no confidence (never NaN). */
  confidence: number | null;
}

export interface EntryTook {
  reading: 'read' | 'waiting';
  items: TookItem[];
}

type Db = Pick<typeof supabase, 'from'>;

interface Taken extends TookItem { createdAt: string }

const WAITING: EntryTook = { reading: 'waiting', items: [] };

function factText(objectValue: unknown): string {
  const o = (objectValue ?? {}) as Record<string, unknown>;
  for (const key of ['raw', 'normalized', 'text']) {
    const v = o[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

/** A numeric column as a number, null when it is null; never NaN. */
function conf(v: unknown, digits?: number): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (Number.isNaN(n)) return null;
  return digits === undefined ? n : Number(n.toFixed(digits));
}

export async function readEntryTook(userId: string, rawContentId: string, db: Db = supabase): Promise<EntryTook> {
  const entry = await db.from(Tables.RAW_CONTENT)
    .select('id,processing_status').eq('user_id', userId).eq('id', rawContentId).maybeSingle();
  if (entry.error) throw new Error(`readEntryTook entry: ${entry.error.message}`);
  if (!entry.data) return { ...WAITING };
  if ((entry.data as { processing_status: string | null }).processing_status !== 'completed') return { ...WAITING };

  // The claims the entry supports, directly. role = 'supports' only: a fact
  // the entry contradicts or merely frames (assertion_evidence.evidence_role
  // 'contradicts' | 'context') and an answer it argues against
  // (answer_evidence.stance 'contradicts') are not what Retro took from it.
  // selectAll: a long entry can support more than one page of claims. The
  // view has no id column; excerpt is the tiebreak so the page order is total.
  let edges: Array<{ claim_kind: string; claim_id: string }>;
  try {
    edges = await selectAll((from, to) => db.from(Tables.CLAIM_EDGES)
      .select('claim_kind,claim_id').eq('user_id', userId).eq('evidence_kind', 'raw_content').eq('evidence_id', rawContentId)
      .eq('role', 'supports').in('claim_kind', ['fact', 'answer'])
      .order('claim_kind').order('claim_id').order('excerpt').range(from, to));
  } catch (e) {
    throw new Error(`readEntryTook edges: ${(e as Error).message}`);
  }
  const factIds = [...new Set(edges.filter((e) => e.claim_kind === 'fact').map((e) => e.claim_id))];
  const answerIds = [...new Set(edges.filter((e) => e.claim_kind === 'answer').map((e) => e.claim_id))];

  const taken: Taken[] = [];

  // Facts: live only.
  const liveFacts: string[] = [];
  for (const ids of chunks(factIds)) {
    const { data, error } = await db.from(Tables.ASSERTIONS)
      .select('id,object_value,confidence,created_at,status,valid_to').eq('user_id', userId).in('id', ids);
    if (error) throw new Error(`readEntryTook facts: ${error.message}`);
    for (const r of (data ?? []) as Array<{ id: string; object_value: unknown; confidence: unknown; created_at: string; status: string; valid_to: string | null }>) {
      if (r.status !== 'active' || r.valid_to !== null) continue;
      liveFacts.push(r.id);
      taken.push({ kind: 'fact', id: r.id, text: factText(r.object_value), confidence: conf(r.confidence), createdAt: r.created_at });
    }
  }

  // Patterns one hop up, through supporting links from live facts only.
  const patternIds = new Set<string>();
  for (const ids of chunks(liveFacts)) {
    let rows: Array<{ pattern_id: string }>;
    try {
      rows = await selectAll((from, to) => db.from(Tables.BEHAVIOR_PATTERN_FACTS)
        .select('pattern_id').eq('user_id', userId).eq('role', 'supports').in('assertion_id', ids)
        .order('pattern_id').order('assertion_id').range(from, to));
    } catch (e) {
      throw new Error(`readEntryTook pattern facts: ${(e as Error).message}`);
    }
    for (const r of rows) patternIds.add(r.pattern_id);
  }
  for (const ids of chunks([...patternIds])) {
    const { data, error } = await db.from(Tables.BEHAVIOR_PATTERNS)
      .select('id,label,confidence,created_at,status').eq('user_id', userId).in('id', ids);
    if (error) throw new Error(`readEntryTook patterns: ${error.message}`);
    for (const r of (data ?? []) as Array<{ id: string; label: string | null; confidence: unknown; created_at: string; status: string }>) {
      if (r.status !== 'live') continue;
      taken.push({ kind: 'pattern', id: r.id, text: r.label ?? '', confidence: conf(r.confidence), createdAt: r.created_at });
    }
  }

  // Answers: active and not rejected; confidence from the answer_confidence view.
  const answers: Taken[] = [];
  for (const ids of chunks(answerIds)) {
    const { data, error } = await db.from(Tables.QUESTION_ANSWERS)
      .select('id,answer,created_at,status,user_verdict').eq('user_id', userId).in('id', ids);
    if (error) throw new Error(`readEntryTook answers: ${error.message}`);
    for (const r of (data ?? []) as Array<{ id: string; answer: string; created_at: string; status: string; user_verdict: string | null }>) {
      if (r.status !== 'active' || r.user_verdict === 'rejected') continue;
      answers.push({ kind: 'answer', id: r.id, text: r.answer, confidence: null, createdAt: r.created_at });
    }
  }
  for (const ids of chunks(answers.map((a) => a.id))) {
    const { data, error } = await db.from(Tables.ANSWER_CONFIDENCE)
      .select('answer_id,confidence').eq('user_id', userId).in('answer_id', ids);
    if (error) throw new Error(`readEntryTook answer confidence: ${error.message}`);
    const byId = new Map(((data ?? []) as Array<{ answer_id: string; confidence: unknown }>).map((r) => [r.answer_id, conf(r.confidence, 3)]));
    for (const a of answers) if (byId.has(a.id)) a.confidence = byId.get(a.id) ?? null;
  }
  taken.push(...answers);

  taken.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  return {
    reading: 'read',
    items: taken.slice(0, MAX_ITEMS).map(({ kind, id, text, confidence }) => ({ kind, id, text, confidence })),
  };
}
