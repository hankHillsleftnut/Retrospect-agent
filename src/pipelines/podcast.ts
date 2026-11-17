import { completeDocument } from '../brain/complete-document';
import { redactForgotten } from '../forget/marks';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { config } from '../config';
import { chatCompletion, jsonChatCompletion } from '../services/openai';
import { claudeCompletion } from '../services/anthropic';
import { generateEmbedding } from '../services/embeddings';
import { textToSpeechOrPlain, spokenEpisode, estimateDuration, VOICE_PERSONAS, type EpisodeTimings, type EpisodeTts } from '../services/elevenlabs';
import { episodeAudioPath, legacyPublicAudioUrl, storeEpisodeAudio } from '../services/audio-storage';
import { CURRENT_CONTEXT_OUTLINE_SYSTEM_PROMPT } from '../prompts/current-context-outline';
import { FINAL_TRANSCRIPT_SYSTEM_PROMPT, PERSONA_PROMPT_STYLES } from '../prompts/final-transcript';
import {
  EPISODE_SUMMARY_SYSTEM_PROMPT,
  EPISODE_TITLE_DESC_SYSTEM_PROMPT,
} from '../prompts/episode-summary';
import { runPodcastAgent } from '../agents/podcast-agent';
import { runPodcastV2 } from './podcast-v2';
import type { EpisodePlan } from '../planner/plan';
import { Trace, TraceTrigger, costLines, type CostLine } from './trace';
import { assertFitToSpeak, fitToSpeak, scriptIssues } from '../writer/spoken-check';
import { formatUnderstanding, loadUnderstanding } from '../questions/understanding';
import type {
  DbGoal,
  DbInsight,
  DbObservation,
  DbPodcastEpisode,
  DbRawContent,
  DbUser,
  DbUserPreferences,
  DbUserUnderstanding,
  DbEpisodeFeedback,
  OutlineV1,
  OutlineV2,
  UserUnderstandingDocument,
  VoicePersona,
} from '../types';

export interface PodcastOptions {
  userId: string;
  kind?: 'weekly' | 'first';
  daysBack?: number;
  skipTTS?: boolean;
  dryRun?: boolean;
  triggeredBy?: TraceTrigger;
  persona?: VoicePersona;
  notes?: string;
  /**
   * If provided, skip Pass A and use this outline.
   * If outlineV2 is also provided, also skip Pass B.
   */
  outlineV1?: OutlineV1;
  outlineV2?: OutlineV2;
  parentRunId?: string | null;
}

/**
 * What a run came to (BEA.8). 'made' is an episode; the other two are states,
 * not errors: nothing cleared the bar to be said, or the fact check cut every
 * sentence. Only the planner (v2) can end in them.
 */
export type EpisodeOutcome = 'made' | 'quiet_week' | 'nothing_safe_to_say';

export interface PodcastResult {
  outcome: EpisodeOutcome;
  traceId: string | null;
  episodeId: string | null;
  /** The old path's outlines; absent when the episode came from the planner (v2). */
  outlineV1?: OutlineV1;
  outlineV2?: OutlineV2;
  /** The new path (W6.4): what was planned and what the fact check cut. */
  v2?: { plan: EpisodePlan; guard: { sentences: number; kept: number; cut: number } };
  script: string;
  /** The object path in the private bucket; routes sign a link from it (BEA.7). */
  audioPath: string | null;
  /** The public URL old app versions read, until X07. */
  audioUrl: string | null;
  summary: string;
  title: string;
  description: string;
  mood: string;
  durationSeconds: number;
  /** Where the money went: provider, model, calls, tokens, price. */
  cost: CostLine[];
}

/** EPISODE_PLANNER=v2 for everyone, or EPISODE_PLANNER_V2_USERS=<id,id> for a few. */
export function plannerV2For(userId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.EPISODE_PLANNER === 'v2') return true;
  return (env.EPISODE_PLANNER_V2_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean).includes(userId);
}

