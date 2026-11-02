#!/usr/bin/env node
// Writes dist/build-info.json at build time so /health can say which commit
// is running when RENDER_GIT_COMMIT is not in the runtime env (local
// `npm start`, images built elsewhere). Render provides RENDER_GIT_COMMIT at
// build time too; otherwise we ask git; otherwise "unknown". Never fails the
// build: a missing commit is reported, not guessed.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// HEAD's SHA, with "-dirty" when tracked files have uncommitted edits, so a
// local build never claims to be exactly a commit it is not. Untracked files
// are ignored (dist/ is gitignored anyway).
function gitHead() {
  try {
    const git = (args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const sha = git(['rev-parse', 'HEAD']);
    if (!sha) return null;
    return git(['status', '--porcelain', '--untracked-files=no']) ? `${sha}-dirty` : sha;
  } catch {
    return null;
  }
}

const commit = (process.env.RENDER_GIT_COMMIT || '').trim() || gitHead() || 'unknown';
const builtAt = new Date().toISOString();
const out = path.join(__dirname, '..', 'dist', 'build-info.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ commit, builtAt }, null, 2) + '\n');
console.log(`[build-info] ${commit} built at ${builtAt} -> ${path.relative(process.cwd(), out)}`);
