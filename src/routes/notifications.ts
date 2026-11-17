import { Router } from 'express';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { claudeJsonCompletion, type ClaudeUsage } from '../services/anthropic';
import { config } from '../config';
import { NOTIFICATION_SYSTEM_PROMPT } from '../prompts/notification';
import { checkDailySpend, spendLimitedBody } from '../pipelines/spend-guard';
import { recordSpend, usageLines } from '../pipelines/spend-ledger';
import { writeTeaser as writeTeaserEngine, plainTeaser, teaserLogLine, type TeaserKind } from '../notifications/teaser';
import { briefPartsOf } from '../briefs/brief-audio';

interface NotificationVariant { title: string; body: string; }
interface NotificationResult {
  morning: NotificationVariant;
  evening: NotificationVariant;
  referenced?: string;
}

export type NotificationModel = (system: string, user: string) => Promise<{ data: NotificationResult; usage: ClaudeUsage }>;
export interface NotificationsDeps {
  model: NotificationModel;
  checkSpend: typeof checkDailySpend;
  recordSpend: typeof recordSpend;
  /** The teaser engine (change 52); tests pass a stub. */
  writeTeaser: typeof writeTeaserEngine;
  /** The finished item's words and length, or null when it is not this person's or not ready. */
  loadReady: typeof loadReadyItem;
  log: (line: string) => void;
  /** The clock, in ms; tests move it. */
  now: () => number;
}

/** The words the teaser door answers with. */
export interface TeaserWords { title: string; body: string; source: 'model' | 'plain' }
/** A teaser already written for an item is answered again, unchanged, for this long (an episode's push keeps 48 hours). */
export const TEASER_KEEP_MS = 48 * 60 * 60 * 1000;
/** How many items' teasers one process remembers. */
export const TEASERS_KEPT = 2_000;
/** Fresh teasers (each up to six model calls) one person may cause in an hour. */
export const TEASER_WRITES_PER_HOUR = 6;