// ============================================
// Cook A — Current-Context Outline
// ============================================
async function cookA(input: {
  goals: DbGoal[];
  insights: DbInsight[];
  observations: DbObservation[];
  onboardingProfile: DbRawContent | null;
  userUnderstanding: UserUnderstandingDocument | null;
  voicePersona: VoicePersona | null;
  /** Evidence-backed answers (question store). Empty string when unavailable. */
  knownBlock?: string;
  trace: Trace;
}): Promise<OutlineV1> {
  const goalLines = input.goals.map(
    (g) => `- [${g.id}] "${g.title}"${g.description ? `: ${g.description}` : ''}`
  );
  const insightLines = input.insights.map(
    (i) => `- [${i.id}] (${i.created_at.slice(0, 10)}) "${i.title}": ${i.content}\n    Evidence: ${i.evidence_summary}\n    Goal: ${i.goal_id}`
  );
  const observationLines = input.observations.slice(0, 60).map(
    (o) => `- [${o.id}] (goal: ${o.goal_id ?? 'unassigned'}, ${o.observation_date.slice(0, 10)}) ${o.content}`
  );

  const foundationBlock = formatOnboardingFoundation(
    input.onboardingProfile,
    input.voicePersona
  );

  const understandingBlock = formatUserUnderstanding(input.userUnderstanding);

  const userMessage = `${understandingBlock}
${input.knownBlock ? `\n${input.knownBlock}\n` : ''}
${foundationBlock}

# Active Goals
${goalLines.join('\n') || '(none)'}

# Recent Insights (last 2 weeks)
${insightLines.join('\n') || '(none)'}

# Recent Observations (last 2 weeks)
${observationLines.join('\n') || '(none)'}

Produce the structured OutlineV1 JSON. Use the User Understanding Document as the model of who this person is; use the recent insights and observations to decide what's alive right now and worth surfacing this week.`;

  const { data, usage } = await jsonChatCompletion<OutlineV1>(
    CURRENT_CONTEXT_OUTLINE_SYSTEM_PROMPT,
    userMessage,
    { temperature: 0.4, maxTokens: 4096, model: config.openai.cookAModel }
  );
  input.trace.addCost(
    {
      openai_tokens_input: usage.promptTokens,
      openai_tokens_output: usage.completionTokens,
    },
    config.openai.cookAModel
  );
  input.trace.setOutlineV1(data);
  return data;
}

// ============================================
// Cook C — Final Transcript
// ============================================
async function cookC(input: {
  outline: OutlineV2;
  preferences: DbUserPreferences | null;
  unprocessedFeedback: { date: string; text: string }[];
  onboardingProfile: DbRawContent | null;
  voicePersona: VoicePersona | null;
  episodeNumber: number;
  /** Evidence-backed answers (question store). Empty string when unavailable. */
  knownBlock?: string;
  trace: Trace;
}): Promise<string> {
  const prefsBlock = input.preferences
    ? `tone: ${input.preferences.tone ?? '(none)'}
trusted_voice_description: ${input.preferences.trusted_voice_description ?? '(none)'}
focus_areas: ${input.preferences.focus_areas.join(', ') || '(none)'}
avoid_topics: ${input.preferences.avoid_topics.join(', ') || '(none)'}
recent directives:
${input.preferences.directives.slice(-10).reverse().map((d) => `  - (${d.date.slice(0, 10)}) ${d.text}`).join('\n') || '  (none)'}`
    : '(no preferences set)';

  const feedbackBlock = input.unprocessedFeedback.length > 0
    ? `\n\n# Unprocessed Feedback\n${input.unprocessedFeedback.map((f) => `  - (${f.date.slice(0, 10)}) ${f.text}`).join('\n')}`
    : '';

  const foundationBlock = formatOnboardingFoundation(
    input.onboardingProfile,
    input.voicePersona
  );

  const personaStyle = PERSONA_PROMPT_STYLES[input.voicePersona ?? 'thoughtful_friend']
    ?? PERSONA_PROMPT_STYLES['thoughtful_friend'];

  const userMessage = `${foundationBlock}

# User Preferences
${prefsBlock}${feedbackBlock}

# Voice Persona Style
${personaStyle}

# Episode Context
episode_number: ${input.episodeNumber}
mode: ${input.episodeNumber <= 2 ? 'QUESTION_MODE — ask and affirm, do not assert' : 'ASSERTION_MODE — make claims, challenge, push forward'}

# Enriched Outline (from Cook B)
${JSON.stringify(input.outline, null, 2)}
${input.knownBlock ? `\n${input.knownBlock}\n` : ''}
Write the final podcast script now. Honor the notRealizedYet hints — set up the pieces, don't name the realization.`;

  const { text, usage } = await claudeCompletion(FINAL_TRANSCRIPT_SYSTEM_PROMPT, userMessage, {
    temperature: 0.7,
    maxTokens: 6000,
    model: config.anthropic.cookCModel,
  });
  input.trace.addCost(
    {
      anthropic_tokens_input: usage.inputTokens,
      anthropic_tokens_output: usage.outputTokens,
    },
    config.anthropic.cookCModel
  );
  input.trace.setFinalScript(text);
  return text;
}

