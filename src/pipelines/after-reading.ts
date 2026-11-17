/**
 * What runs once every entry in an ingest run has been read.
 *
 * Two independent steps, each unable to fail the run:
 *   - runCook0Step: the old portrait rewrite from identity inferences. Retired
 *     with the old framework (architecture §6b); in facts mode it is skipped.
 *   - consolidateFacts: patterns, then whys, then the portrait, from facts.
 *
 * Moved out of runIngest unchanged.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { runPromoter, type PromoterRunResult } from '../brain/run-promoter';
import { buildPortrait, patchDocument } from '../brain/portrait';
import { runCook0, applyCook0Decisions, writeNewDocumentVersion } from '../agents/cook0-agent';
import type { Trace } from './trace';
import type { UserUnderstandingDocument } from '../types';

export interface Cook0StepResult {
  /** New document version, or null when skipped or failed. */
  version: number | null;
  failed: boolean;
  error?: string;
}

/**
 * Cook 0 — rewrite the User Understanding Document.
 * A failure does NOT undo observations/insights/inferences. The document just
 * stays at its previous version and the failure is recorded on the trace.
 */
export async function runCook0Step(input: {
  userId: string;
  currentDocument: UserUnderstandingDocument | null;
  currentVersion: number;
  newInferenceIds: string[];
  trace: Trace;
}): Promise<Cook0StepResult> {
  const { userId, currentDocument, newInferenceIds, trace } = input;

  // In facts mode no identity inferences are produced, so there is nothing
  // new for Cook 0 to fold in; rewriting the portrait anyway would cost a
  // call per ingest to say the same thing. The portrait is still patched
  // from live facts by consolidateFacts.
  const skipCook0 = config.extraction.mode !== 'legacy' && newInferenceIds.length === 0;
  if (skipCook0) return { version: null, failed: false };

  try {
    const cook0Result = await runCook0({ userId, currentDocument, newInferenceIds, trace });

    await applyCook0Decisions(cook0Result);

    const { data: activeRows } = await supabase
      .from(Tables.IDENTITY_INFERENCES)
      .select('id')
      .eq('user_id', userId)
      .is('superseded_by', null)
      .is('retired_at', null);
    const activeInferenceIds = (activeRows ?? []).map((r) => r.id);

    const { version, document: written } = await writeNewDocumentVersion({
      userId,
      document: cook0Result.document,
      generationNotes: cook0Result.generation_notes,
      inferenceIdsAtVersion: activeInferenceIds,
      sourceIngestionRunId: trace.id,
    });

    // The stored document (marks unioned, prose redacted), never the pre-write one: a trace must not keep a forgotten line.
    trace.setUserUnderstanding(written, version);
    return { version, failed: false };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.warn(
      `[ingest] Cook 0 failed for user ${userId}: ${error}. ` +
        `Observations/insights/inferences were persisted; document stays at v${input.currentVersion}.`
    );
    trace.setCook0Failure(error);
    return { version: null, failed: true, error };
  }
}

/** Pure: two documents hold the same values, whatever order their keys are in (jsonb does not keep key order). */
export function sameDocument(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      // A key set to undefined is not stored, so it is not a difference.
      return Object.fromEntries(Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => [k, canon(o[k])]));
    }
    return v;
  };
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** An unchanged portrait is still written again once its stamp is this old, so lint's 30-day "portrait last built" check (Po4) stays true. */
export const PORTRAIT_RESTAMP_MS = 7 * 864e5;

/**
 * Pure: the patched document says nothing new (PR #174 review M1). Every build stamps `portrait_built_at`
 * with the time, so the stamp is left out of the comparison; without that no two documents were ever the
 * same and the skip never fired. The stored stamp must also be recent: a portrait that has not changed for
 * a week is written once more, so its stamp keeps saying the build is alive.
 */
export function portraitUnchanged(stored: unknown, patched: Record<string, unknown>, nowMs = Date.now()): boolean {
  if (!stored || typeof stored !== 'object') return false;
  const { portrait_built_at: builtAt, ...before } = stored as Record<string, unknown>;
  const { portrait_built_at: _now, ...after } = patched;
  const at = typeof builtAt === 'string' ? Date.parse(builtAt) : NaN;
  if (!Number.isFinite(at) || nowMs - at >= PORTRAIT_RESTAMP_MS) return false;
  return sameDocument(before, after);
}

/**
 * Patterns, then whys, then the portrait -- in that order, because each
 * can only exist once the one before it does. Returns the promoter's result,
 * or null if it failed.
 */
export async function consolidateFacts(userId: string, trace: Trace): Promise<PromoterRunResult | null> {
  let promoterResult: PromoterRunResult | null = null;
  try {
    promoterResult = await runPromoter({ userId, sourceRunId: trace.id });
    console.log(
      `[ingest] patterns: ${promoterResult.created} new, ${promoterResult.promoted} promoted, ` +
        `${promoterResult.demoted} demoted, ${promoterResult.whysCreated} whys`
    );
  } catch (err) {
    // Facts are already safe; a promoter failure costs this run's patterns,
    // not the evidence. The next run recomputes from the same facts.
    console.error(`[ingest] promoter FAILED: ${(err as Error).message}`);
  }

  try {
    const portrait = await buildPortrait(userId);
    const { data: latest } = await supabase.from(Tables.USER_UNDERSTANDING)
      .select('document,version').eq('user_id', userId)
      .order('version', { ascending: false }).limit(1).maybeSingle();
    const patched = patchDocument((latest?.document as any) ?? null, portrait);
    // An ingest that changed nothing in the portrait writes no new version (audit C14): a mailbox
    // backfill used to add one identical user_understanding row per message.
    if (latest && portraitUnchanged(latest.document, patched)) {
      console.log(`[ingest] portrait unchanged at v${latest.version}; no new version written`);
    } else {
      await supabase.from(Tables.USER_UNDERSTANDING).upsert({
        user_id: userId,
        document: patched,
        version: (latest?.version ?? 0) + 1,
      });
      console.log(`[ingest] portrait rebuilt (${portrait.emptySlots.length} slot(s) left empty)`);
    }
  } catch (err) {
    console.error(`[ingest] portrait rebuild FAILED: ${(err as Error).message}`);
  }
  return promoterResult;
}
