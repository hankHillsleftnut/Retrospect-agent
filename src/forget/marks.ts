/**
 * BR.forget-mark: a forgotten entry is MARKED in the understanding document, not rewritten.
 *
 * forget_entry (migration 159, step 6c) appends a document version carrying
 * `forgotten: [{ at, reason, claims }]`, the one-line words of what the forget
 * deleted. Readers drop the lines that rest on a claim through `redactForgotten`
 * (pure, no model). Cook 0 is shown the claims so a paraphrase can leave the prose.
 *
 * The You tab's portrait (portrait-read.ts) and the facts-built slots are rebuilt from live
 * facts, which forget deletes: nothing to change there. patchDocument and completeDocument
 * spread the existing document, so `forgotten` survives both (tests/forget-mark.test.ts).
 */
import type { UserUnderstandingDocument } from '../types';

export const FORGOTTEN_REASON = "the person deleted this; don't use it or bring it up";
/** A claim shorter than this never matches ("ran" would empty the document). */
export const MIN_CLAIM_CHARS = 12;

export interface ForgottenMark { at: string; reason: string; claims: string[] }

export function forgottenOf(doc: { forgotten?: unknown } | null | undefined): ForgottenMark[] {
  const f = doc?.forgotten;
  if (!Array.isArray(f)) return [];
  return f.filter((m): m is ForgottenMark => !!m && typeof m === 'object' && Array.isArray((m as ForgottenMark).claims));
}

const claimsOf = (doc: { forgotten?: unknown } | null | undefined): string[] =>
  forgottenOf(doc).flatMap((m) => m.claims.filter((c): c is string => typeof c === 'string'))
    .map((c) => c.trim().toLowerCase()).filter((c) => c.length >= MIN_CLAIM_CHARS);

/** A prose field without the sentences (split on ". ", "! ", "? " and newlines) that contain a claim. */
function redactText(text: string, claims: string[], tally: { n: number }): string {
  if (!text) return text;
  // Capture the separators so a kept sentence keeps its own layout (newlines stay newlines).
  const parts = text.split(/((?<=[.!?]) +|\n)/);
  let out = '';
  let dropped = false;
  for (let i = 0; i < parts.length; i += 2) {
    const sentence = parts[i]!;
    const sep = parts[i + 1] ?? '';
    if (claims.some((c) => sentence.toLowerCase().includes(c))) { tally.n++; dropped = true; continue; }
    out += sentence + sep;
  }
  return dropped ? out.replace(/[ \n]+$/, '') : text;
}

export function redactForgotten<T extends Partial<UserUnderstandingDocument> & { forgotten?: unknown }>(doc: T): { doc: Omit<T, 'forgotten'>; removed: number } {
  const { forgotten: _drop, ...rest } = doc as T & { forgotten?: unknown };
  const claims = claimsOf(doc);
  if (claims.length === 0) return { doc: rest as Omit<T, 'forgotten'>, removed: 0 };
  const t = { n: 0 };
  const has = (s: unknown) => typeof s === 'string' && claims.some((c) => s.toLowerCase().includes(c));
  const out: Record<string, unknown> = { ...rest };
  for (const k of ['identity_core', 'behavioral_patterns', 'emotional_baseline', 'track_record', 'forward_focus'] as const) {
    if (typeof out[k] === 'string') out[k] = redactText(out[k] as string, claims, t);
  }
  const drop = <X>(list: unknown, hit: (x: X) => boolean): X[] =>
    (Array.isArray(list) ? (list as X[]) : []).filter((x) => { const h = hit(x); if (h) t.n++; return !h; });
  if (Array.isArray(out.live_tensions)) out.live_tensions = drop<string>(out.live_tensions, has);
  if (Array.isArray(out.active_goals)) out.active_goals = drop<{ title?: string; what_its_really_about?: string }>(out.active_goals, (g) => has(g?.title) || has(g?.what_its_really_about));
  if (Array.isArray(out.emerging_dimensions)) out.emerging_dimensions = drop<{ label?: string; content?: string }>(out.emerging_dimensions, (d) => has(d?.label) || has(d?.content));
  return { doc: out as Omit<T, 'forgotten'>, removed: t.n };
}

/** The Cook 0 prompt block, or '' when nothing was forgotten. */
export function forgottenBlock(doc: { forgotten?: unknown } | null | undefined): string {
  const marks = forgottenOf(doc);
  if (marks.length === 0) return '';
  const lines = [...new Set(marks.flatMap((m) => m.claims.filter((c): c is string => typeof c === 'string')))].slice(-200).map((c) => `- ${c}`);
  return `# DELETED BY THE PERSON
${FORGOTTEN_REASON}. Remove anything in the document that rests on these and never mention them:
${lines.join('\n')}`;
}