// ============================================
// Helpers
// ============================================
async function loadContext(userId: string, daysBack: number) {
  const sinceIso = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString();
  const [
    userRes,
    goalsRes,
    insightsRes,
    observationsRes,
    prefsRes,
    feedbackRes,
    lastEpisodeRes,
    onboardingRes,
    understandingRes,
  ] = await Promise.all([
    supabase.from(Tables.USERS).select('*').eq('id', userId).maybeSingle(),
    supabase.from(Tables.GOALS).select('*').eq('user_id', userId).eq('is_active', true),
    supabase
      .from(Tables.INSIGHTS)
      .select('*')
      .eq('user_id', userId)
      .gte('updated_at', sinceIso)
      .order('updated_at', { ascending: false }),
    supabase
      .from(Tables.OBSERVATIONS)
      .select('*')
      .eq('user_id', userId)
      .gte('observation_date', sinceIso)
      .order('observation_date', { ascending: false }),
    supabase.from(Tables.USER_PREFERENCES).select('*').eq('user_id', userId).maybeSingle(),
    supabase
      .from(Tables.EPISODE_FEEDBACK)
      .select('*')
      .eq('user_id', userId)
      .eq('processed', false)
      .order('created_at', { ascending: false })
      .limit(10),
    supabase
      .from(Tables.PODCAST_EPISODES)
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'ready')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from(Tables.RAW_CONTENT)
      .select('*')
      .eq('user_id', userId)
      .eq('content_type', 'onboarding_profile')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from(Tables.USER_UNDERSTANDING)
      .select('*')
      .eq('user_id', userId)
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  // The thin-data check below reads these four as "nothing there". A failed read must
  // not pass for an empty one: it would be recorded as a quiet week and never retried (BR.quiet).
  for (const [name, res] of [['insights', insightsRes], ['observations', observationsRes], ['onboarding profile', onboardingRes], ['understanding', understandingRes]] as const) {
    if (res.error) throw new Error(`could not read ${name} code=${res.error.code ?? 'unknown'}`);
  }
  const understanding = (understandingRes.data ?? null) as DbUserUnderstanding | null;

  return {
    user: (userRes.data ?? null) as DbUser | null,
    goals: (goalsRes.data ?? []) as DbGoal[],
    insights: (insightsRes.data ?? []) as DbInsight[],
    observations: (observationsRes.data ?? []) as DbObservation[],
    preferences: (prefsRes.data ?? null) as DbUserPreferences | null,
    unprocessedFeedback: ((feedbackRes.data ?? []) as DbEpisodeFeedback[]).map((f) => ({
      date: f.created_at,
      text: f.feedback_text,
      id: f.id,
    })),
    lastEpisode: (lastEpisodeRes.data ?? null) as DbPodcastEpisode | null,
    onboardingProfile: (onboardingRes.data ?? null) as DbRawContent | null,
    userUnderstanding: understanding,
    userUnderstandingDocument: completeDocument(understanding?.document as Partial<UserUnderstandingDocument> | null),
  };
}

export function formatUserUnderstanding(stored: UserUnderstandingDocument | null): string {
  // BR.forget-mark: lines that rest on a forgotten claim never reach the writer; the redaction lives here so no caller can skip it.
  const doc = stored && (redactForgotten(stored).doc as UserUnderstandingDocument);
  if (!doc) {
    return `# USER UNDERSTANDING DOCUMENT
(none yet — Cook 0 has not produced a document for this user. Fall back to deriving identity from observations + onboarding.)`;
  }

  const goalsBlock = doc.active_goals
    .map((g) => `  - "${g.title}" — ${g.what_its_really_about}`)
    .join('\n');
  const tensionsBlock = doc.live_tensions.map((t) => `  - ${t}`).join('\n');
  const emergingBlock = doc.emerging_dimensions
    .map((d) => `  - [${d.label}] ${d.content}`)
    .join('\n');

  return `# USER UNDERSTANDING DOCUMENT
This is the agent's compressed, current model of who this user is. Use it as the LENS for what matters; do not re-derive who they are from observations. Recent insights and observations tell you what is alive RIGHT NOW — this document tells you who is experiencing it.

## Identity Core
${doc.identity_core || '(empty)'}

## Active Goals
${goalsBlock || '  (none)'}

## Behavioral Patterns
${doc.behavioral_patterns || '(empty)'}

## Emotional Baseline
${doc.emotional_baseline || '(empty)'}

## Live Tensions
${tensionsBlock || '  (none)'}

## Track Record
${doc.track_record || '(empty)'}

## Forward Focus
${doc.forward_focus || '(empty)'}

## Emerging Dimensions
${emergingBlock || '  (none)'}`;
}

function formatOnboardingFoundation(
  onboardingProfile: DbRawContent | null,
  voicePersona: VoicePersona | null
): string {
  if (!onboardingProfile) {
    return `# Foundational Onboarding Profile
(none yet)`;
  }

  const metadata = onboardingProfile.metadata
    ? `\nmetadata: ${JSON.stringify(onboardingProfile.metadata).slice(0, 1200)}`
    : '';

  return `# Foundational Onboarding Profile
This is the user's first self-description inside Retrospect. Treat it as the foundation for interpreting what matters to them, what they are trying to become, what they are afraid of, and what would make the product feel personally intelligent.
Do not merely recap it. Use it to decide what evidence feels meaningful, what tone will land, and which patterns should become part of the person's first impression of Retrospect.
voice_persona: ${voicePersona ?? '(not set)'}
raw_content_id: ${onboardingProfile.id}
created_at: ${onboardingProfile.created_at}${metadata}

${onboardingProfile.content.slice(0, 8000)}`;
}

// ============================================
// Main pipeline
// ============================================
/** The old writer with too little to say anything from: no episode, no model call, trace completed. */
function quietResult(trace: Trace): PodcastResult {
  return {
    outcome: 'quiet_week', traceId: trace.id, episodeId: null, script: '', audioPath: null, audioUrl: null, summary: '', title: '', description: '',
    mood: 'reflective', durationSeconds: 0, cost: costLines(trace.snapshot().cost_breakdown),
  };
}

/** The legacy writer's model and voice calls, injectable so its outcomes can be tested (BR.timings). Defaults are the real ones. */
export interface PodcastDeps {
  script: typeof cookC;
  titleDesc: (system: string, user: string) => ReturnType<typeof jsonChatCompletion<{ title: string; description: string; mood: string }>>;
  summarise: (system: string, user: string) => ReturnType<typeof chatCompletion>;
  embed: typeof generateEmbedding;
  tts: EpisodeTts;
}

export const defaultPodcastDeps: PodcastDeps = {
  script: cookC,
  titleDesc: (system, user) => jsonChatCompletion(system, user, { temperature: 0.6, maxTokens: 256 }),
  summarise: (system, user) => chatCompletion(system, user, { temperature: 0.4, maxTokens: 600 }),
  embed: generateEmbedding,
  tts: textToSpeechOrPlain,
};

/** The script as it may be spoken: untouched when clean, repaired when not, refused when nothing is left. */
export function speakable(written: string): string {
  if (scriptIssues(written).length === 0) return written;
  const { script, removed } = fitToSpeak(written);
  console.warn(`[podcast] script repaired before audio: removed=${removed.length}`);
  if (!script.trim()) throw new Error('The script had nothing fit to speak.');
  assertFitToSpeak(script);
  return script;
}

export async function runPodcast(options: PodcastOptions, deps: PodcastDeps = defaultPodcastDeps): Promise<PodcastResult> {
  // W6.4: the planner + writer + fact check, per person, off by default.
  if (plannerV2For(options.userId)) {
    return runPodcastV2(options);
  }
  const daysBack = options.daysBack ?? 14;
  const trace = options.dryRun
    ? Trace.memoryOnly()
    : await Trace.start({
        userId: options.userId,
        kind: 'podcast',
        triggeredBy: options.triggeredBy ?? 'manual',
        parentRunId: options.parentRunId ?? null,
        notes: options.notes,
      });

  try {
    const ctx = await loadContext(options.userId, daysBack);

    // Evidence-backed answers to the canonical questions, and the parts of
    // their life to stay silent about. Off unless ANSWERS_IN_EPISODES is set,
    // and empty whenever the question store has nothing, so episodes are
    // unchanged until it is switched on and filled. A failure here never
    // costs the episode.
    let knownBlock = '';
    if (process.env.ANSWERS_IN_EPISODES === 'true') {
      try {
        knownBlock = formatUnderstanding(await loadUnderstanding(options.userId));
      } catch (err) {
        console.warn(`[podcast] question store unavailable: ${(err as Error).message}`);
      }
    }

    if (!options.dryRun && trace.id) {
      await supabase
        .from(Tables.PIPELINE_RUN_TRACES)
        .update({
          inputs_snapshot: {
            daysBack,
            active_goal_ids: ctx.goals.map((g) => g.id),
            insight_ids: ctx.insights.map((i) => i.id),
            observation_ids: ctx.observations.map((o) => o.id),
            unprocessed_feedback_ids: ctx.unprocessedFeedback.map((f) => f.id),
            preferences_present: !!ctx.preferences,
            last_episode_id: ctx.lastEpisode?.id ?? null,
            onboarding_profile_id: ctx.onboardingProfile?.id ?? null,
            user_understanding_version: ctx.userUnderstanding?.version ?? null,
            persona: options.persona ?? ctx.user?.voice_persona ?? null,
            skipTTS: !!options.skipTTS,
            known_answers_block: knownBlock || null,
          },
        })
        .eq('id', trace.id);
    }

    // Nothing to work from yet: a quiet week, not a failure (BR.quiet). The trace
    // completes and the result says so, so the onboarding pipeline records it once
    // instead of trying again every tick, the way planner v2's quiet_week is handled.
    if (
      ctx.insights.length === 0 &&
      ctx.observations.length === 0 &&
      !ctx.onboardingProfile &&
      !ctx.userUnderstandingDocument &&
      !options.outlineV1
    ) {
      await trace.complete();
      return quietResult(trace);
    }

    // PASS A — Cook A
    const outlineV1 =
      options.outlineV1 ??
      (await cookA({
        goals: ctx.goals,
        insights: ctx.insights,
        observations: ctx.observations,
        onboardingProfile: ctx.onboardingProfile,
        userUnderstanding: ctx.userUnderstandingDocument,
        voicePersona: ctx.user?.voice_persona ?? null,
        knownBlock,
        trace,
      }));
    trace.setOutlineV1(outlineV1);

    // PASS B — Cook B (agent)
    const outlineV2 =
      options.outlineV2 ??
      (await runPodcastAgent({
        userId: options.userId,
        outlineV1,
        preferences: ctx.preferences,
        unprocessedFeedback: ctx.unprocessedFeedback.map(({ date, text }) => ({ date, text })),
        onboardingProfile: ctx.onboardingProfile,
        voicePersona: ctx.user?.voice_persona ?? null,
        trace,
      }));
    trace.setOutlineV2(outlineV2);

    // Fetch episode number before Cook C so the prompt knows which episode this is
    const { count: priorEpisodeCount } = await supabase
      .from(Tables.PODCAST_EPISODES)
      .select('*', { count: 'exact', head: true })
      .eq('user_id', options.userId)
      .eq('status', 'ready');
    const episodeNumber = (priorEpisodeCount ?? 0) + 1;

    // PASS C — Cook C
    const written = await deps.script({
      outline: outlineV2,
      preferences: ctx.preferences,
      unprocessedFeedback: ctx.unprocessedFeedback.map(({ date, text }) => ({ date, text })),
      onboardingProfile: ctx.onboardingProfile,
      voicePersona: ctx.user?.voice_persona ?? null,
      episodeNumber,
      knownBlock,
      trace,
    });
    // Change 14: this writer isn't checked line by line, so its script is repaired here: sentences that
    // read out internals ("45% sure, from 2 independent sources") and a last sentence that never
    // finishes are dropped. A clean script is left exactly as written. Counts only in the log.
    const script = speakable(written);
    // The trace keeps what was spoken and saved, not the writer's raw draft (#170).
    trace.setFinalScript(script);

    // Pick persona
    let persona: VoicePersona = options.persona ?? 'thoughtful_friend';
    if (!options.persona && ctx.user?.voice_persona && ctx.user.voice_persona in VOICE_PERSONAS) {
      persona = ctx.user.voice_persona as VoicePersona;
    }

    // The title, the summary and the audio each need only the script, so they are made together
    // (audit C17): one after another they added 5 to 15 s to the wait for a first episode. If one
    // fails the episode fails as before, once the other two have settled; what they cost is still counted.
    const speaking = !options.skipTTS && !options.dryRun;
    const [titled, summarised, spokenRes] = await Promise.allSettled([
      // Title / description / mood
      deps.titleDesc(
        EPISODE_TITLE_DESC_SYSTEM_PROMPT,
        `Theme: "${outlineV2.theme}"\n\nScript preview:\n${script.slice(0, 600)}`
      ),
      // Summary (will be embedded and saved)
      deps.summarise(
        EPISODE_SUMMARY_SYSTEM_PROMPT,
        `Theme: ${outlineV2.theme}\n\nScript:\n${script}`
      ),
      speaking ? deps.tts(script, { persona }) : Promise.resolve(null),
    ]);
    if (titled.status === 'fulfilled') {
      trace.addCost(
        {
          openai_tokens_input: titled.value.usage.promptTokens,
          openai_tokens_output: titled.value.usage.completionTokens,
        },
        config.openai.chatModel
      );
    }
    if (summarised.status === 'fulfilled') {
      trace.addCost(
        {
          openai_tokens_input: summarised.value.usage.promptTokens,
          openai_tokens_output: summarised.value.usage.completionTokens,
        },
        config.openai.chatModel
      );
    }
    // TTS: the object path is what is kept; the public URL only for app versions before X07 (BEA.7).
    let audioPath: string | null = null;
    let durationSeconds = estimateDuration(script);
    let timings: EpisodeTimings | null = null;
    let audioBuf: Buffer | null = null;
    if (spokenRes.status === 'fulfilled' && spokenRes.value !== null) {
      const spoken = spokenEpisode(spokenRes.value);
      timings = spoken.timings;
      if (spoken.audio.length === 0) {
        console.warn('[podcast] TTS returned empty buffer — the episode will have no audio');
      } else {
        // The audio was made and is paid for, whether or not the title or summary came back.
        trace.addCost({ elevenlabs_chars: script.length });
        audioBuf = spoken.audio;
      }
    }
    // The first failure, in the order the steps used to run.
    for (const r of [titled, summarised, spokenRes]) if (r.status === 'rejected') throw r.reason;
    const titleDesc = (titled as PromiseFulfilledResult<Awaited<ReturnType<typeof deps.titleDesc>>>).value.data;
    const summary = (summarised as PromiseFulfilledResult<Awaited<ReturnType<typeof deps.summarise>>>).value.text.trim();
    trace.setEpisodeSummary(summary);
    if (audioBuf) {
      audioPath = await storeEpisodeAudio(episodeAudioPath(options.userId, trace.id ?? Date.now().toString()), audioBuf);
    }
    const audioUrl = audioPath ? legacyPublicAudioUrl(audioPath) : null;
    trace.setAudioUrl(audioUrl);

    // Persist episode (unless dry-run)
    let episodeId: string | null = null;
    if (!options.dryRun) {
      const summaryEmbedding = await deps.embed(summary);

      const { data: episode, error: epErr } = await supabase
        .from(Tables.PODCAST_EPISODES)
        .insert({
          user_id: options.userId,
          title: titleDesc.title,
          description: titleDesc.description,
          script,
          audio_path: audioPath,
          audio_url: audioUrl,
          duration_seconds: durationSeconds,
          mood: titleDesc.mood,
          generation_type: options.kind ?? 'weekly',
          status: 'ready',
          insight_ids: outlineV2.segments.flatMap((s) => s.insightIds ?? []),
          goal_ids: ctx.goals.map((g) => g.id),
          outline: outlineV2 as unknown as Record<string, unknown>,
          research_citations: outlineV2.researchFindings.flatMap((r) => r.citations),
          episode_number: episodeNumber,
          covers_period_start: new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000).toISOString(),
          covers_period_end: new Date().toISOString(),
          previous_episode_id: ctx.lastEpisode?.id ?? null,
          topics_covered: outlineV2.segments.map((s) => s.title),
          summary,
          summary_embedding: summaryEmbedding,
          metadata: {
            word_count: script.split(/\s+/).length,
            voice_persona: persona,
            onboarding_profile_id: ctx.onboardingProfile?.id ?? null,
            tool_call_count: trace.snapshot().agent_tool_calls.length,
            ...(timings ? { timings } : {}),
          },
        })
        .select()
        .single();

      if (epErr) throw new Error(`Insert podcast episode failed: ${epErr.message}`);
      episodeId = episode!.id;
      trace.setEpisodeId(episodeId!);

      // Mark feedback as processed
      const feedbackIds = ctx.unprocessedFeedback.map((f) => f.id);
      if (feedbackIds.length > 0) {
        await supabase
          .from(Tables.EPISODE_FEEDBACK)
          .update({ processed: true })
          .in('id', feedbackIds);

        // Append the feedback as directives to user_preferences
        const directives = ctx.unprocessedFeedback.map((f) => ({
          date: f.date,
          text: f.text,
          source: 'feedback' as const,
        }));
        if (ctx.preferences) {
          await supabase
            .from(Tables.USER_PREFERENCES)
            .update({
              directives: [...(ctx.preferences.directives ?? []), ...directives],
            })
            .eq('id', ctx.preferences.id);
        } else {
          await supabase.from(Tables.USER_PREFERENCES).insert({
            user_id: options.userId,
            directives,
          });
        }
      }
    }

    await trace.complete();

    return {
      outcome: 'made',
      traceId: trace.id,
      episodeId,
      outlineV1,
      outlineV2,
      script,
      audioPath,
      audioUrl,
      summary,
      title: titleDesc.title,
      description: titleDesc.description,
      mood: titleDesc.mood,
      durationSeconds,
      cost: costLines(trace.snapshot().cost_breakdown),
    };
  } catch (err) {
    await trace.fail(err);
    throw err;
  }
}
