import { peopleWithMaterialSince } from './people-with-material';
import { runIngest } from '../pipelines/ingest';
import { embedMissing } from '../pipelines/batch-outputs';
import { runLint, persistFindings } from '../brain/lint';
import { refreshAppetite } from '../appetite/appetite';
import { seedAppetite } from '../appetite/seed';
import { applyWritingToContacts } from '../people/run-resolution';
import { refreshLearning } from '../learning/reception';
import { expireHypotheses, readHypothesisDial } from '../hypotheses/offer';
import { isAmbientOn, pendingSentIds } from '../ambient/switch';
import { captureReferences } from '../reference/capture';
import { enrichPending } from '../reference/enrich';
import { relatePending } from '../reference/relevance';
import { embedSaved } from '../reference/embed';
import { SENT_TYPES } from '../planner/daily';
import { refreshRecordBehaviour } from '../brain/record-patterns';
import { placeUnrecognisedEvents } from '../brain/place-events';
import { applyGoalLifecycle } from '../goals/lifecycle';
import { readGoals } from '../goals/read';
import { askGoalQuestion } from '../goals/question';
import { bridgeGoals } from '../goals/bridge';

/**
 * Daily cron job — runs the ingestion pipeline for every active user
 * who has new raw_content in the last 24 hours.
 */
export async function runDailyIngestion(): Promise<void> {
  // Look back 7 days so entries that failed while the agent was down get retried.
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  // Every person with new material, not the first 1,000 rows of it (audit C2, B201).
  let userIds: string[];
  try {
    userIds = await peopleWithMaterialSince(since);
  } catch (err) {
    console.error('[daily-ingestion] Failed to query users with new content:', err instanceof Error ? err.message : err);
    return;
  }
  console.log(`[daily-ingestion] ${userIds.length} users with new content`);

  for (const userId of userIds) {
    try {
      await captureReferences(userId);
      await enrichPending(userId);
      await relatePending(userId);
      await embedSaved(userId).catch((err) => console.warn(`[embed-saved] user=${userId} ${(err as Error).message}`));
      if (!(await isAmbientOn(userId))) {
        // Ambient off: only what they sent is read; nothing else runs for them.
        const ids = await pendingSentIds(userId, SENT_TYPES);
        if (ids.length) await runIngest({ userId, rawContentIds: ids, triggeredBy: 'cron', notes: 'ambient off: sent only' });
        // Goals from their own stated words (BR.goals-bridge); a failure never stops ingestion.
        await bridgeGoals(userId).catch((err) => console.warn(`[goals-bridge] user=${userId} ${(err as Error).message}`));
        // Q2 / M1: this branch is the master off OR the person's own switch off. The goal read here is only for
        // ids the founder listed by hand (GOAL_READ_USER_IDS) while the MASTER is off; readGoals reads each
        // person's own switch itself and turns away anyone who switched ambient off, listed or not.
        await readGoals(userId)
          .then((r) => { if (r.skipped !== 'off' && r.skipped !== 'not_allowed') console.log(`[goal-read] user=${userId} goals=${r.goals} read=${r.read} skipped=${r.skipped ?? 'none'}`); })
          .catch((err) => console.warn(`[goal-read] user=${userId} failed ${(err as { code?: string }).code ?? (err as Error).name}`));
        continue;
      }
      const result = await runIngest({ userId, daysBack: 7, triggeredBy: 'cron' });
      await placeUnrecognisedEvents(userId);
      await refreshRecordBehaviour(userId, 14);
      // Goals from their own stated words (BR.goals-bridge): onboarding answers once, stated_goal facts daily,
      // a quit closes one. Inserted here so the lifecycle below dedupes them. A failure never stops ingestion.
      await bridgeGoals(userId).catch((err) => console.warn(`[goals-bridge] user=${userId} ${(err as Error).message}`));
      // Goals merge and expire (goal 7); deterministic, no model cost.
      await applyGoalLifecycle(userId);
      // The goal read (BR.goal-read): off unless ENABLE_GOAL_READ=true, then for everyone with ambient on (Q2);
      // a failure never stops ingestion. Logs carry counts only.
      await readGoals(userId)
        .then((r) => { if (r.skipped !== 'off' && r.skipped !== 'not_allowed') console.log(`[goal-read] user=${userId} goals=${r.goals} read=${r.read} skipped=${r.skipped ?? 'none'}`); })
        .catch((err) => console.warn(`[goal-read] user=${userId} failed ${(err as { code?: string }).code ?? (err as Error).name}`));
      await askGoalQuestion(userId)
        .then((r) => console.log(`[goal-question] asked=${Number(r.asked)} skipped=${r.skipped ?? 'none'}`))
        .catch(() => console.warn('[goal-question] asked=0 code=failed'));
      // Anything still without a meaning vector becomes searchable (S1.3).
      await embedMissing(userId);
      // Lint on a schedule (goal 5): finds rot and records it; never repairs. A failure here never stops ingestion.
      // Appetite re-read from yesterday's behaviour (goal 22); the person's own setting is never touched.
      // Goal 19: its scorecard on its own questions; never a claim about the person.
      await refreshLearning(userId).catch((err) => console.warn(`[learning] user=${userId} ${(err as Error).message}`));
      // W2 (founder, 20 Oct: go ahead): people you write about are matched to your contacts, strictly.
      // Decisive links apply; anything ambiguous is held for you; nothing is guessed.
      await applyWritingToContacts(userId).then((r) => console.log(`[people] user=${userId} linked=${r.linked} held=${r.held}`)).catch((err) => console.warn(`[people] user=${userId} ${(err as Error).message}`));
      // Goal 21: unconfirmed hypotheses past the dial's window are retired, never quietly kept.
      await readHypothesisDial().then((dial) => expireHypotheses(userId, dial)).catch((err) => console.warn(`[hypotheses] user=${userId} ${(err as Error).message}`));
      // Goal 22: a first guess from their own words, once there are enough of them.
      await seedAppetite(userId).catch((err) => console.warn(`[appetite-seed] user=${userId} ${(err as Error).message}`));
      await refreshAppetite(userId).catch((err) => console.warn(`[appetite] user=${userId} ${(err as Error).message}`));
      await runLint({ userId }).then(persistFindings).catch((err) => console.warn(`[lint] user=${userId} ${(err as Error).message}`));
      console.log(
        `[daily-ingestion] user=${userId} obs=${result.observations_created} ins=${result.insights_created} cand=${result.goal_candidates_created}`
      );
    } catch (err) {
      console.error(`[daily-ingestion] user=${userId} failed:`, err instanceof Error ? err.message : err);
    }
  }
}
