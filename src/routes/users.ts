import { Router } from 'express';
import { z } from 'zod';
import { deleteEverything, type DeleteReport } from '../users/delete-everything';
import { forgetEntry, FORGET_REASONS, type ForgetReason, type ForgetReport } from '../forget/entry';

export interface UsersDeps {
  deleteEverything: (userId: string) => Promise<DeleteReport>;
  forgetEntry: (userId: string, rawContentId: string, reason?: ForgetReason) => Promise<ForgetReport>;
}

/**
 * Mounted behind requireInternalSecret (index.ts): the backend's account
 * deletion (BE0.7) is the only caller, just before it deletes the `users` row.
 */
export function makeUsersRouter(deps: Partial<UsersDeps> = {}): Router {
  const d: UsersDeps = { deleteEverything: (userId) => deleteEverything(userId), forgetEntry: (userId, rawId, reason) => forgetEntry(userId, rawId, undefined, reason), ...deps };
  const router = Router();

  /**
   * POST /users/:userId/delete
   * Body: { confirm: "delete" }. Revokes every OAuth grant and deletes every
   * stored file of this person; deletes no row. Answers
   * `{ grantsRevoked, grantsFailed, grantsNothingToRevoke, grantsSkipped, objectsDeleted: { <bucket>: n }, objectsSkipped, ok, failedSteps }`:
   * 200 when everything is gone, 500 with the same report when a step did not
   * finish (call again: it is idempotent, and a second call reports zeros).
   */
  router.post('/:userId/delete', async (req, res) => {
    const userId = z.string().uuid().safeParse(req.params.userId);
    if (!userId.success) return res.status(400).json({ error: 'invalid userId' });
    if (req.body?.confirm !== 'delete') return res.status(400).json({ error: 'confirm must be "delete"' });
    try {
      const report = await d.deleteEverything(userId.data);
      return res.status(report.ok ? 200 : 500).json(report);
    } catch {
      // No message: a storage or database error can carry a path.
      console.error(`[user-delete] user=${userId.data} unexpected failure`);
      return res.status(500).json({ error: 'delete failed', ok: false });
    }
  });

  /**
   * POST /users/:userId/entries/:rawContentId/forget
   * Body: { confirm: "forget" }. Forgets one entry and everything learned only
   * from it (BR.forget; BE1.5b's DELETE /v2/entries/:id calls this). Answers
   * `{ forgotten, alreadyGone, deleted: { facts, answers, patterns, whys, turns, inferences, files }, weakened }`,
   * counts only. An id that is absent, already forgotten or another person's
   * answers 200 with alreadyGone and zeros. 500 with `failedSteps` when a
   * stored file did not go (nothing in the database changed; call again).
   */
  router.post('/:userId/entries/:rawContentId/forget', async (req, res) => {
    const ids = z.object({ userId: z.string().uuid(), rawContentId: z.string().uuid() }).safeParse(req.params);
    if (!ids.success) return res.status(400).json({ error: 'invalid id' });
    if (req.body?.confirm !== 'forget') return res.status(400).json({ error: 'confirm must be "forget"' });
    try {
      // The tombstone's reason (F265): one of four codes; none named is a deleted entry.
      const reason = req.body?.reason;
      if (reason !== undefined && !(FORGET_REASONS as readonly unknown[]).includes(reason)) return res.status(400).json({ error: 'unknown reason' });
      const r = await d.forgetEntry(ids.data.userId, ids.data.rawContentId, reason as ForgetReason | undefined);
      const body = { forgotten: r.forgotten, alreadyGone: r.alreadyGone, deleted: r.deleted, weakened: r.weakened };
      if (r.failedSteps.length) return res.status(500).json({ ...body, failedSteps: r.failedSteps });
      return res.status(200).json(body);
    } catch {
      // No message: a database error can carry a row's text; nothing was written.
      console.error(`[forget-entry] user=${ids.data.userId} unexpected failure`);
      return res.status(500).json({ error: 'forget failed' });
    }
  });

  return router;
}

export const usersRouter = makeUsersRouter();
