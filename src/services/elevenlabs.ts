import { config } from '../config';
import type { VoicePersona } from '../types';
import { measureSeconds, stripFrameMetadata } from '../briefs/brief-audio';

const TTS_URL_BASE = 'https://api.elevenlabs.io/v1/text-to-speech';

// eleven_v3 hard limit per request
const V3_CHAR_LIMIT = 5000;

export const VOICE_PERSONAS: Record<
  VoicePersona,
  { displayName: string; voiceId: string; stability: number; style: number }
> = {
  thoughtful_friend: {
    displayName: 'Thoughtful Friend',
    voiceId: 'l4Coq6695JDX9xtLqXDE',
    stability: 0.3,
    style: 0.4,
  },
  wise_mentor: {
    displayName: 'Wise Mentor',
    voiceId: 'l4Coq6695JDX9xtLqXDE',
    stability: 0.5,
    style: 0.2,
  },
  energetic_host: {
    displayName: 'Energetic Host',
    voiceId: 'l4Coq6695JDX9xtLqXDE',
    stability: 0.2,
    style: 0.6,
  },
};

export function getPersonaConfig(persona: VoicePersona) {
  return VOICE_PERSONAS[persona];
}

export function estimateDuration(script: string): number {
  const words = script.split(/\s+/).filter(Boolean).length;
  return Math.round((words / 150) * 60);
}

export interface TtsOptions {
  persona?: VoicePersona;
  voiceId?: string;
  modelId?: string;
}

/**
 * Split text into chunks of at most maxChars, breaking only at sentence
 * boundaries (. ! ?) to avoid mid-sentence cuts in the audio.
 */
