/**
 * Which commit is running, so a deploy can be checked from outside.
 *
 * Render sets RENDER_GIT_COMMIT in the runtime env. Outside Render (a local
 * `npm start`, a docker image built elsewhere) the build step writes
 * dist/build-info.json (scripts/write-build-info.cjs). When neither exists
 * the answer is "unknown", never a guess.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface BuildInfo {
  /** Full git SHA, or "unknown". A non-Render build from a tree with
   *  uncommitted edits carries a "-dirty" suffix (scripts/write-build-info.cjs). */
  commit: string;
  /** ISO time the build ran, or null when no build file exists. */
  builtAt: string | null;
  /** Where the commit came from: env, build file, or nothing. */
  source: 'env' | 'file' | 'none';
}

export interface BuildInfoDeps {
  env?: NodeJS.ProcessEnv;
  /** Reads the build file; returns null when it is missing or unreadable. */
  readBuildFile?: () => string | null;
}

/** dist/build-info.json, next to the compiled app (dist/src/health -> dist). */
export const BUILD_INFO_PATH = path.resolve(__dirname, '..', '..', 'build-info.json');

function readBuildFileFromDisk(): string | null {
  try {
    return fs.readFileSync(BUILD_INFO_PATH, 'utf8');
  } catch {
    return null;
  }
}

function parseBuildFile(raw: string | null): { commit?: string; builtAt?: string } | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const { commit, builtAt } = parsed as Record<string, unknown>;
    return {
      commit: typeof commit === 'string' && commit.trim() ? commit.trim() : undefined,
      builtAt: typeof builtAt === 'string' && builtAt.trim() ? builtAt.trim() : undefined,
    };
  } catch {
    return null;
  }
}

export function readBuildInfo(deps: BuildInfoDeps = {}): BuildInfo {
  const env = deps.env ?? process.env;
  const file = parseBuildFile((deps.readBuildFile ?? readBuildFileFromDisk)());
  const envCommit = env.RENDER_GIT_COMMIT?.trim();
  if (envCommit) {
    // B06 (16 Nov 2026): after deploying 71341cc, /health still showed the 4 November build. The
    // commit came from the env, but `builtAt` was read from a build file left by an older build
    // (one written for another commit), so the stamp looked two weeks old. A build file that names
    // a different commit is somebody else's: its time is not this build's, and is not reported.
    const fileCommit = file?.commit?.replace(/-dirty$/, '');
    // Only a file that names THIS commit: one with no commit, or "unknown", cannot be told from an old one (review, finding 10).
    const sameBuild = fileCommit === envCommit;
    return { commit: envCommit, builtAt: sameBuild ? file?.builtAt ?? null : null, source: 'env' };
  }
  if (file?.commit) {
    return { commit: file.commit, builtAt: file.builtAt ?? null, source: 'file' };
  }
  return { commit: 'unknown', builtAt: file?.builtAt ?? null, source: 'none' };
}

/** Read once at boot (module load): the commit cannot change while the
 *  process runs, and a rebuild in place must not change what an old process
 *  reports. readBuildInfo never throws. */
const atBoot: BuildInfo = readBuildInfo();
export function buildInfo(): BuildInfo {
  return atBoot;
}

/** When this process started: a deploy that took is a new start, whatever the build file says (B06). */
const startedAt = new Date().toISOString();
export function processStartedAt(): string {
  return startedAt;
}
