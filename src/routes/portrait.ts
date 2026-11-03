import { Router } from 'express';
import { z } from 'zod';
import { readPortrait, type PortraitRead } from '../brain/portrait-read';

export interface PortraitDeps {
  readPortrait: (userId: string) => Promise<PortraitRead>;
}

/**
 * Mounted behind requireInternalSecret (index.ts): the backend's You door
 * (BE5.know) is the caller. The answer carries the person's own words
 * (evidence excerpts); the door must not log them.
 */
export function makePortraitRouter(deps: Partial<PortraitDeps> = {}): Router {
  const d: PortraitDeps = { readPortrait: (userId) => readPortrait(userId), ...deps };
  const router = Router();

  /**
   * GET /portrait/:userId
   * `{ builtAt, slots: Record<PortraitSlot, { slot, populated, items }>, emptySlots }`:
   * the seven slots as buildPortrait renders them, each line with when it was
   * said and what it rests on (src/brain/portrait-read.ts). No model call.
   */
  router.get('/:userId', async (req, res) => {
    const userId = z.string().uuid().safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    try {
      return res.json(await d.readPortrait(userId.data));
    } catch {
      // No message: a database error can carry a row.
      console.error(`[portrait] user=${userId.data} read failed`);
      return res.status(500).json({ error: 'portrait read failed' });
    }
  });

  return router;
}

export const portraitRouter = makePortraitRouter();