function chunkScript(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxChars) {
    // Find the last sentence boundary within the limit
    const slice = remaining.slice(0, maxChars);
    const lastBoundary = Math.max(
      slice.lastIndexOf('. '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('? '),
      slice.lastIndexOf('.\n'),
    );

    const cutAt = lastBoundary > 0 ? lastBoundary + 1 : maxChars;
    chunks.push(remaining.slice(0, cutAt).trim());
    remaining = remaining.slice(cutAt).trim();
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

/** The chunks with where each one starts in the full script (chunkScript trims, so the offsets are found, not summed). */
function chunkScriptWithOffsets(text: string, maxChars: number): Array<{ text: string; at: number }> {
  let cursor = 0;
  return chunkScript(text, maxChars).map((chunk) => {
    const at = text.indexOf(chunk, cursor);
    if (at < 0) throw new Error('chunk not found in the script');
    cursor = at + chunk.length;
    return { text: chunk, at };
  });
}

function voiceSettings(stability: number, style: number) {
  return { stability, similarity_boost: 0.75, style, speed: 1.15, use_speaker_boost: true };
}

async function ttsChunk(
  text: string,
  voiceId: string,
  modelId: string,
  stability: number,
  style: number,
  apiKey: string,
): Promise<Buffer> {
  const res = await fetch(`${TTS_URL_BASE}/${voiceId}`, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text,
      model_id: modelId,
      voice_settings: voiceSettings(stability, style),
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ElevenLabs TTS failed (${res.status}): ${errText.slice(0, 300)}`);
  }

  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}

function resolveVoice(options: TtsOptions) {
  const modelId = options.modelId ?? config.elevenlabs.modelId;
  const persona = options.persona ?? 'thoughtful_friend';
  const personaConfig = VOICE_PERSONAS[persona];
  const voiceId = options.voiceId ?? (config.elevenlabs.defaultVoiceId || personaConfig.voiceId);
  const charLimit = modelId === 'eleven_v3' ? V3_CHAR_LIMIT : 10000;
  return { modelId, personaConfig, voiceId, charLimit };
}

/**
 * Convert script to MP3 audio buffer. If no API key is configured,
 * returns an empty buffer (useful in --dry-run / dev).
 * Automatically chunks the script for eleven_v3's 5,000 char limit.
 */
export async function textToSpeech(script: string, options: TtsOptions = {}): Promise<Buffer> {
  if (!config.elevenlabs.apiKey) {
    console.warn('[elevenlabs] ELEVENLABS_API_KEY is not set — skipping TTS');
    return Buffer.alloc(0);
  }

  const { modelId, personaConfig, voiceId, charLimit } = resolveVoice(options);
  const chunks = chunkScript(script, charLimit);

  console.log(
    `[elevenlabs] Starting TTS: ${script.length} chars, model=${modelId}, chunks=${chunks.length}, key present (${config.elevenlabs.apiKey.slice(0, 8)}...)`
  );

  const buffers = await Promise.all(
    chunks.map((chunk) =>
      ttsChunk(chunk, voiceId, modelId, personaConfig.stability, personaConfig.style, config.elevenlabs.apiKey)
    )
  );

  return Buffer.concat(buffers);
}

// ── Speech with timestamps (BR.timings) ──────────────────────────────────────

/** Where each word starts: [charStart into the script as sent, seconds into the audio]. */
export type WordStart = [charStart: number, startSeconds: number];

export interface TimedSpeech {
  audio: Buffer;
  /** Empty when the speech carries no timestamps (plain fallback, or no voice). */
  words: WordStart[];
}

/** What the episode row stores in metadata.timings. */
export interface EpisodeTimings { v: 1; words: WordStart[] }

/** The voice a writer is given: timed, or plain (a Buffer) from an older dep. */
export type EpisodeTts = (script: string, options?: TtsOptions) => Promise<TimedSpeech | Buffer>;

interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
}

interface TimedChunk { audio: Buffer; alignment: Alignment | null }

async function ttsChunkTimed(
  text: string,
  voiceId: string,
  modelId: string,
  stability: number,
  style: number,
  apiKey: string,
): Promise<TimedChunk> {
  const res = await fetch(`${TTS_URL_BASE}/${voiceId}/with-timestamps`, {
    method: 'POST',
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ text, model_id: modelId, voice_settings: voiceSettings(stability, style) }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ElevenLabs TTS with-timestamps failed (${res.status}): ${errText.slice(0, 300)}`);
  }
  const json = (await res.json()) as { audio_base64?: string; alignment?: Alignment | null };
  if (typeof json.audio_base64 !== 'string' || json.audio_base64.length === 0) {
    throw new Error('ElevenLabs TTS with-timestamps answered without audio');
  }
  const a = json.alignment;
  const alignment = a && Array.isArray(a.characters) && Array.isArray(a.character_start_times_seconds) && a.characters.length > 0 ? a : null;
  return { audio: Buffer.from(json.audio_base64, 'base64'), alignment };
}

/** The start of each word in one chunk's alignment, in chunk character indexes and chunk seconds. */
function wordStartsOf(alignment: Alignment): WordStart[] {
  const words: WordStart[] = [];
  const chars = alignment.characters;
  const n = Math.min(chars.length, alignment.character_start_times_seconds.length);
  // Index into the chunk text: a multi-character entry (never seen, but allowed) advances by its length.
  let at = 0;
  for (let i = 0; i < n; i++) {
    const c = chars[i]!;
    const prev = i === 0 ? ' ' : chars[i - 1]!;
    if (/\S/.test(c) && /\s$/.test(prev)) words.push([at, alignment.character_start_times_seconds[i]!]);
    at += c.length;
  }
  return words;
}

/**
 * The same speech as textToSpeech, through the with-timestamps door: the audio
 * (the chunks joined, byte for byte as before) and where each word starts.
 * Chunk k's seconds are offset by the measured length of chunks 0..k-1;
 * charStart indexes the full script as sent. A chunk the timed door refuses is
 * spoken plain, and any chunk without an alignment leaves `words` empty: the
 * episode is never lost to timing, and the script is never billed twice.
 * Chunk k+1 may begin mid-word after a hard cut (no sentence boundary within
 * the limit); harmless for lines, whose starts always follow whitespace.
 */
export async function textToSpeechTimed(script: string, options: TtsOptions = {}): Promise<TimedSpeech> {
  if (!config.elevenlabs.apiKey) {
    console.warn('[elevenlabs] ELEVENLABS_API_KEY is not set — skipping TTS');
    return { audio: Buffer.alloc(0), words: [] };
  }
  const { modelId, personaConfig, voiceId, charLimit } = resolveVoice(options);
  const chunks = chunkScriptWithOffsets(script, charLimit);
  console.log(`[elevenlabs] Starting timed TTS: ${script.length} chars, model=${modelId}, chunks=${chunks.length}`);

  const { stability, style } = personaConfig;
  const apiKey = config.elevenlabs.apiKey;
  // A chunk the timed door refuses is spoken through the plain door, so the script is billed once either way.
  const made = await Promise.all(
    chunks.map((c) =>
      ttsChunkTimed(c.text, voiceId, modelId, stability, style, apiKey).catch(async (err: Error): Promise<TimedChunk> => {
        console.warn(`[elevenlabs] timed chunk refused, spoken plain: ${err.message}`);
        return { audio: await ttsChunk(c.text, voiceId, modelId, stability, style, apiKey), alignment: null };
      })
    )
  );
  // Without every chunk's alignment there are no word starts (never a partly lit episode); the audio is whole.
  if (made.some((m) => !m.alignment)) return { audio: Buffer.concat(made.map((m) => m.audio)), words: [] };

  const words: WordStart[] = [];
  let offsetSeconds = 0;
  let lastSeconds = 0;
  for (let k = 0; k < made.length; k++) {
    const { alignment, audio } = made[k]!;
    for (const [at, s] of wordStartsOf(alignment!)) {
      // Never earlier than the word before it: a coarse alignment must not send the lit line backwards.
      lastSeconds = Math.max(lastSeconds, offsetSeconds + s);
      words.push([chunks[k]!.at + at, lastSeconds]);
    }
    if (k < made.length - 1) {
      try {
        offsetSeconds += await measureSeconds(stripFrameMetadata(audio));
      } catch (err) {
        // Paid audio is kept; without a measurable chunk the later starts cannot be placed, so no words.
        console.warn(`[elevenlabs] timed chunk ${k} unmeasurable, no word starts: ${(err as Error).message}`);
        return { audio: Buffer.concat(made.map((m) => m.audio)), words: [] };
      }
    }
  }
  return { audio: Buffer.concat(made.map((m) => m.audio)), words };
}

/**
 * Timed speech when the voice gives timestamps, plain speech otherwise (words
 * empty). The episode is made either way; only the lit lines are lost. The
 * plain re-run happens only when the timed path threw as a whole (both doors
 * down for a chunk); a refused or unmeasurable chunk keeps its paid audio.
 */
export async function textToSpeechOrPlain(script: string, options: TtsOptions = {}): Promise<TimedSpeech> {
  try {
    return await textToSpeechTimed(script, options);
  } catch (err) {
    console.warn(`[elevenlabs] timed TTS failed — falling back to plain TTS: ${(err as Error).message}`);
  }
  return { audio: await textToSpeech(script, options), words: [] };
}

/** The audio and the stored timings (null when there are none) from whatever shape the voice answered. */
export function spokenEpisode(spoken: TimedSpeech | Buffer): { audio: Buffer; timings: EpisodeTimings | null } {
  if (Buffer.isBuffer(spoken)) return { audio: spoken, timings: null };
  return { audio: spoken.audio, timings: spoken.words.length > 0 ? { v: 1, words: spoken.words } : null };
}
