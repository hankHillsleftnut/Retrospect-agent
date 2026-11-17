/**
 * What one read batch leaves behind: its facts, and a search vector for each
 * entry. Moved out of runIngest unchanged; neither can fail the run.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { generateEmbeddings } from '../services/embeddings';
import { writeJournalFacts } from '../brain/write-journal-facts';
import type { Trace } from './trace';
import type { DbRawContent } from '../types';

export interface BatchFactsResult {
  written: number;
  dropped: number;
  dropReasons: Record<string, number>;
  selfNamedLoops: string[];
  /** Set when the write failed; the batch still completes. */
  error?: string;
}

/**
 * Facts FIRST. The graph is the bank; the old framework's tables are a
 * compatibility shim. A claim whose quote is not in the source is dropped here
 * and never reaches the graph.
 */
export async function writeBatchFacts(input: {
  userId: string;
  batch: DbRawContent[];
  candidates: unknown[];
  sourceRunId: string | null | undefined;
}): Promise<BatchFactsResult> {
  const { userId, batch, candidates } = input;
  const none: BatchFactsResult = { written: 0, dropped: 0, dropReasons: {}, selfNamedLoops: [] };
  if (candidates.length === 0) return none;
  try {
    const factResult = await writeJournalFacts({
      userId,
      candidates: candidates as Parameters<typeof writeJournalFacts>[0]['candidates'],
      sources: batch.map((rc) => ({
        id: rc.id,
        content: rc.content,
        content_type: rc.content_type,
        content_date: rc.content_date,
      })),
      sourceRunId: input.sourceRunId,
      transcriptionConfidence: Object.fromEntries(
        batch
          .map((rc) => {
            const meta = (rc.metadata ?? {}) as Record<string, unknown>;
            const c = meta.transcription_confidence;
            return typeof c === 'number' ? [rc.id, c] : null;
          })
          .filter((e): e is [string, number] => e !== null)
      ),
    });
    console.log(
      `[ingest]     facts: ${factResult.written} written, ${factResult.dropped} dropped` +
        (factResult.dropped > 0 ? ` (${JSON.stringify(factResult.dropReasons)})` : '')
    );
    return {
      written: factResult.written,
      dropped: factResult.dropped,
      dropReasons: factResult.dropReasons,
      selfNamedLoops: factResult.selfNamedLoops,
    };
  } catch (err) {
    // A graph failure must not lose the batch: the rest still persists, and
    // the origin keys make a retry safe.
    const error = (err as Error).message;
    console.error(`[ingest]     facts FAILED: ${error}`);
    return { ...none, error };
  }
}

/**
 * Embed the SOURCE, not just the derived rows. 0.4% of raw_content carried an
 * embedding at audit, which made search_raw_content dead. Facts do not need
 * this to exist; fallback search does. Returns how many entries were embedded.
 */
export async function embedSources(batch: DbRawContent[], trace: Trace): Promise<number> {
  let embedded = 0;
  try {
    const toEmbed = batch.filter((row) => !row.embedding && row.content?.trim());
    if (toEmbed.length > 0) {
      const vectors = await generateEmbeddings(toEmbed.map((row) => row.content.slice(0, 8000)));
      trace.addCost({
        embedding_tokens: toEmbed.reduce((acc, r) => acc + r.content.length / 4, 0),
      });
      embedded += await saveEmbeddings(toEmbed.map((row, i) => ({ id: row.id, userId: row.user_id, embedding: vectors[i] })));
    }
  } catch (err) {
    // Never fail a batch over search hygiene.
    console.warn(`[ingest]     raw embedding failed: ${(err as Error).message}`);
  }
  return embedded;
}

/** Rows per save call: a vector is about 35 KB of JSON, so a call stays near 1 MB. */
export const EMBEDDING_SAVE_ROWS = 25;

/**
 * Saves a batch of vectors (audit C16): one call per EMBEDDING_SAVE_ROWS rows to brain 167's
 * raw_content_set_embeddings instead of one UPDATE per row (each a 3072-float body and a round trip).
 * Before 167 is applied, or when a call fails, those rows are saved one by one as before. Answers how
 * many were saved; a row with no vector is skipped.
 */
export async function saveEmbeddings(rows: Array<{ id: string; userId: string; embedding: number[] | null | undefined }>, db: Pick<typeof supabase, 'rpc' | 'from'> = supabase): Promise<number> {
  const byUser = new Map<string, Array<{ id: string; embedding: number[] }>>();
  for (const r of rows) {
    if (!r.embedding) continue;
    byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), { id: r.id, embedding: r.embedding }]);
  }
  let saved = 0;
  for (const [userId, mine] of byUser) {
    for (let i = 0; i < mine.length; i += EMBEDDING_SAVE_ROWS) {
      const part = mine.slice(i, i + EMBEDDING_SAVE_ROWS);
      const set = await Promise.resolve(db.rpc('raw_content_set_embeddings', { p_user: userId, p_rows: part })).catch(() => ({ data: null, error: { message: 'call failed' } }));
      if (!set.error && typeof set.data === 'number') { saved += set.data; continue; }
      for (const r of part) {
        const { error } = await db.from(Tables.RAW_CONTENT).update({ embedding: r.embedding }).eq('id', r.id);
        if (!error) saved += 1;
      }
    }
  }
  return saved;
}

/**
 * Embed whatever has no vector yet (S1.3). Reading embeds as it goes, but
 * anything that never passed through reading stayed unsearchable by meaning:
 * on the founder's account, 33 of 1,453 Docs sections. Small batches, the
 * newest first; a failure only means fewer vectors this time.
 */
export async function embedMissing(userId: string, limit = 200): Promise<number> {
  const { data } = await supabase.from(Tables.RAW_CONTENT).select('id,content').eq('user_id', userId).is('embedding', null)
    .not('content', 'is', null).order('created_at', { ascending: false }).limit(limit);
  const rows = ((data ?? []) as Array<{ id: string; content: string }>).filter((r) => r.content.trim());
  let embedded = 0;
  for (let i = 0; i < rows.length; i += 50) {
    const part = rows.slice(i, i + 50);
    try {
      const vectors = await generateEmbeddings(part.map((r) => r.content.slice(0, 8000)));
      embedded += await saveEmbeddings(part.map((r, k) => ({ id: r.id, userId, embedding: vectors[k] })));
    } catch (err) {
      console.warn(`[embed-missing] ${(err as Error).message}`);
    }
  }
  return embedded;
}
