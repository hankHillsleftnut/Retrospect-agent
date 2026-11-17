/**
 * The first episode stands on what the person just told us (F347, B57).
 *
 * The founder's first episode (16 Nov 2026) opened: "Let's start with
 * something that keeps showing up in your life. Building channel." The plan had
 * been made from the only things on record minutes after sign-up: promoter
 * patterns counted out of a freshly synced inbox, under the promoter's machine
 * labels ("building — channel"), and low-confidence guesses. The five answers
 * he had just spoken were not in it at all.
 *
 * Now: for a first episode, the plan's spine is their own answers, in their
 * own words, each with the question it answered. Patterns are left out
 * entirely (a pattern needs weeks of someone's life, not an afternoon of
 * mail), and so is anything the brain is only guessing at. If they answered
 * nothing, the ordinary plan is used.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import type { EpisodePlan, PlanItem } from '../planner/plan';

export interface OwnAnswer {
  /** The onboarding question's key (backend src/onboarding/profile.ts), or 'profile:<n>' when read from the composed profile. */
  key: string;
  /** What they were asked, as a person would say it. */
  asked: string;
  /** Their words, as given. */
  said: string;
  /** The raw_content row it came from. */
  sourceId: string;
}

/**
 * What each onboarding question asked, in plain words, by key. The backend
 * owns the keys and the exact lines; this is only so the writer knows what an
 * answer was an answer TO. An unknown key still reaches the writer, as
 * something they said about themselves.
 */
export const ONBOARDING_ASKED: Readonly<Record<string, string>> = {
  'name.place': 'what to call them, and where they are based',
  'working.on': 'what they are working on right now, and how it is going',
  'on.your.mind': 'what has been taking up most of their head lately',
  'care.most': 'what they care about most',
  struggle: 'one thing they are struggling with these days',
  'this.week': 'one thing they want to go well this week',
  'year.from.now': 'what their life looks like a year from now if things go well',
  'keep.meaning': 'one thing they keep meaning to change, and what has got in the way',
  yesterday: 'what yesterday was like',
  people: 'who they would call if something went wrong, and who they wish they saw more',
  'high.low': 'a high point and a low point from the last few months',
  'how.straight': 'how they like to be spoken to',
  'reading.watching': 'what they have been reading, watching or learning lately',
};

/**
 * The order the first episode takes them in: the work and what is on their
 * mind first, where they live last (F337's five, then this week, then any
 * older questions).
 */
export const FIRST_EPISODE_ORDER = ['working.on', 'on.your.mind', 'struggle', 'care.most', 'this.week', 'year.from.now', 'keep.meaning', 'people', 'yesterday', 'high.low', 'reading.watching', 'name.place'];
/** Asked for how to talk to them, not something to say back. */
const NOT_SPOKEN = new Set(['how.straight']);
/** The most of one answer the writer is shown. */
export const OWN_ANSWER_CHARS = 1_200;
/** Sections of their own words in one first episode. */
export const FIRST_EPISODE_ANSWERS = 5;
/** Other things the brain is sure of that may follow their answers. */
export const FIRST_EPISODE_EXTRAS = 2;

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n).replace(/\s+\S*$/, '')}…`);
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Pure: the latest spoken answer per question from their onboarding_answer rows (newest first). */
export function ownAnswersFromRows(rows: Array<{ id: string; content: string | null; metadata: unknown }>): OwnAnswer[] {
  const seen = new Set<string>();
  const out: OwnAnswer[] = [];
  for (const r of rows) {
    const m = (r.metadata ?? {}) as { questionKey?: unknown; given?: unknown };
    const key = typeof m.questionKey === 'string' ? m.questionKey : null;
    if (!key || seen.has(key)) continue;
    // The newest row per key decides: a later "skipped" takes the earlier words back.
    seen.add(key);
    const said = tidy(r.content ?? '');
    if (m.given === 'skipped' || !said || NOT_SPOKEN.has(key)) continue;
    out.push({ key, asked: ONBOARDING_ASKED[key] ?? 'something about themselves', said, sourceId: r.id });
  }
  return out;
}

/**
 * Pure: answers out of the composed profile (blocks of "question line, then
 * the answer", a blank line apart). Used only when no answer rows are found.
 */
export function ownAnswersFromProfile(profile: { id: string; content: string | null } | null): OwnAnswer[] {
  if (!profile?.content) return [];
  return profile.content.split(/\n\s*\n/).flatMap((block, i) => {
    const [first, ...rest] = block.trim().split('\n');
    const said = tidy(rest.join(' '));
    const asked = tidy(first ?? '').replace(/[?:.]+$/, '');
    return said && asked ? [{ key: `profile:${i}`, asked: `"${asked}"`, said, sourceId: profile.id }] : [];
  });
}

/** Their answers, as stored: answer rows first, the composed profile as the fallback. */
export async function loadOwnAnswers(userId: string, db: typeof supabase = supabase): Promise<OwnAnswer[]> {
  const { data, error } = await db.from(Tables.RAW_CONTENT).select('id,content,metadata')
    .eq('user_id', userId).eq('content_type', 'onboarding_answer').order('created_at', { ascending: false }).limit(200);
  if (error) throw new Error(`could not read onboarding answers code=${error.code ?? 'unknown'}`);
  const fromRows = ownAnswersFromRows((data ?? []) as Array<{ id: string; content: string | null; metadata: unknown }>);
  if (fromRows.length > 0) return fromRows;
  const { data: profile } = await db.from(Tables.RAW_CONTENT).select('id,content')
    .eq('user_id', userId).eq('content_type', 'onboarding_profile').order('created_at', { ascending: false }).limit(1).maybeSingle();
  return ownAnswersFromProfile((profile ?? null) as { id: string; content: string | null } | null);
}

/** One answer as a plan item: stated, since they said it themselves. Pure. */
export function ownWordsItem(a: OwnAnswer): PlanItem {
  return { id: `said:${a.key.replace(/[^a-z0-9]+/gi, '-')}`, kind: 'own_words', register: 'stated', facts: { asked: a.asked, said: clip(a.said, OWN_ANSWER_CHARS) }, evidence: [a.sourceId] };
}

/**
 * The first episode's plan. Pure.
 *
 * Their answers lead, in FIRST_EPISODE_ORDER. After them, at most
 * FIRST_EPISODE_EXTRAS things from the ordinary plan that the brain may state
 * plainly and that are not patterns. Nothing is asked "why" and no hypothesis
 * is offered: on day one there is nothing to rest either on. With no answers,
 * the ordinary plan is returned untouched.
 */
export function firstEpisodePlan(base: EpisodePlan, answers: OwnAnswer[]): EpisodePlan {
  if (answers.length === 0) return base;
  const place = (k: string) => { const i = FIRST_EPISODE_ORDER.indexOf(k); return i === -1 ? FIRST_EPISODE_ORDER.length : i; };
  const own = [...answers].sort((a, b) => place(a.key) - place(b.key)).slice(0, FIRST_EPISODE_ANSWERS).map(ownWordsItem);
  const extras = base.items.filter((i) => i.kind !== 'pattern' && i.register === 'stated').slice(0, FIRST_EPISODE_EXTRAS);
  const kept = new Set(extras.map((i) => i.id));
  return {
    spine: own[0]!,
    items: [...own, ...extras],
    reflection: null,
    hypothesis: null,
    withheld: [...base.withheld, ...base.items.filter((i) => !kept.has(i.id)).map((i) => ({ id: i.id, why: 'first episode: their own answers come first' }))],
    silent: base.silent,
  };
}
