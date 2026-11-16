/**
 * A journal thread's earlier turns, for the reply (BR1; app repo migration 041,
 * `journal_messages`, read through its `thread_context` function).
 *
 * The hard line (migration 150): Retro's own words are never facts about the
 * person. So a thread turn is one of two things, and they never mix:
 *   - the person's turn: their words (from raw_content). It may appear in the
 *     history AND be numbered as context a sentence can cite (`entry:<raw_content id>`; a turn without one is never cited).
 *   - Retro's turn: shown in the history as "YOU:" so the reply knows what it
 *     already said, and NEVER numbered as context, never passed to the guard as
 *     evidence, never counted as the person's words.
 *
 * Pure: the budget is fixed and lives here (design note threads-14nov.md §6).
 */

/** `entryId`: a person's turn's raw_content id (app 041's thread_context). Cited by it, so forgetting the entry finds the reply (review H1). */
export interface ThreadTurn { id: string; position: number; role: 'person' | 'retro'; text: string; at: string; entryId?: string }

export const THREAD_BUDGET = {
  /** Newest turns first until this many characters (about 3,000 tokens). */
  totalChars: 12_000,
  /** Any one turn is clipped to this. */
  turnChars: 2_000,
  /** The new message itself is clipped to this. */
  newMessageChars: 6_000,
} as const;

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * Newest turns first until the budget, with the oldest turn it was given always kept
 * (it sits at the start of the prompt, where models read best). Returned oldest first.
 *
 * That oldest turn is the thread's opening only while the whole thread fits in what
 * `thread_context` (app 041) returns: it answers the newest `p_limit` turns, so in a longer
 * thread the opening is already gone. The caller (converse) then sets `truncated`, since the
 * cut happened in SQL where this function can't see it (PR #172 review).
 */
export function threadHistory(turns: ThreadTurn[], budget: { totalChars: number; turnChars: number } = THREAD_BUDGET): { turns: ThreadTurn[]; truncated: boolean } {
  const ordered = [...turns].sort((a, b) => a.position - b.position).map((t) => ({ ...t, text: clip(t.text, budget.turnChars) }));
  if (ordered.length === 0) return { turns: [], truncated: false };
  const first = ordered[0]!;
  let used = first.text.length;
  const kept: ThreadTurn[] = [];
  for (let i = ordered.length - 1; i >= 1; i -= 1) {
    const t = ordered[i]!;
    if (used + t.text.length > budget.totalChars) break;
    used += t.text.length;
    kept.unshift(t);
  }
  const clipped = turns.some((t) => t.text.length > budget.turnChars);
  return { turns: [first, ...kept], truncated: kept.length < ordered.length - 1 || clipped };
}

/** Rows from `thread_context`, checked for shape; anything else is dropped. */
export function parseThreadTurns(raw: unknown): ThreadTurn[] | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { turns?: unknown; outcome?: unknown };
  if (r.outcome === 'not_found') return [];
  if (!Array.isArray(r.turns)) return null;
  const out: ThreadTurn[] = [];
  for (const t of r.turns) {
    const x = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
    if (typeof x.id !== 'string' || typeof x.text !== 'string' || (x.role !== 'person' && x.role !== 'retro')) continue;
    const position = typeof x.position === 'number' ? x.position : Number(x.position);
    if (!Number.isFinite(position)) continue;
    out.push({ id: x.id, position, role: x.role, text: x.text, at: typeof x.at === 'string' ? x.at : '', ...(x.role === 'person' && typeof x.entry_id === 'string' ? { entryId: x.entry_id } : {}) });
  }
  return out;
}
