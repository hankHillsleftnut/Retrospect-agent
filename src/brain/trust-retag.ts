/**
 * Re-file rows that an older rule called "someone else" (change 19, F101, B3).
 *
 * PROTECTED: this decides whose data counts as the person's. It is run by
 * the founder, never by an agent (scripts/retag-trust-classes.ts). It reports
 * by default and writes only when told to.
 *
 * What it may do, and nothing else:
 *   - read raw_content rows that carry a trust class;
 *   - work out the class the rules give today (src/brain/trust.ts);
 *   - for rows filed `third_party` that the rules now file differently (or,
 *     with scope 'all', any stamped row whose class changed), set the new
 *     class, only if the row still has the class it was read with.
 * It never touches a row that was never stamped, never changes content,
 * authorship or anything else, and never logs a word of anyone's content:
 * the report is counts, and the change list is ids and class names.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks, selectAll } from '../db/paged';
import { trustForRow, type TrustClass } from './trust';
import { STAMP_CHUNK } from './trust-stamp';

type Db = typeof supabase;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type RetagScope = 'third_party' | 'all';

export interface RetagRow {
  id: string; user_id: string; content_type: string; authorship: string | null;
  content?: string | null; metadata: unknown; trust_class: string | null;
}
export interface RetagChange { id: string; userId: string; contentType: string; from: TrustClass; to: TrustClass }

/** The changes the rules ask for. Pure. A row with no class was never read and is left for ingest. */
export function planRetag(rows: RetagRow[], scope: RetagScope = 'third_party'): RetagChange[] {
  const changes: RetagChange[] = [];
  for (const r of rows) {
    if (!r.trust_class) continue;
    if (scope === 'third_party' && r.trust_class !== 'third_party') continue;
    const to = trustForRow(r);
    if (to !== r.trust_class) changes.push({ id: r.id, userId: r.user_id, contentType: r.content_type, from: r.trust_class as TrustClass, to });
  }
  return changes;
}

/** "google_docs: third_party -> own_material" -> how many. Counts only. */
export function summariseRetag(changes: RetagChange[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of changes) {
    const k = `${c.contentType}: ${c.from} -> ${c.to}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export interface RetagOptions {
  db?: Db; apply?: boolean; scope?: RetagScope;
  /** One person only. Must be a real id: an empty value is refused, never read as "everyone" (review R6). */
  userId?: string;
  /**
   * Called with the full planned change list after everything is read and BEFORE the first write
   * (review R4). The caller saves it, so a run that fails part-way can still be undone: undo only
   * touches rows holding the class this run set, so a planned list is safe to undo from.
   */
  beforeWrite?: (planned: RetagChange[]) => void | Promise<void>;
}
export interface RetagReport {
  scope: RetagScope; applied: boolean; scanned: number; changes: RetagChange[]; written: number;
  /** Rows that had already changed class since they were read, and so were left alone. */
  skipped: number; summary: Record<string, number>;
}

/**
 * Read, plan, and (only with apply) write. Everything is read before anything
 * is written, so paging never skips a row. Each write names the class the row
 * was read with, so a row re-filed by something else in between is left alone.
 */
export async function retagTrustClasses(options: RetagOptions = {}): Promise<RetagReport> {
  const db = options.db ?? supabase;
  const scope = options.scope ?? 'third_party';
  if (scope !== 'third_party' && scope !== 'all') throw new Error('retag: scope is third_party or all');
  if (options.userId !== undefined && !UUID.test(options.userId)) throw new Error('retag: userId was given but is not a person\'s id; refusing to run for everyone');
  const rows = await selectAll<RetagRow>((from, to) => {
    let q = db.from(Tables.RAW_CONTENT).select('id,user_id,content_type,authorship,metadata,trust_class').not('trust_class', 'is', null);
    if (scope === 'third_party') q = q.eq('trust_class', 'third_party');
    if (options.userId) q = q.eq('user_id', options.userId);
    return q.order('id').range(from, to);
  }, 2_000_000);

  // The text is needed for one thing only: mail stored before the sender was kept in metadata
  // (a machine's mail is recognised by its From line).
  const needsText = rows.filter((r) => r.content_type === 'gmail' && typeof (r.metadata as { from?: unknown } | null)?.from !== 'string');
  const text = new Map<string, string | null>();
  for (const part of chunks(needsText.map((r) => r.id))) {
    const { data, error } = await db.from(Tables.RAW_CONTENT).select('id,content').in('id', part);
    if (error) throw new Error(`retag: could not read mail text (${error.message})`);
    for (const r of (data ?? []) as Array<{ id: string; content: string | null }>) text.set(r.id, r.content);
  }

  const changes = planRetag(rows.map((r) => ({ ...r, content: text.get(r.id) ?? null })), scope);
  const report: RetagReport = { scope, applied: false, scanned: rows.length, changes, written: 0, skipped: 0, summary: summariseRetag(changes) };
  if (!options.apply) return report;

  // The list is in the caller's hands before a single row changes.
  await options.beforeWrite?.(changes);
  report.written = await writeClasses(db, changes.map((c) => ({ id: c.id, expect: c.from, set: c.to })));
  report.skipped = changes.length - report.written;
  report.applied = true;
  return report;
}

/** Put back exactly what a run changed, from its change list: only rows still holding the class that run set. */
export async function undoRetag(changes: RetagChange[], db: Db = supabase): Promise<number> {
  return writeClasses(db, changes.map((c) => ({ id: c.id, expect: c.to, set: c.from })));
}

async function writeClasses(db: Db, writes: Array<{ id: string; expect: TrustClass; set: TrustClass }>): Promise<number> {
  const groups = new Map<string, { expect: TrustClass; set: TrustClass; ids: string[] }>();
  for (const w of writes) {
    const k = `${w.expect}>${w.set}`;
    if (!groups.has(k)) groups.set(k, { expect: w.expect, set: w.set, ids: [] });
    groups.get(k)!.ids.push(w.id);
  }
  let written = 0;
  for (const g of groups.values()) {
    for (let i = 0; i < g.ids.length; i += STAMP_CHUNK) {
      const { data, error } = await db.from(Tables.RAW_CONTENT).update({ trust_class: g.set })
        .in('id', g.ids.slice(i, i + STAMP_CHUNK)).eq('trust_class', g.expect).select('id');
      if (error) {
        const hint = /check|constraint/i.test(error.message) ? ' Has migration 162 (own_material) been applied?' : '';
        throw new Error(`retag: could not write ${g.expect} -> ${g.set} after ${written} rows (${error.message}).${hint}`);
      }
      written += ((data as unknown[] | null) ?? []).length;
    }
  }
  return written;
}
