/**
 * Runs a model call through the local Claude command line, so the story evals need no API key.
 * Used by the scripts in this folder only; nothing in src/ imports it.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseJsonReply, type ClaudeUsage } from '../../src/services/anthropic';

const cwd = mkdtempSync(join(tmpdir(), 'story-eval-'));
// A placeholder API key in the environment (as in CI) must not reach the command line, which signs in by itself.
const { ANTHROPIC_API_KEY: _unused, ...childEnv } = process.env;
export const spent = { usd: 0, calls: 0 };

function once(model: string, system: string, prompt: string): Promise<{ text: string; usage: ClaudeUsage }> {
  return new Promise((resolve, reject) => {
    // An empty folder and no settings: the call sees the prompt and nothing else.
    const p = spawn('claude', ['-p', '--model', model, '--system-prompt', system, '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--output-format', 'json', '--no-session-persistence'], { cwd, env: childEnv });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`claude exited ${code}: ${(err || out).slice(0, 300)}`));
      const r = JSON.parse(out) as { result: string; total_cost_usd: number; usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number } };
      spent.usd += r.total_cost_usd; spent.calls += 1;
      resolve({ text: r.result, usage: { inputTokens: r.usage.input_tokens + (r.usage.cache_creation_input_tokens ?? 0), outputTokens: r.usage.output_tokens } });
    });
    p.stdin.end(prompt);
  });
}

export const cliModel = (model: string) => async (system: string, prompt: string): Promise<{ data: any; usage: ClaudeUsage }> => {
  for (let attempt = 0; ; attempt++) {
    try {
      const { text, usage } = await once(model, system, prompt);
      return { data: parseJsonReply<any>(text, usage), usage };
    } catch (e) { if (attempt >= 2) throw e; }
  }
};
