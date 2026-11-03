import { Router } from 'express';
import { z } from 'zod';
import { readEntryTook, type EntryTook } from '../brain/entry-took';

export interface LineageDeps {
  readEntryTook: (userId: string, rawContentId: string) => Promise<EntryTook>;
}

/**
 * Mounted behind requireInternalSecret (index.ts): the backend's
 * `GET /v2/entries/:id/took` door (BE1.6) is the caller. The answer carries
 * the person's own words (fact and answer text); the door must not log them.
 */
export function makeLineageRouter(deps: Partial<LineageDeps> = {}): Router {
  const d: LineageDeps = { readEntryTook: (userId, rawContentId) => readEntryTook(userId, rawContentId), ...deps };
  const router = Router();

  /**
   * GET /lineage/:userId/entry/:rawContentId
   * `{ reading: "read" | "waiting", items: [{ kind, id, text, confidence }] }`
   * (confidence is a number, or null when the claim carries none):
   * the live facts, answers and patterns the entry supports, in the order
   * Retro took them (src/brain/entry-took.ts). No model call. An entry that is
   * not this person's answers waiting with no items.
   */
  router.get('/:userId/entry/:rawContentId', async (req, res) => {
    const uuid = z.string().uuid();
    const userId = uuid.safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    const rawContentId = uuid.safeParse(req.params.rawContentId);
    if (!rawContentId.success) return res.status(400).json({ error: 'invalid rawContentId' });
    const user = userId.data.toLowerCase();
    try {
      return res.json(await d.readEntryTook(user, rawContentId.data.toLowerCase()));
    } catch {
      // No message: a database error can carry a row.
      console.error(`[lineage] user=${user} entry read failed`);
      return res.status(500).json({ error: 'lineage read failed' });
    }
  });

  return router;
}

export const lineageRouter = makeLineageRouter();
