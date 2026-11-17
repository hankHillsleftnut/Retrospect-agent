import { Router } from 'express';
import { z } from 'zod';
import { readUnderstanding, type UnderstandingContract } from '../understanding/read';
import { readClaim, NODE_KINDS, type ClaimResponse, type NodeKind } from '../understanding/claims';
import { confirmClaim } from '../understanding/verdict';
import { thirdPersonIssue, toSecondPerson } from '../text/second-person';
import { composeLetter } from '../understanding/letter';

export interface UnderstandingDeps {
  readUnderstanding: (userId: string) => Promise<UnderstandingContract>;
  readClaim: (userId: string, kind: NodeKind, id: string) => Promise<ClaimResponse | null>;
  confirmClaim: (userId: string, kind: NodeKind, id: string) => Promise<{ confirmed: true } | null>;
}

const defaults: UnderstandingDeps = { readUnderstanding: (u) => readUnderstanding(u), readClaim: (u, k, i) => readClaim(u, k, i), confirmClaim: (u, k, i) => confirmClaim(u, k, i) };
const uuid = z.string().uuid();

/**
 * Mounted behind requireInternalSecret (http/groups/understanding.ts): the
 * backend's you doors (BE5.understand, BE5.node) are the callers. Reads and
 * the one write (the verdict) are scoped to the userId in the path (the backend sets it from the token). The
 * answers carry the person's own words; nothing here logs them, only counts.
 *
 * GET /understanding/:userId -> the whole UnderstandingContract (readUnderstanding),
 * plus `letter: { paragraphs, answerIds }` (add-only, F345): the welcome card's
 * two short paragraphs about who they are, composed from the same answers with
 * nothing said twice (understanding/letter.ts). No model call.
 */
export function makeUnderstandingRouter(deps: Partial<UnderstandingDeps> = {}): Router {
  const d = { ...defaults, ...deps };
  const router = Router();
  router.get('/:userId', async (req, res) => {
    const userId = uuid.safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    try {
      const c = await d.readUnderstanding(userId.data.toLowerCase());
      // Preserve stored wording, including legacy pronouns; conversion could change a cited fact.
      const answers = c.answers.map((a) => ({ ...a, question: toSecondPerson(a.question), answer: toSecondPerson(a.answer) }));
      const outside = answers.filter((a) => thirdPersonIssue(a.answer)).length;
      console.log(`[understanding] answers=${c.answers.length} silent=${c.silent.length}${outside ? ` third_person=${outside}` : ''}`);
      const letter = composeLetter(answers, c.silent.map((x) => x.domainId));
      return res.json({ ...c, answers, letter });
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
  router.post('/:userId/:kind/:id/verdict', async (req, res) => {
    const userId = uuid.safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ error: 'invalid id' });
    const kind = req.params.kind!;
    if (!NODE_KINDS.has(kind)) return res.status(400).json({ error: 'invalid kind' });
    if (req.body?.verdict !== 'confirmed') return res.status(400).json({ error: 'invalid verdict' });
    try {
      const out = await d.confirmClaim(userId.data.toLowerCase(), kind as NodeKind, id.data.toLowerCase());
      if (!out) return res.status(404).json({ error: 'not found' });
      return res.json(out);
    } catch {
      // Database errors can contain the person's words.
      console.error('[claims] confirmation failed');
      return res.status(500).json({ error: 'claim confirmation failed' });
    }
  });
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
      // Preserve stored answer and question wording through the compatibility helper; facts pass through directly.
      if (out.claim.kind !== 'answer') return res.json(out);
      const claim = { ...out.claim, text: toSecondPerson(out.claim.text), ...(out.claim.question ? { question: toSecondPerson(out.claim.question) } : {}) };
      return res.json({ ...out, claim });
    } catch {
      console.error('[claims] read failed');
      return res.status(500).json({ error: 'claim read failed' });
    }
  });
  return router;
}

export const understandingRouter = makeUnderstandingRouter();
export const claimsRouter = makeClaimsRouter();
