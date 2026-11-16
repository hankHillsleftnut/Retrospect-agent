import { Router } from 'express';
import { supabase } from '../db/supabase';
import { converse as converseEngine, NotTheirEntryError, ConversationPersistenceError, ThreadContextUnavailableError, WORKING_MEMORY_HOURS, type ThreadRef } from '../conversation/reply';
import { checkDailySpend, spendLimitedBody } from '../pipelines/spend-guard';
import { recordSpend } from '../pipelines/spend-ledger';

/** Talking to it bit by bit (goal 18). */
export interface ConversationDeps {
  converse: typeof converseEngine;
  checkSpend: typeof checkDailySpend;
  recordSpend: typeof recordSpend;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function makeConversationRouter(deps: Partial<ConversationDeps> = {}): Router {
  const d: ConversationDeps = { converse: converseEngine, checkSpend: checkDailySpend, recordSpend, ...deps };
  const router = Router();

  /**
   * POST /conversation { userId, text, rawContentId?, clientTurnId?, thread? } -- a reply, which may be empty: saying nothing is allowed.
   *   rawContentId: the entry the backend already stored for these words (a journal message): no second copy is saved.
   *   clientTurnId: optional backend request key; linked completion is recoverable by this key.
   *   thread { id, beforePosition, turns? }: a journal thread (app migration 041); the reply reads that thread's
   *   turns, each marked as theirs or Retro's, instead of the last 18 hours across everything.
   */
  router.post('/', async (req, res) => {
    const { userId, text, rawContentId, clientTurnId, thread } = req.body ?? {};
    if (!userId || typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'userId and text required' });
    if (rawContentId !== undefined && (typeof rawContentId !== 'string' || !UUID.test(rawContentId))) return res.status(400).json({ error: 'rawContentId must be a uuid' });
    if (clientTurnId !== undefined && (typeof clientTurnId !== 'string' || !UUID.test(clientTurnId))) return res.status(400).json({ error: 'clientTurnId must be a uuid' });
    let threadRef: ThreadRef | undefined;
    if (thread !== undefined) {
      const t = (thread && typeof thread === 'object' ? thread : {}) as Record<string, unknown>;
      if (typeof t.id !== 'string' || !UUID.test(t.id) || typeof t.beforePosition !== 'number' || !Number.isInteger(t.beforePosition) || t.beforePosition < 1
        || (t.turns !== undefined && (typeof t.turns !== 'number' || !Number.isInteger(t.turns) || t.turns < 1 || t.turns > 200))) {
        return res.status(400).json({ error: 'thread must be { id: uuid, beforePosition: integer >= 1, turns?: 1-200 }' });
      }
      threadRef = { id: t.id, beforePosition: t.beforePosition, ...(typeof t.turns === 'number' ? { turns: t.turns } : {}) };
    }
    try {
      // The cap comes first: over it, no model is called (BEA.4).
      const spend = await d.checkSpend(userId);
      if (!spend.allowed) return res.status(429).json(spendLimitedBody(spend));
      const { usage, cost, lateCost, ...r } = await d.converse(userId, text.trim(), { ...(rawContentId ? { rawContentId, ...(clientTurnId ? { clientTurnId } : {}) } : {}), ...(threadRef ? { thread: threadRef } : {}) });
      void usage;
      await d.recordSpend(userId, 'conversation', cost);
      // After a deadline miss the model calls still running are billed when they finish: recorded then (PR #172 review).
      if (lateCost) void lateCost.then((late) => (late.length ? d.recordSpend(userId, 'conversation', late) : undefined)).catch(() => undefined);
      return res.json(r);
    } catch (err) {
      // Refused before anything was written or any model asked: a 400, so the backend gives the attempt back.
      if (err instanceof NotTheirEntryError) return res.status(400).json({ error: err.message });
      // The thread couldn't be read: nothing was written and no model asked. Retryable (review M3).
      if (err instanceof ThreadContextUnavailableError) return res.status(503).json({ error: err.message, code: 'thread_unreadable' });
      if (err instanceof ConversationPersistenceError) {
        // The writer/guard already ran: keep their known spend even though no outcome committed.
        if (err.cost.length) await d.recordSpend(userId, 'conversation', err.cost).catch(() => undefined);
        return res.status(500).json({ error: 'conversation_persistence_failed' });
      }
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** GET /conversation/:userId/today -- the day so far, so the app shows one continuous thread. */
  router.get('/:userId/today', async (req, res) => {
    const since = new Date(Date.now() - WORKING_MEMORY_HOURS * 3600e3).toISOString();
    const { data, error } = await supabase.from('conversation_turns').select('role,text,created_at').eq('user_id', req.params.userId).gte('created_at', since).order('created_at');
    if (error) return res.status(500).json({ error: error.message });
    return res.json({ turns: data ?? [] });
  });

  return router;
}

export const conversationRouter = makeConversationRouter();
