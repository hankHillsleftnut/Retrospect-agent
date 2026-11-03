import { Router } from 'express';
import { z } from 'zod';
import { readUnderstanding, type UnderstandingContract } from '../understanding/read';
import { readClaim, NODE_KINDS, type ClaimResponse, type NodeKind } from '../understanding/claims';

export interface UnderstandingDeps {
  readUnderstanding: (userId: string) => Promise<UnderstandingContract>;
  readClaim: (userId: string, kind: NodeKind, id: string) => Promise<ClaimResponse | null>;
}

const defaults: UnderstandingDeps = { readUnderstanding: (u) => readUnderstanding(u), readClaim: (u, k, i) => readClaim(u, k, i) };
const uuid = z.string().uuid();

/**
 * Mounted behind requireInternalSecret (http/groups/understanding.ts): the
 * backend's you doors (BE5.understand, BE5.node) are the callers. Read-only,
 * scoped to the userId in the path (the backend sets it from the token). The
 * answers carry the person's own words; nothing here logs them, only counts.
 *
 * GET /understanding/:userId -> the whole UnderstandingContract (readUnderstanding).
 */
export function makeUnderstandingRouter(deps: Partial<UnderstandingDeps> = {}): Router {
  const d = { ...defaults, ...deps };
  const router = Router();
  router.get('/:userId', async (req, res) => {
    const userId = uuid.safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    try {
      const c = await d.readUnderstanding(userId.data.toLowerCase());
      console.log(`[understanding] answers=${c.answers.length} silent=${c.silent.length}`);
      return res.json(c);
    } catch {
      // No message: a database error can carry a row.
      console.error('[understanding] read failed');
      return res.status(500).json({ error: 'understanding read failed' });
    }
  });
  return router;
}

/**
 * GET /claims/:userId/:kind/:id (kind fact | answer)
 * `{ claim, evidence (at most 20), total }`. 404 when the claim is not this
 * person's, is missing, retired or rejected: the same answer for all four.
 */
export function makeClaimsRouter(deps: Partial<UnderstandingDeps> = {}): Router {
  const d = { ...defaults, ...deps };
  const router = Router();
  router.get('/:userId/:kind/:id', async (req, res) => {
    const userId = uuid.safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'invalid id' });
    const kind = req.params.kind!;
    if (!NODE_KINDS.has(kind)) return res.status(400).json({ error: 'invalid kind' });
    try {
      const out = await d.readClaim(userId.data.toLowerCase(), kind as NodeKind, id.data.toLowerCase());
      if (!out) return res.status(404).json({ error: 'not found' });
      console.log(`[claims] evidence=${out.evidence.length} total=${out.total}`);
      return res.json(out);
    } catch {
      console.error('[claims] read failed');
      return res.status(500).json({ error: 'claim read failed' });
    }
  });
  return router;
}

export const understandingRouter = makeUnderstandingRouter();
export const claimsRouter = makeClaimsRouter();