/** What the teaser is written from: the script as spoken, and how long it runs. */
export interface ReadyItem { script: string; minutes: number | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const minutesOf = (seconds: unknown): number | null => (typeof seconds === 'number' && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : null);

/** Reads one ready episode or brief of this person. Both filters are on the query: someone else's id finds nothing. */
export async function loadReadyItem(userId: string, kind: TeaserKind, id: string, db: typeof supabase = supabase): Promise<ReadyItem | null> {
  if (kind === 'episode') {
    const { data, error } = await db.from(Tables.PODCAST_EPISODES).select('script,duration_seconds').eq('id', id).eq('user_id', userId).eq('status', 'ready').maybeSingle();
    if (error) throw new Error(`episode read failed (${error.code ?? 'unknown'})`);
    const row = data as { script: string | null; duration_seconds: number | null } | null;
    return row ? { script: row.script ?? '', minutes: minutesOf(row.duration_seconds) } : null;
  }
  const { data, error } = await db.from(Tables.DAILY_BRIEFS).select('kind,through_line,spine_movement,items,audio_duration_seconds,audio_status').eq('id', id).eq('user_id', userId).maybeSingle();
  if (error) throw new Error(`brief read failed (${error.code ?? 'unknown'})`);
  const row = data as (Parameters<typeof briefPartsOf>[0] & { audio_duration_seconds: number | null; audio_status: string | null }) | null;
  // Ready means there is audio to open: a quiet brief or one still being spoken has nothing to announce.
  if (row && (row.kind !== 'brief' || row.audio_status !== 'ready')) return null;
  return row ? { script: briefPartsOf(row).join('\n\n'), minutes: minutesOf(row.audio_duration_seconds) } : null;
}

const defaultModel: NotificationModel = (system, user) =>
  claudeJsonCompletion<NotificationResult>(system, user, { maxTokens: 500, model: config.anthropic.cookBModel });

export function makeNotificationsRouter(deps: Partial<NotificationsDeps> = {}): Router {
  const d: NotificationsDeps = { model: defaultModel, checkSpend: checkDailySpend, recordSpend, writeTeaser: writeTeaserEngine, loadReady: loadReadyItem, log: (line) => console.log(line), now: () => Date.now(), ...deps };
  const notificationsRouter = Router();

  /**
   * POST /notifications/generate
   * Body: { userId: string }
   *
   * Builds a personalized weekly notification (morning + evening variants) that
   * references something specific from the user's last week, so iOS can schedule
   * it at the receptive window. Returns both variants.
   */
  notificationsRouter.post('/generate', async (req, res) => {
    const { userId } = req.body ?? {};
    if (!userId) return res.status(400).json({ error: 'userId required' });

    try {
      // The cap comes first: over it, no model is called (BEA.4).
      const spend = await d.checkSpend(userId);
      if (!spend.allowed) return res.status(429).json(spendLimitedBody(spend));

      const sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

      const [obsRes, insRes, epRes, userRes] = await Promise.all([
        supabase
          .from(Tables.OBSERVATIONS)
          .select('content, observation_date')
          .eq('user_id', userId)
          .gte('observation_date', sinceIso)
          .order('observation_date', { ascending: false })
          .limit(40),
        supabase
          .from(Tables.INSIGHTS)
          .select('title, content, created_at')
          .eq('user_id', userId)
          .gte('updated_at', sinceIso)
          .order('updated_at', { ascending: false })
          .limit(10),
        supabase
          .from(Tables.PODCAST_EPISODES)
          .select('title, summary, created_at')
          .eq('user_id', userId)
          .eq('status', 'ready')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase.from(Tables.USERS).select('id').eq('id', userId).maybeSingle(),
      ]);

      if (!userRes.data) return res.status(404).json({ error: 'user not found' });

      const observations = (obsRes.data ?? []) as { content: string; observation_date: string }[];
      const insights = (insRes.data ?? []) as { title: string; content: string }[];
      const episode = epRes.data as { title: string; summary: string } | null;

      const obsBlock = observations.length
        ? `# This week's observations\n${observations.map((o) => `- (${o.observation_date.slice(0, 10)}) ${o.content}`).join('\n')}`
        : '# This week\'s observations\n(none)';
      const insBlock = insights.length
        ? `# Recent insights\n${insights.map((i) => `- ${i.title}: ${i.content}`).join('\n')}`
        : '# Recent insights\n(none)';
      const epBlock = episode
        ? `# Latest episode\n${episode.title}\n${episode.summary ?? ''}`
        : '# Latest episode\n(none yet)';

      const userMessage = `${obsBlock}\n\n${insBlock}\n\n${epBlock}\n\nWrite the morning and evening notification variants. Anchor on the single most specific, resonant detail. Return STRICT JSON.`;

      const { data, usage } = await d.model(NOTIFICATION_SYSTEM_PROMPT, userMessage);
      await d.recordSpend(userId, 'notification', usageLines([{ model: config.anthropic.cookBModel, usage }]));

      // Defensive normalization
      const clean = (v: Partial<NotificationVariant> | undefined): NotificationVariant => ({
        title: typeof v?.title === 'string' ? v.title : 'A note about your week',
        body: typeof v?.body === 'string' ? v.body : 'Want to hear what I noticed?',
      });

      return res.json({
        morning: clean(data.morning),
        evening: clean(data.evening),
        referenced: data.referenced ?? null,
        hadData: observations.length > 0 || insights.length > 0 || !!episode,
      });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * POST /notifications/teaser { userId, kind: 'episode' | 'brief', id } (change 52, F157)
   * 200 { title, body, source: 'model' | 'plain' }: the words for the "it's ready" push.
   * Always answers words for a ready item: over the spend cap, or when nothing the model
   * wrote passed the checks, they are the plain line (no model is called over the cap).
   * 404 when the item is not this person's or not ready. Stores nothing; logs counts only.
   */
  // PR #173 review, finding 9. The backend's sender retries, and each fresh teaser is up to six model
  // calls. So: one teaser per item (the dedupe key is the person, the kind and the item's id) — a
  // repeat inside TEASER_KEEP_MS answers the same words and calls nothing, and a repeat while the
  // first is still being written waits for it; and at most TEASER_WRITES_PER_HOUR fresh teasers per
  // person an hour, the plain line after that. Held in this process's memory: a restart forgets it,
  // which costs at most one more teaser per item (the backend's own notification_log is what
  // stops a second push).
  const written = new Map<string, { at: number; words: TeaserWords }>();
  const writing = new Map<string, Promise<TeaserWords>>();
  const starts = new Map<string, number[]>();
  const remember = (key: string, words: TeaserWords, at: number) => {
    written.set(key, { at, words });
    // Oldest out first (a Map keeps insertion order).
    while (written.size > TEASERS_KEPT) written.delete(written.keys().next().value as string);
  };

  notificationsRouter.post('/teaser', async (req, res) => {
    const { userId, kind, id } = req.body ?? {};
    if (typeof userId !== 'string' || !UUID.test(userId) || (kind !== 'episode' && kind !== 'brief') || typeof id !== 'string' || !UUID.test(id)) {
      return res.status(400).json({ error: 'userId, kind (episode | brief) and id required' });
    }
    const key = `${userId.toLowerCase()}:${kind}:${id.toLowerCase()}`;
    try {
      const item = await d.loadReady(userId, kind, id);
      if (!item) return res.status(404).json({ error: 'not found' });
      const now = d.now();
      const had = written.get(key);
      if (had && now - had.at < TEASER_KEEP_MS) {
        d.log(`[teaser] kind=${kind} source=${had.words.source} writer_calls=0 privacy_calls=0 guard_calls=0 usd=0.000000 reason=repeat`);
        return res.json(had.words);
      }
      const running = writing.get(key);
      if (running) return res.json(await running);
      const spend = await d.checkSpend(userId);
      if (!spend.allowed) {
        d.log(`[teaser] kind=${kind} source=plain writer_calls=0 privacy_calls=0 guard_calls=0 usd=0.000000 reason=spend cap`);
        return res.json({ ...plainTeaser(kind, item.minutes), source: 'plain' });
      }
      const recent = (starts.get(userId.toLowerCase()) ?? []).filter((t) => now - t < 60 * 60 * 1000);
      if (recent.length >= TEASER_WRITES_PER_HOUR) {
        starts.set(userId.toLowerCase(), recent);
        d.log(`[teaser] kind=${kind} source=plain writer_calls=0 privacy_calls=0 guard_calls=0 usd=0.000000 reason=rate limit`);
        return res.json({ ...plainTeaser(kind, item.minutes), source: 'plain' });
      }
      starts.set(userId.toLowerCase(), [...recent, now]);
      const work = (async (): Promise<TeaserWords> => {
        const r = await d.writeTeaser({ kind, script: item.script, minutes: item.minutes, asOf: new Date(now).toISOString().slice(0, 10) });
        const words: TeaserWords = { title: r.title, body: r.body, source: r.source };
        // Kept before the spend is written: a failed ledger write must not make the caller's retry pay again.
        remember(key, words, now);
        try {
          await d.recordSpend(userId, 'notification', r.cost);
        } catch (err) {
          d.log(`[teaser] kind=${kind} spend not recorded code=${(err as { code?: unknown } | null)?.code ?? 'unknown'}`);
        }
        d.log(teaserLogLine(kind, r));
        return words;
      })();
      writing.set(key, work);
      try {
        return res.json(await work);
      } finally {
        writing.delete(key);
      }
    } catch (err) {
      // The message can carry a database code, never content; the caller falls back to its own plain line.
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return notificationsRouter;
}

export const notificationsRouter = makeNotificationsRouter();
