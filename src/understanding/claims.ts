/**
 * One claim and what it rests on, for the backend's node door (BR.understanding).
 *
 * Read-only. Every query is filtered by the userId, so a claim or a piece of
 * evidence that is not that person's is the same answer as one that does not
 * exist (null). Retired and rejected claims are null too.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { walkEvidence, type EvidenceNode } from '../brain/lineage';

export type NodeKind = 'fact' | 'answer';
export const NODE_KINDS: ReadonlySet<string> = new Set<NodeKind>(['fact', 'answer']);
export const MAX_EVIDENCE = 20;
const STATED_FLOOR = 0.8;

export interface ClaimBody { kind: NodeKind; id: string; text: string; confidence: number; sources: number; movedAt: string | null; confirmed: boolean; register: 'stated' | 'asked'; question?: string; questionId?: number }
export interface EvidenceRow { kind: 'raw_content' | 'source_item'; id: string; contentType: string; at: string | null; excerpt: string | null; stance: 'supports' | 'contradicts' | 'unknown' }
export interface ClaimResponse { claim: ClaimBody; evidence: EvidenceRow[]; total: number }

type Db = typeof supabase;
const q = async <T>(p: PromiseLike<{ data: unknown; error: { message: string } | null }>, what: string): Promise<T> => {
  const { data, error } = await p;
  if (error) throw new Error(`readClaim ${what}: ${error.message}`); // never the row content
  return (data ?? []) as T;
};

const stanceOf = (role: string | null): EvidenceRow['stance'] => (role === 'supports' || role === 'contradicts' ? role : 'unknown');

/** The fact's words, as entry-took reads them: raw, then normalized, then text. */
function factText(value: unknown): string {
  const o = (value ?? {}) as Record<string, unknown>;
  for (const key of ['raw', 'normalized', 'text']) {
    const v = o[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

async function readBody(userId: string, kind: NodeKind, id: string, db: Db): Promise<ClaimBody | null> {
  if (kind === 'answer') {
    const [a] = await q<Array<{ id: string; question_id: number; answer: string; user_verdict: string | null; last_moved_at: string | null }>>(
      db.from(Tables.QUESTION_ANSWERS).select('id,question_id,answer,user_verdict,last_moved_at').eq('user_id', userId).eq('id', id).eq('status', 'active'), 'answer');
    if (!a || a.user_verdict === 'rejected') return null;
    const [s] = await q<Array<{ confidence: number | string; independent_sources: number | string }>>(
      db.from(Tables.ANSWER_CONFIDENCE).select('confidence,independent_sources').eq('user_id', userId).eq('answer_id', id), 'confidence');
    const [qu] = await q<Array<{ id: number; domain_id: string; text: string }>>(db.from(Tables.CANONICAL_QUESTIONS).select('id,domain_id,text').eq('id', a.question_id), 'question');
    const [d] = qu ? await q<Array<{ confidence_floor: number | string }>>(db.from(Tables.QUESTION_DOMAINS).select('confidence_floor').eq('id', qu.domain_id), 'domain') : [];
    const confidence = Math.round(Number(s?.confidence ?? 0) * 100) / 100, confirmed = a.user_verdict === 'confirmed';
    return {
      kind, id, text: a.answer.slice(0, 280), confidence, sources: Number(s?.independent_sources ?? 0), movedAt: a.last_moved_at, confirmed,
      register: confirmed || confidence >= Number(d?.confidence_floor ?? 1) ? 'stated' : 'asked',
      ...(qu ? { question: qu.text, questionId: qu.id } : { questionId: a.question_id }),
    };
  }
  const [f] = await q<Array<{ id: string; predicate: string; object_value: unknown; assertion_kind: string; confidence: number | string; updated_at: string | null }>>(
    db.from('assertions').select('id,predicate,object_value,assertion_kind,confidence,updated_at').eq('user_id', userId).eq('id', id).eq('status', 'active'), 'fact');
  if (!f) return null;
  const confidence = Math.round(Number(f.confidence) * 100) / 100, confirmed = f.assertion_kind === 'user_confirmed';
  return { kind, id, text: factText(f.object_value).slice(0, 280), confidence, sources: 0, movedAt: f.updated_at, confirmed, register: confirmed || confidence >= STATED_FLOOR ? 'stated' : 'asked' };
}

/** The claim and up to 20 of the source rows it rests on, or null (not this person's, missing, retired, rejected). */
export async function readClaim(userId: string, kind: NodeKind, id: string, db: Db = supabase): Promise<ClaimResponse | null> {
  const claim = await readBody(userId, kind, id, db);
  if (!claim) return null;
  const lineage = await walkEvidence(userId, { kind, id }, db);
  const sources = new Map<string, EvidenceNode>(lineage.sources.map((n) => [`${n.kind}:${n.id}`, n]));
  const edge = new Map<string, { role: string | null; excerpt: string | null }>();
  for (const s of lineage.steps) {
    const k = `${s.to.kind}:${s.to.id}`;
    if (sources.has(k) && !edge.has(k)) edge.set(k, { role: s.role, excerpt: s.excerpt });
  }
  const rawIds = lineage.sources.filter((n) => n.kind === 'raw_content').map((n) => n.id).slice(0, 200);
  const raws = rawIds.length ? await q<Array<{ id: string; content_type: string; created_at: string }>>(db.from(Tables.RAW_CONTENT).select('id,content_type,created_at').eq('user_id', userId).in('id', rawIds), 'sources') : [];
  const rawById = new Map(raws.map((r) => [r.id, r]));
  const rows: EvidenceRow[] = [];
  for (const n of lineage.sources) {
    const e = edge.get(`${n.kind}:${n.id}`);
    if (n.kind === 'raw_content') {
      const r = rawById.get(n.id);
      if (!r) continue; // not this person's: dropped
      rows.push({ kind: 'raw_content', id: n.id, contentType: r.content_type, at: r.created_at, excerpt: e?.excerpt ?? null, stance: stanceOf(e?.role ?? null) });
    } else if (n.kind === 'source_item') {
      rows.push({ kind: 'source_item', id: n.id, contentType: 'unknown', at: null, excerpt: e?.excerpt ?? null, stance: stanceOf(e?.role ?? null) });
    }
  }
  rows.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  return { claim: { ...claim, sources: claim.kind === 'fact' ? rows.length : claim.sources }, evidence: rows.slice(0, MAX_EVIDENCE), total: rows.length };
}
