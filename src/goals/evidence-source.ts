/**
 * Where a piece of goal evidence came from (SHA-108, F391 "Suggest, you confirm").
 *
 * Every fact rests on evidence rows (`assertion_evidence`), and each of those names the item it was read
 * from (`raw_content_id`). That item decides what the fact may do in anything about goals:
 *
 *   told      at least one item that SUPPORTS it was said or typed to Retrospect (brain/trust.ts,
 *             saidToRetro: own words, and not through a connector)   -> may be a goal, may back a "want"
 *   not told  its support is mail (sent mail included), a document, calendar or any other record
 *                                                                    -> background, or a SUGGESTED goal
 *   unknown   no supporting item can be found                        -> treated as not told (fails closed),
 *                                                                       and too little to suggest from
 *
 * The trust class alone is not enough: sent mail and a person's own Google Doc are `own_words`, which is
 * how a sentence in an email became a `stated_goal` fact, then a goal row (bridge Feed B), then a line the
 * goal read quoted as "You said" (review of PR #176, flag 4).
 *
 * Used by the goal read, its re-check and the bridge, so the three can never disagree. Reads only; a
 * failed read throws through `fail` with a code, never a person's words.
 */
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks, selectAll } from '../db/paged';
import { guessSource, saidToRetro, type GuessSource } from '../brain/trust';

export interface ItemStanding { told: boolean; contentType: string }
export interface EvidenceRow { id: string; assertion_id: string; raw_content_id: string | null; evidence_role: string; excerpt: string | null; created_at: string; told: boolean; /** The content type of the item it was read from; null when the item is unknown. */ contentType: string | null }
export interface FactStanding {
  /** Said or typed to Retrospect: at least one supporting item is. */
  told: boolean;
  /** For a fact that was not told: where its first supporting item came from. Null when nothing is known. */
  guess: (GuessSource & { rawContentId: string }) | null;
  evidence: EvidenceRow[];
}

type Fail = (code: string) => Error;
const plain: Fail = (code) => new Error(code);
type Db = typeof supabase;

async function paged<T>(what: string, fail: Fail, q: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>): Promise<T[]> {
  return selectAll<T>(async (from, to) => { const r = await q(from, to); return r.error ? { data: null, error: { message: `db_${what}_${r.error.code ?? 'error'}` } } : r; })
    .catch((e: Error) => { throw fail(e.message.startsWith('db_') ? e.message : `db_${what}_error`); });
}

/** Each item's standing, by id. An id that is not this person's, or is gone, is simply absent. */
export async function itemStandings(userId: string, rawIds: string[], db: Db = supabase, fail: Fail = plain): Promise<Map<string, ItemStanding>> {
  const out = new Map<string, ItemStanding>();
  for (const part of chunks([...new Set(rawIds)])) {
    const rows = await paged<{ id: string; content_type: string; authorship: string | null; metadata: unknown }>('sources', fail, (a, b) =>
      db.from(Tables.RAW_CONTENT).select('id,content_type,authorship,metadata').eq('user_id', userId).in('id', part).order('id').range(a, b));
    for (const r of rows) out.set(r.id, { told: saidToRetro(r), contentType: r.content_type });
  }
  return out;
}

/** The evidence rows of these facts, each marked told or not, oldest first. */
export async function evidenceRows(userId: string, factIds: string[], db: Db = supabase, fail: Fail = plain): Promise<EvidenceRow[]> {
  const rows: EvidenceRow[] = [];
  for (const part of chunks([...new Set(factIds)])) {
    rows.push(...await paged<EvidenceRow>('excerpts', fail, (a, b) =>
      db.from(Tables.ASSERTION_EVIDENCE).select('id,assertion_id,raw_content_id,evidence_role,excerpt,created_at').eq('user_id', userId).in('assertion_id', part).order('created_at').order('id').range(a, b)));
  }
  const items = await itemStandings(userId, rows.map((r) => r.raw_content_id).filter((id): id is string => Boolean(id)), db, fail);
  for (const r of rows) {
    const item = r.raw_content_id ? items.get(r.raw_content_id) : undefined;
    r.told = item?.told === true;
    r.contentType = item?.contentType ?? null;
  }
  return rows;
}

