import type { CronJob } from './job';
import { runQuestionResearch } from '../question-research';

/**
 * The ambient researcher: daily at 7 AM UTC, after ingestion has turned the
 * day's material into facts. Its own flag, off by default, because it spends
 * money per person per day.
 */
export const questionResearch: CronJob = {
  name: 'question-research',
  flag: 'ENABLE_QUESTION_RESEARCH',
  schedule: '0 7 * * *',
  label: 'question research (daily 7am UTC)',
  run: () => runQuestionResearch(),
};
