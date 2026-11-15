import { Router } from 'express';
import { writeTitle as writeTitleEngine, titleCostLine } from '../titles/title';
import { checkDailySpend, spendLimitedBody } from '../pipelines/spend-guard';
import { recordSpend } from '../pipelines/spend-ledger';

/** A short title for a journal or thread (J.titles, change 8). Stores nothing: the caller keeps the title. */
export interface TitlesDeps {
  writeTitle: typeof writeTitleEngine;
  checkSpend: typeof checkDailySpend;
  recordSpend: typeof recordSpend;
  log: (line: string) => void;
}

/** The most messages one call may carry; the engine shows the model the first and the newest that fit its budget. */
export const MAX_TITLE_MESSAGES = 50;

export function makeTitlesRouter(deps: Partial<TitlesDeps> = {}): Router {
  const d: TitlesDeps = { writeTitle: writeTitleEngine, checkSpend: checkDailySpend, recordSpend, log: (line) => console.log(line), ...deps };
  const router = Router();

  /**
   * POST /titles { userId, messages: string[] } -- the person's messages, oldest first.
   * 200 { title: string | null, basis }: null means "show their first words" (too little to
   * name, or nothing the model wrote passed the check). 429 over the spend cap, before any model call.
   */
  router.post('/', async (req, res) => {
    const { userId, messages } = req.body ?? {};
    if (!userId || typeof userId !== 'string' || !Array.isArray(messages) || !messages.length || messages.length > MAX_TITLE_MESSAGES || messages.some((m) => typeof m !== 'string')) {
      return res.status(400).json({ error: 'userId and messages (1 to 50 strings) required' });
    }
    try {
      const spend = await d.checkSpend(userId);
      if (!spend.allowed) return res.status(429).json(spendLimitedBody(spend));
      const r = await d.writeTitle(messages as string[]);
      await d.recordSpend(userId, 'journal_title', r.cost);
      d.log(titleCostLine(r));
      return res.json({ title: r.title, basis: r.basis });
    } catch (err) { return res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
  });

  return router;
}

export const titlesRouter = makeTitlesRouter();
