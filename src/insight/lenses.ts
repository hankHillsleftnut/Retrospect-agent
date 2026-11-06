/**
 * The closed list of lenses a thread may be read through (BR.insight).
 *
 * A lens is a place to look, never a label to hand back: no output says "your
 * value is X". Value and narrative codes are too unreliable to put on a person
 * (pipeline/state/brain-insight-research-6nov.md), but they are good at telling
 * a reader what kind of connection is worth noticing.
 *
 * Kept apart from hypotheses/validate.ts's FRAMEWORKS on purpose: that list is
 * printed into the live proposer's prompt, so adding here changes nothing live.
 */

export const LENSES = {
  values: { name: 'What seems to matter', cite: 'Schwartz 2012; Hayes, values in ACT', looks: 'something they protect or move toward that shows up under different topics, in what they chose, refused or gave time to' },
  needs: { name: 'What feeds them', cite: 'Deci & Ryan, self-determination theory', looks: 'what leaves them with more or less room to choose, to get good at something, or to be close to people, across different parts of life' },
  story: { name: 'How the story moved', cite: 'McAdams & McLean 2013; McLean et al. 2020', looks: 'one subject told differently over time: what it meant then, what it seems to mean now' },
  concordance: { name: 'Their goal and their words', cite: 'Sheldon & Elliot 1999; Sezer et al. 2024', looks: 'whether a thing they said they were going for sounds, in their words, like theirs or like something they feel they ought to do' },
} as const;

export type LensId = keyof typeof LENSES;

/** Every thread is stored in `hypotheses` under this prefix, which no other proposer uses. */
export const THREAD_PREFIX = 'thread.';
export const isThread = (framework: string): boolean => framework.startsWith(THREAD_PREFIX);
export const lensName = (framework: string): string | null =>
  LENSES[framework.slice(THREAD_PREFIX.length) as LensId]?.name ?? null;
