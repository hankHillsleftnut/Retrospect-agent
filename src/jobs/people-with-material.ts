/**
 * Who has new material: every person, not the first 1,000 rows (performance
 * audit C2, B201).
 *
 * The crons used to read `select user_id from raw_content where created_at >=
 * since` and dedupe in the service. PostgREST answers at most 1,000 rows, so
 * one person's Gmail backfill filled the answer and everyone outside those
 * rows got no daily ingest and no weekly episode, with no error anywhere.
 *
 * people_with_material_since (migration 166) answers DISTINCT people in id
 * order; this pages through them by "after the last id" until a short page.
 * Without the function (code deployed before the SQL) it pages the rows
 * themselves, which is slower but still complete up to ROW_FALLBACK_MAX.
 */
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { PAGE, selectAll } from '../db/paged';

/** PostgREST "no such function" / Postgres undefined_function: migration 166 is not applied. */
const NO_FUNCTION = new Set(['PGRST202', '42883']);
/** The fallback's ceiling in rows: 200 requests. Past it the answer is cut and that is logged. */
const ROW_FALLBACK_MAX = 200_000;
/** A stop for a paging bug, far above any real count: 1,000 pages of people. */
const MAX_PAGES = 1000;

export interface PeopleOptions {
  /** Only this kind of material (e.g. 'onboarding_profile'). */
  contentType?: string;
  /** Only material created before this moment. */
  before?: string;
  db?: typeof supabase;
  pageSize?: number;
  warn?: (line: string) => void;
}

/** Throws when the database cannot be read: a caller must not mistake that for "nobody". */
export async function peopleWithMaterialSince(since: string, options: PeopleOptions = {}): Promise<string[]> {
  const db = options.db ?? supabase;
  const pageSize = Math.min(options.pageSize ?? PAGE, PAGE);
  const warn = options.warn ?? ((line: string) => console.warn(line));
  const people: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error }: { data: unknown; error: { code?: string } | null } = await db.rpc('people_with_material_since', {
      p_since: since, p_after: after, p_limit: pageSize, p_content_type: options.contentType ?? null, p_before: options.before ?? null,
    });
    if (error) {
      if (page === 0 && NO_FUNCTION.has(String(error.code ?? ''))) {
        warn('[people-with-material] people_with_material_since is missing (migration 166 not applied); paging rows instead');
        return fromRows(since, options, db, warn);
      }
      throw new Error(`people_with_material_since failed code=${error.code ?? 'unknown'}`);
    }
    const ids: string[] = ((data ?? []) as Array<{ user_id: string }>).map((r) => r.user_id);
    people.push(...ids);
    if (ids.length < pageSize) return people;
    after = ids[ids.length - 1]!;
  }
  warn(`[people-with-material] stopped after ${MAX_PAGES} pages; ${people.length} people so far`);
  return people;
}

async function fromRows(since: string, options: PeopleOptions, db: typeof supabase, warn: (line: string) => void): Promise<string[]> {
  const rows = await selectAll<{ user_id: string | null }>((from, to) => {
    let q = db.from(Tables.RAW_CONTENT).select('user_id').gte('created_at', since).order('id').range(from, to);
    if (options.before) q = q.lt('created_at', options.before);
    return options.contentType ? q.eq('content_type', options.contentType) : q;
  }, ROW_FALLBACK_MAX);
  if (rows.length >= ROW_FALLBACK_MAX) warn(`[people-with-material] more than ${ROW_FALLBACK_MAX} rows in the window; some people may be missing until migration 166 is applied`);
  return [...new Set(rows.map((r) => r.user_id).filter((id): id is string => typeof id === 'string'))];
}
