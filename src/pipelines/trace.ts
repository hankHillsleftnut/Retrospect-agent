import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { redactForgotten } from '../forget/marks';
import type { AgentToolCall, CostBreakdown, UserUnderstandingDocument } from '../types';

export type TraceKind = 'ingest' | 'podcast' | 'cookA' | 'cookB' | 'cookC';
export type TraceTrigger = 'manual' | 'cron' | 'http' | 'cli' | 'replay' | 'event';

/**
 * USD per million tokens, keyed by model id.
 *
 * Verified 18 October 2026. Anthropic figures are from Anthropic's own pricing
 * table. OpenAI figures came from third-party aggregators rather than OpenAI's
 * own page — treat them as good but not authoritative, and re-check before
 * relying on an exact number.
 *
 * Keep this table honest. The bug this replaced priced every Anthropic call at
 * Opus rates while all three cooks ran Sonnet (5x over) and every OpenAI call at
 * full rates while Cook A ran a mini model (up to 33x over). The comment in the
 * old code even predicted it: "if we route Cook 0 to a cheaper Sonnet later,
 * swap these constants." Nobody did.
 */
const MODEL_PRICES: Record<string, { in: number; out: number }> = {
  // Anthropic
  'claude-sonnet-4-6': { in: 3.0, out: 15.0 },
  'claude-sonnet-5': { in: 2.0, out: 10.0 },
  'claude-sonnet-5-5': { in: 2.0, out: 10.0 },
  'claude-opus-4-6': { in: 5.0, out: 25.0 },
  'claude-opus-5': { in: 5.0, out: 25.0 },
  'claude-opus-5-5': { in: 4.0, out: 20.0 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
  // OpenAI
  'gpt-4o': { in: 2.5, out: 10.0 },
  'gpt-4o-mini': { in: 0.15, out: 0.6 },
};

/**
 * Used for a model with no entry above. Deliberately set at the top of the
 * current range: an unknown model should make the bill look too big, never too
 * small, and the model name is reported in `unpriced_models` so it gets fixed.
 */
const FALLBACK_PRICE = { in: 5.0, out: 25.0 };

/** text-embedding-3-large, USD per million tokens. */
const EMBEDDING_PRICE_PER_MTOK = 0.13;

/** Perplexity sonar-pro, USD per call. Unverified — a rough placeholder. */
const PERPLEXITY_PRICE_PER_CALL = 0.005;

/**
 * ElevenLabs, USD per 1,000 characters. Tier-dependent and unverified.
 *
 * The previous line multiplied this by a further 0.001, understating every
 * audio charge by a factor of a thousand — the one error in the old estimator
 * that pointed downward, on the only line that is about to grow with a daily
 * brief.
 */
const TTS_PRICE_PER_1K_CHARS = 0.3;

/**
 * Price a cost breakdown. Pure — no database, no clock — so it can be tested
 * directly, which is how the 5x and 1000x errors it replaces would have been
 * caught.
 *
 * Returns the dollar figure plus any model ids that had no price, so an unknown
 * model is reported rather than quietly estimated.
 */
export function estimateCostUsd(cost: CostBreakdown): { usd: number; unpriced: string[] } {
  let llm = 0;
  const unpriced = new Set(cost.unpriced_models ?? []);

  // Attributed tokens, priced by the model that actually spent them.
  let attributedIn = 0;
  let attributedOut = 0;
  for (const [model, usage] of Object.entries(cost.by_model ?? {})) {
    attributedIn += usage.input;
    attributedOut += usage.output;
    const price = MODEL_PRICES[model];
    if (!price) unpriced.add(model);
    const { in: pin, out: pout } = price ?? FALLBACK_PRICE;
    llm += (usage.input * pin + usage.output * pout) / 1_000_000;
  }

  // Anything not attributed to a model — a call site that did not pass one, or a
  // row written before by_model existed. Priced at the fallback rather than
  // dropped, so a missing attribution reads as a rough number, never as free.
  const residualIn = cost.openai_tokens_input + cost.anthropic_tokens_input - attributedIn;
  const residualOut = cost.openai_tokens_output + cost.anthropic_tokens_output - attributedOut;
  llm +=
    (Math.max(0, residualIn) * FALLBACK_PRICE.in +
      Math.max(0, residualOut) * FALLBACK_PRICE.out) /
    1_000_000;

  const embedCost = cost.embedding_tokens * (EMBEDDING_PRICE_PER_MTOK / 1_000_000);
  const ppxCost = cost.perplexity_calls * PERPLEXITY_PRICE_PER_CALL;
  const ttsCost = cost.elevenlabs_chars * (TTS_PRICE_PER_1K_CHARS / 1000);

  return {
    usd: Math.round((llm + embedCost + ppxCost + ttsCost) * 10000) / 10000,
    unpriced: [...unpriced],
  };
}

export interface TraceOptions {
  userId: string;
  kind: TraceKind;
  triggeredBy?: TraceTrigger;
  inputsSnapshot?: Record<string, unknown>;
  parentRunId?: string | null;
  notes?: string;
}

const emptyCost: CostBreakdown = {
  openai_tokens_input: 0,
  openai_tokens_output: 0,
  anthropic_tokens_input: 0,
  anthropic_tokens_output: 0,
  embedding_tokens: 0,
  perplexity_calls: 0,
  elevenlabs_chars: 0,
  est_usd: 0,
};

/**
 * Trace handle — created at the start of any pipeline run.
 * Every intermediate step calls one of the .setX or .addX methods,
 * and finally .complete() or .fail() persists the row.
 */
export class Trace {
  readonly id: string | null;
  private startedAt = Date.now();
  private toolCalls: AgentToolCall[] = [];
  private fields: Record<string, unknown> = {};
  private cost: CostBreakdown = { ...emptyCost };
  private persistDisabled = false;

  private constructor(id: string | null) {
    this.id = id;
  }

  /**
   * A trace that never touches the database.
   *
   * `start()` is the only way to make a Trace and it inserts a row, so
   * everything this class computes -- cost, extraction stats -- has been
   * unreachable from a test. That is not a coincidence: the three pricing
   * errors this class carried for months were all in code no test could call.
   */
  static forTesting(): Trace {
    const t = new Trace(null);
    t.persistDisabled = true;
    return t;
  }

  static async start(options: TraceOptions): Promise<Trace> {
    const { data, error } = await supabase
      .from(Tables.PIPELINE_RUN_TRACES)
      .insert({
        user_id: options.userId,
        kind: options.kind,
        status: 'running',
        triggered_by: options.triggeredBy ?? 'manual',
        inputs_snapshot: options.inputsSnapshot ?? {},
        parent_run_id: options.parentRunId ?? null,
        notes: options.notes ?? null,
      })
      .select('id')
      .single();

    if (error) {
      console.warn(
        `[trace] Could not create pipeline_run_traces row (${error.message}). ` +
          `Continuing without persistence — make sure migration 101 has been applied.`
      );
      const t = new Trace(null);
      t.persistDisabled = true;
      return t;
    }
    return new Trace(data!.id);
  }

  /** Create a trace that never persists — useful for --dry-run. */
  static memoryOnly(): Trace {
    const t = new Trace(null);
    t.persistDisabled = true;
    return t;
  }

  setOutlineV1(outline: unknown) {
    this.fields.outline_v1 = outline;
  }

  setOutlineV2(outline: unknown) {
    this.fields.outline_v2 = outline;
  }

  setFinalScript(script: string) {
    this.fields.final_script = script;
  }

  setAudioUrl(url: string | null) {
    this.fields.audio_url = url;
  }

  setEpisodeSummary(summary: string) {
    this.fields.episode_summary = summary;
  }

  setEpisodeId(id: string) {
    this.fields.episode_id = id;
  }

  /**
   * What extraction saw, and what survived it.
   *
   * This is the health metric for interpretation, and until now it existed for
   * a few milliseconds and was discarded: the counts were logged to stdout and
   * returned to a caller that is fire-and-forget. So "why are there only 19
   * facts" has never been answerable.
   *
   * The drop rate is only a truthfulness signal once every kind of claim has
   * somewhere to be filed. Before that it conflates two opposite problems --
   * the model inventing a quote, and us having no category for a true one --
   * which is why the reasons are stored alongside the total rather than just
   * the number.
   */
  setExtractionStats(stats: {
    candidates: number;
    written: number;
    dropped: number;
    drop_reasons: Record<string, number>;
    rows_seen: number;
    rows_skipped_idempotent: number;
  }) {
    this.fields.extraction_stats = {
      ...stats,
      // Stored rather than derived at read time, so a historical row keeps the
      // rate it actually had even if the definition changes later.
      drop_rate: stats.candidates > 0 ? stats.dropped / stats.candidates : null,
    };
  }

  setIdentityInferenceIds(ids: string[]) {
    this.fields.identity_inference_ids = ids;
  }

  setUserUnderstanding(document: UserUnderstandingDocument, version: number) {
    // BR.forget-mark: the trace row is not swept by a forget, so it never keeps the marks (the deleted claims' words);
    // the stored user_understanding version keeps them. Prose that rests on a mark is redacted too.
    this.fields.user_understanding_document = redactForgotten(document).doc;
    this.fields.user_understanding_version = version;
  }

  setCook0Failure(error: string) {
    this.fields.cook0_error = error;
  }

  addToolCall(call: AgentToolCall) {
    this.toolCalls.push(call);
  }

  /**
   * Record spend. Pass the model that spent it whenever it is known — that is
   * what makes the estimate correct, because provider totals alone cannot be
   * priced (see CostBreakdown.by_model).
   */
  addCost(partial: Partial<CostBreakdown>, model?: string | null) {
    for (const k of Object.keys(partial) as (keyof CostBreakdown)[]) {
      if (k === 'by_model' || k === 'unpriced_models') continue;
      const inc = (partial[k] as number | undefined) ?? 0;
      (this.cost[k] as number) = ((this.cost[k] as number) ?? 0) + inc;
    }

    if (model) {
      const byModel = (this.cost.by_model ??= {});
      const entry = (byModel[model] ??= { input: 0, output: 0, calls: 0 });
      entry.calls = (entry.calls ?? 0) + 1;
      entry.input += partial.openai_tokens_input ?? partial.anthropic_tokens_input ?? 0;
      entry.output += partial.openai_tokens_output ?? partial.anthropic_tokens_output ?? 0;
    }

    this.cost.est_usd = this.estimateUsd();
  }

  private estimateUsd(): number {
    const { usd, unpriced } = estimateCostUsd(this.cost);
    if (unpriced.length > 0) this.cost.unpriced_models = unpriced;
    return usd;
  }

  /**
   * Everything this trace would persist.
   *
   * The return type carries an index signature because `fields` is populated
   * by the setX methods at runtime -- without it, TypeScript infers only the
   * three keys written literally here and a caller cannot read
   * `extraction_stats` or any other recorded field.
   */
  snapshot(): {
    id: string | null;
    agent_tool_calls: AgentToolCall[];
    cost_breakdown: CostBreakdown;
    [field: string]: unknown;
  } {
    return {
      ...this.fields,
      id: this.id,
      agent_tool_calls: this.toolCalls,
      cost_breakdown: this.cost,
    };
  }

  async complete(): Promise<void> {
    await this.persist('completed');
  }

  async fail(err: unknown): Promise<void> {
    await this.persist(
      'failed',
      err instanceof Error ? err.message : String(err)
    );
  }

  private async persist(status: 'completed' | 'failed', errorMessage?: string) {
    if (this.persistDisabled || !this.id) return;
    const duration = Date.now() - this.startedAt;
    const payload: Record<string, unknown> = {
      status,
      duration_ms: duration,
      finished_at: new Date().toISOString(),
      agent_tool_calls: this.toolCalls,
      cost_breakdown: this.cost,
      ...this.fields,
    };
    if (errorMessage) payload.error_message = errorMessage;

    const { error } = await supabase
      .from(Tables.PIPELINE_RUN_TRACES)
      .update(payload)
      .eq('id', this.id);

    if (error) {
      console.warn(`[trace] Failed to persist trace ${this.id}: ${error.message}`);
    }
  }
}

export interface CostLine {
  provider: 'Anthropic' | 'OpenAI' | 'ElevenLabs' | 'Perplexity' | 'unknown';
  model: string;
  calls: number | null;
  inputTokens: number;
  outputTokens: number;
  /** US dollars per million tokens, as charged by the price table. */
  pricePerMTokIn: number;
  pricePerMTokOut: number;
  usd: number;
  /** True when the model is missing from the price table and the fallback was used. */
  estimatedAtFallback: boolean;
  /** For services not billed by tokens: what was counted, e.g. "4,210 characters". */
  units?: string;
}

/**
 * Where the money went, one line per model: which company, which model, how
 * many calls and tokens, at what price. The single total hid all of this; a
 * founder deciding whether a run was worth it needs the parts.
 */
export function costLines(cost: CostBreakdown): CostLine[] {
  // Services billed by something other than chat tokens get their own lines,
  // so a run's total never hides voice, research or embeddings.
  const other: CostLine[] = [];
  const line = (provider: CostLine['provider'], model: string, units: string, usd: number, calls: number | null = null): CostLine =>
    ({ provider, model, calls, inputTokens: 0, outputTokens: 0, pricePerMTokIn: 0, pricePerMTokOut: 0,
       usd: Math.round(usd * 10000) / 10000, estimatedAtFallback: false, units });
  if (cost.elevenlabs_chars > 0) other.push(line('ElevenLabs', 'voice', `${cost.elevenlabs_chars.toLocaleString()} characters @ $${TTS_PRICE_PER_1K_CHARS}/1k`, cost.elevenlabs_chars * TTS_PRICE_PER_1K_CHARS / 1000));
  if (cost.perplexity_calls > 0) other.push(line('Perplexity', 'web research', `@ $${PERPLEXITY_PRICE_PER_CALL}/call`, cost.perplexity_calls * PERPLEXITY_PRICE_PER_CALL, cost.perplexity_calls));
  if (cost.embedding_tokens > 0) other.push(line('OpenAI', 'embeddings', `${cost.embedding_tokens.toLocaleString()} tokens @ $${EMBEDDING_PRICE_PER_MTOK}/M`, cost.embedding_tokens * EMBEDDING_PRICE_PER_MTOK / 1_000_000));
  return [...modelLines(cost), ...other];
}

function modelLines(cost: CostBreakdown): CostLine[] {
  return Object.entries(cost.by_model ?? {}).map(([model, u]) => {
    const price = MODEL_PRICES[model];
    const { in: pin, out: pout } = price ?? FALLBACK_PRICE;
    return {
      provider: model.startsWith('claude') ? 'Anthropic' : model.startsWith('gpt') ? 'OpenAI' : 'unknown',
      model,
      calls: u.calls ?? null,
      inputTokens: u.input,
      outputTokens: u.output,
      pricePerMTokIn: pin,
      pricePerMTokOut: pout,
      usd: Math.round(((u.input * pin + u.output * pout) / 1_000_000) * 10000) / 10000,
      estimatedAtFallback: !price,
    };
  });
}

/** The lines as a small table for a terminal, with what each model was used for. */
export function formatCostLines(lines: CostLine[], purpose: Record<string, string> = {}): string {
  const rows = lines.map((l) => l.units
    ? `  ${l.provider.padEnd(10)} ${l.model.padEnd(18)} ${l.calls !== null ? `${String(l.calls).padStart(4)} calls  ` : ''}${l.units}  = $${l.usd.toFixed(3)}${purpose[l.model] ? `  -- ${purpose[l.model]}` : ''}`
    :
    `  ${l.provider.padEnd(9)} ${l.model.padEnd(18)} ${String(l.calls ?? '?').padStart(4)} calls  ` +
    `${l.inputTokens.toLocaleString().padStart(9)} in / ${l.outputTokens.toLocaleString().padStart(7)} out  ` +
    `@ $${l.pricePerMTokIn}/$${l.pricePerMTokOut} per M  = $${l.usd.toFixed(3)}` +
    `${l.estimatedAtFallback ? ' (price unknown, estimated high)' : ''}${purpose[l.model] ? `  -- ${purpose[l.model]}` : ''}`);
  const total = lines.reduce((n, l) => n + l.usd, 0);
  return [...rows, `  Total $${total.toFixed(3)} (estimated from token counts; the providers' invoices are the final word)`].join('\n');
}
