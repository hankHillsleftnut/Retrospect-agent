/**
 * Reads the evidence for one person from what the brain already stores. No new table.
 *
 * Whose words an item is comes from its trust class (src/brain/trust.ts), never from its text.
 * Guesses live in the existing hypotheses table under the framework name 'story', so "forget this",
 * a yes, a no and expiry all keep working the way they do today.
 */
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { trustForRow, type TrustClass } from '../brain/trust';
import type { Evidence, PastCall, PastGuess, Person, Who } from './evidence';
import type { Guess } from './read-person';

export const STORY_FRAMEWORK = 'story';
export const DAYS_BACK = 180;

/**
 * Synced items are read by the day they happened: a whole calendar can arrive in one afternoon, and holds future events too.
 * Rows read per kind of item. Their own words get the most room; a busy calendar can't crowd them out.
 */
const LIMITS: Array<{ types: string[]; limit: number; by: 'created_at' | 'content_date' }> = [
  { types: ['journal_entry', 'voice_journal', 'voice_recording', 'text_entry', 'video_entry', 'conversation', 'onboarding_answer', 'note', 'manual_journal'], limit: 120, by: 'created_at' },
  { types: ['calendar', 'google_calendar'], limit: 120, by: 'content_date' },
  { types: ['shared_link', 'link', 'reference', 'twitter_bookmarks'], limit: 30, by: 'created_at' },
  // A Takeout import dates a watch by created_at and leaves content_date empty.
  { types: ['youtube'], limit: 40, by: 'created_at' },
  { types: ['spotify', 'apple_music', 'netflix', 'x', 'reddit'], limit: 60, by: 'content_date' },
  { types: ['healthkit'], limit: 40, by: 'content_date' },
  { types: ['google_docs'], limit: 20, by: 'content_date' },
  { types: ['chatgpt', 'claude', 'grok'], limit: 40, by: 'content_date' },
];

const SOURCE: Record<string, string> = {
  calendar: 'calendar', google_calendar: 'calendar', healthkit: 'health', youtube: 'watched', netflix: 'watched', spotify: 'listened', apple_music: 'listened', x: 'X', reddit: 'Reddit',
  shared_link: 'saved', link: 'saved', reference: 'saved', twitter_bookmarks: 'saved', google_docs: 'docs', chatgpt: 'chat', claude: 'chat', grok: 'chat', conversation: 'session',
};

/** Null when the item may not be used as evidence at all. */
export function whoFor(trust: TrustClass, contentType: string, metadata: Record<string, unknown> | null = null): Who | null {
  // A post someone liked or saved is a stranger's words: it can say what caught their eye, never what they did.
  if (contentType === 'x' || contentType === 'reddit') {
    if (trust === 'third_party' || trust === 'automated') return null;
    const how = String(metadata?.relationship ?? '');
    return ['authored', 'submitted', 'commented'].includes(how) ? 'did' : ['liked', 'bookmarked', 'saved'].includes(how) ? 'saved' : null;
  }
  // The YouTube API gives a liked video its upload date, not the day they liked it. Only a dated watch counts.
  if (contentType === 'youtube' && metadata?.relationship !== 'watched') return null;
  if (trust === 'own_words') return 'said';
  if (trust === 'record') return 'did';
  if (trust === 'reference') return 'saved';
  // Their side of a chat with an assistant shows what they asked about. Their other files are too often pasted from elsewhere.
  if (trust === 'own_material' && ['chatgpt', 'claude', 'grok'].includes(contentType)) return 'did';
  return null;
}

type Row = { id: string; content: string | null; content_type: string; content_date: string | null; created_at: string; authorship: string | null; metadata: Record<string, unknown> | null };

export function toEvidence(r: Row): Evidence | null {
  const who = whoFor(trustForRow(r), r.content_type, r.metadata);
  const text = (r.content ?? '').replace(/\s+/g, ' ').trim();
  if (!who || !text) return null;
  if (SOURCE[r.content_type] === 'calendar' && /My response: declined/i.test(text)) return null;
  const url = typeof r.metadata?.url === 'string' ? r.metadata.url : null;
  return { id: r.id, date: (r.content_date ?? r.created_at).slice(0, 10), source: SOURCE[r.content_type] ?? 'journal', who, text, url };
}

/**
 * Pure: leaves out what sits on somebody else's calendar. A calendar whose id is an email address belongs to that
 * person; theirs is the one that matches their account, or the only one. An invitation they accepted still counts.
 */
export function onlyTheirCalendars<T extends Pick<Row, 'content' | 'content_type' | 'metadata'>>(rows: T[], email: string | null): T[] {
  const idOf = (r: T) => (SOURCE[r.content_type] === 'calendar' && typeof r.metadata?.calendar_id === 'string' ? r.metadata.calendar_id.toLowerCase() : '');
  const personal = (id: string) => id.includes('@') && !id.endsWith('calendar.google.com');
  const people = new Set(rows.map(idOf).filter(personal));
  return rows.filter((r) => !personal(idOf(r)) || people.size === 1 || idOf(r) === email?.toLowerCase() || /My response: accepted/i.test(r.content ?? ''));
}

