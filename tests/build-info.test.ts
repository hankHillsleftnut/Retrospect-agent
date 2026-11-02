import assert from 'node:assert/strict';
import test from 'node:test';
import { readBuildInfo } from '../src/health/build-info';

/**
 * /health says which commit is running so a deploy can be checked from
 * outside. The env wins, then the build file, then "unknown" -- never a guess.
 */

const SHA = 'a'.repeat(40);
const FILE = JSON.stringify({ commit: 'b'.repeat(40), builtAt: '2026-11-02T10:00:00.000Z' });

test('RENDER_GIT_COMMIT wins, builtAt still comes from the build file', () => {
  const info = readBuildInfo({ env: { RENDER_GIT_COMMIT: ` ${SHA} ` }, readBuildFile: () => FILE });
  assert.deepEqual(info, { commit: SHA, builtAt: '2026-11-02T10:00:00.000Z', source: 'env' });
});

test('without the env, the build file answers', () => {
  const info = readBuildInfo({ env: {}, readBuildFile: () => FILE });
  assert.deepEqual(info, { commit: 'b'.repeat(40), builtAt: '2026-11-02T10:00:00.000Z', source: 'file' });
});

test('an empty env value does not count as a commit', () => {
  const info = readBuildInfo({ env: { RENDER_GIT_COMMIT: '   ' }, readBuildFile: () => FILE });
  assert.equal(info.source, 'file');
});

test('nothing at all is "unknown" with no builtAt', () => {
  const info = readBuildInfo({ env: {}, readBuildFile: () => null });
  assert.deepEqual(info, { commit: 'unknown', builtAt: null, source: 'none' });
});

test('a corrupt or partial build file never throws', () => {
  assert.equal(readBuildInfo({ env: {}, readBuildFile: () => '{not json' }).commit, 'unknown');
  assert.equal(readBuildInfo({ env: {}, readBuildFile: () => '"a string"' }).commit, 'unknown');
  const partial = readBuildInfo({ env: {}, readBuildFile: () => JSON.stringify({ builtAt: '2026-11-02T10:00:00.000Z' }) });
  assert.deepEqual(partial, { commit: 'unknown', builtAt: '2026-11-02T10:00:00.000Z', source: 'none' });
  const blank = readBuildInfo({ env: {}, readBuildFile: () => JSON.stringify({ commit: '', builtAt: 7 }) });
  assert.deepEqual(blank, { commit: 'unknown', builtAt: null, source: 'none' });
});