/** One standing per fact id asked for; a fact with no evidence row at all is "not told, nothing known". */
export async function factStandings(userId: string, factIds: string[], db: Db = supabase, fail: Fail = plain): Promise<Map<string, FactStanding>> {
  const out = new Map<string, FactStanding>(factIds.map((id) => [id, { told: false, guess: null, evidence: [] }]));
  for (const r of await evidenceRows(userId, factIds, db, fail)) {
    const s = out.get(r.assertion_id);
    if (!s) continue;
    s.evidence.push(r);
    if (r.evidence_role !== 'supports') continue;
    if (r.told) s.told = true;
    if (!r.told && !s.guess && r.contentType && r.raw_content_id) s.guess = { ...guessSource(r.contentType), rawContentId: r.raw_content_id };
  }
  for (const s of out.values()) if (s.told) s.guess = null;
  return out;
}

/** "The table is not there": migration 168 is not applied yet. */
const NOT_THERE = new Set(['42P01', 'PGRST205']);
export const tableMissing = (error: { code?: string } | null | undefined): boolean => Boolean(error?.code && NOT_THERE.has(error.code));

export interface SuggestionRow { id: string; origin_key: string; status: string; goal_id: string | null; assertion_id: string | null }

/**
 * The person's goal suggestions by origin key. `null` means the table is not there yet (migration 168):
 * nothing can have been suggested or accepted. Any other failure throws.
 */
export async function loadSuggestions(userId: string, db: Db = supabase, fail: Fail = plain): Promise<Map<string, SuggestionRow> | null> {
  const probe = await db.from(Tables.GOAL_SUGGESTIONS).select('id').eq('user_id', userId).limit(1);
  if (tableMissing(probe.error)) return null;
  if (probe.error) throw fail(`db_suggestions_${probe.error.code ?? 'error'}`);
  const rows = await paged<SuggestionRow>('suggestions', fail, (a, b) =>
    db.from(Tables.GOAL_SUGGESTIONS).select('id,origin_key,status,goal_id,assertion_id').eq('user_id', userId).order('id').range(a, b));
  return new Map(rows.map((r) => [r.origin_key, r]));
}

/** The facts whose suggested goal the person said yes to: their yes is what makes it a goal. */
export async function acceptedFactIds(userId: string, db: Db = supabase, fail: Fail = plain): Promise<Set<string>> {
  const all = await loadSuggestions(userId, db, fail);
  return new Set([...(all?.values() ?? [])].filter((s) => s.status === 'accepted' && s.assertion_id).map((s) => s.assertion_id!));
}

/**
 * Of these facts, the ones that are the person's own to be told back as "what you said you want": told to
 * Retrospect, or a suggestion they said yes to. The rest (`guesses`) came from a connector and may only be
 * suggested. Every reader that presents stated goals as the person's (the portrait's current goals, which
 * the app's onboarding reads as `active_goals`; the episode's "said against did") goes through this, so a
 * line in an email is never handed on as their goal. A failed read throws: nothing is passed on unvetted.
 */
export async function splitTold<T extends { id: string }>(userId: string, facts: T[], db: Db = supabase): Promise<{ told: T[]; guesses: T[] }> {
  if (!facts.length) return { told: [], guesses: [] };
  const standing = await factStandings(userId, facts.map((f) => f.id), db);
  const accepted = facts.some((f) => !standing.get(f.id)?.told) ? await acceptedFactIds(userId, db) : new Set<string>();
  const told = facts.filter((f) => standing.get(f.id)?.told === true || accepted.has(f.id));
  const kept = new Set(told.map((f) => f.id));
  return { told, guesses: facts.filter((f) => !kept.has(f.id)) };
}