/** True when every one of these entries still exists for this person: nothing forgotten may be spoken or kept. */
export async function stillThere(userId: string, ids: string[], db: typeof supabase = supabase): Promise<boolean> {
  const all = [...new Set(ids)];
  if (!all.length) return true;
  const { data, error } = await db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId).in('id', all);
  if (error) throw new Error(`story entries: ${error.message}`);
  return (data ?? []).length === all.length;
}

/** The ids of every entry a call stands on, kept beside its words so that forgetting one takes the words along. */
type Outline = { planner?: string; about?: string; step?: string | null; from?: string[] } | null;
type Support = { kind: string; id: string; of?: number };

export async function gatherPerson(userId: string, options: { now?: Date; tone?: string | null; db?: typeof supabase } = {}): Promise<Person> {
  const now = options.now ?? new Date(), db = options.db ?? supabase;
  const since = new Date(now.getTime() - DAYS_BACK * 864e5).toISOString();
  const read = async ({ types, limit, by }: (typeof LIMITS)[number]): Promise<Row[]> => {
    const { data, error } = await db.from(Tables.RAW_CONTENT).select('id,content,content_type,content_date,created_at,authorship,metadata')
      .eq('user_id', userId).in('content_type', types).gte(by, since).lte(by, now.toISOString()).order(by, { ascending: false }).limit(limit);
    if (error) throw new Error(`story evidence: ${error.message}`);
    return (data ?? []) as Row[];
  };
  const [rows, past, before, noes, account] = await Promise.all([
    Promise.all(LIMITS.map((l) => read(l))),
    db.from('hypotheses').select('question,status,supports').eq('user_id', userId).eq('framework', STORY_FRAMEWORK).order('created_at', { ascending: false }).limit(60),
    db.from(Tables.PODCAST_EPISODES).select('created_at,outline').eq('user_id', userId).order('created_at', { ascending: false }).limit(12),
    // A no is final wherever it was said, so every refused question is read, with no limit.
    db.from('hypotheses').select('question,supports').eq('user_id', userId).eq('status', 'declined'),
    db.from(Tables.USERS).select('email').eq('id', userId).maybeSingle(),
  ]);
  if (past.error) throw new Error(`story guesses: ${past.error.message}`);
  if (before.error) throw new Error(`story calls: ${before.error.message}`);
  if (noes.error) throw new Error(`story refusals: ${noes.error.message}`);
  const told = ((before.data ?? []) as Array<{ created_at: string; outline: Outline }>).filter((e) => e.outline?.planner === 'story' && e.outline.about);
  const known = new Set<string>();
  const from = [...new Set(told.flatMap((e) => e.outline!.from ?? []))];
  if (from.length) {
    const { data, error } = await db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId).in('id', from);
    if (error) throw new Error(`story entries: ${error.message}`);
    for (const r of (data ?? []) as Array<{ id: string }>) known.add(r.id);
  }
  // A call that stood on something they have since forgotten is forgotten with it.
  const calls = told.filter((e) => e.outline!.from?.length && e.outline!.from.every((id) => known.has(id)))
    .map((e): PastCall => ({ date: new Date(e.created_at).toISOString().slice(0, 10), about: e.outline!.about!, step: e.outline!.step ?? null }));
  const guesses = ((past.data ?? []) as Array<{ question: string; status: string; supports: Support[] }>).filter((g) => whole(g.supports)).map((g): PastGuess => ({
    text: g.question, reaction: g.status === 'confirmed' ? 'confirmed' : g.status === 'declined' ? 'declined' : 'ignored',
  }));
  return { asOf: now.toISOString().slice(0, 10), wantsToBeSpokenTo: options.tone ?? null, refused: ((noes.data ?? []) as Array<{ question: string; supports: Support[] }>).filter((g) => whole(g.supports)).map((g) => g.question),
    evidence: onlyTheirCalendars(rows.flat(), (account.data as { email?: string | null } | null)?.email ?? null).map(toEvidence).filter((e): e is Evidence => !!e), guesses, calls };
}

/** Pure: false once any entry behind a guess was forgotten. Each support carries how many there were at the start. */
export const whole = (supports: Support[] | null): boolean => (supports ?? []).every((s) => s.of === undefined || s.of === supports!.length);

/** Remembers the guess that was asked, so a yes or no next week has something to land on. */
export async function rememberGuess(userId: string, guess: Guess, db: typeof supabase = supabase, now = new Date()): Promise<string> {
  const ids = [...new Set(guess.supports.map((s) => s.id))];
  if (!(await stillThere(userId, ids, db))) throw new Error('remember the guess: an entry behind it is gone');
  const { data, error } = await db.from('hypotheses').insert({
    user_id: userId, framework: STORY_FRAMEWORK, domain_id: null, question: guess.question, rationale: null,
    supports: ids.map((id): Support => ({ kind: 'raw_content', id, of: ids.length })),
    status: 'offered', offered_count: 1, last_offered_at: now.toISOString(), model_version: config.anthropic.writerModel,
  }).select('id').single();
  if (error) throw new Error(`remember the guess: ${error.message}`);
  return (data as { id: string }).id;
}
