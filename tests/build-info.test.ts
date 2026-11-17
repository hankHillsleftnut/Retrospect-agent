import assert from 'node:assert/strict';
import test from 'node:test';
import { readBuildInfo } from '../src/health/build-info';

/**
 * /health says which commit is running so a deploy can be checked from
 * outside. The env wins, then the build file, then "unknown" -- never a guess.
 */

const SHA = 'a'.repeat(40);
const FILE = JSON.stringify({ commit: 'b'.repeat(40), builtAt: '2026-11-02T10:00:00.000Z' });

test('RENDER_GIT_COMMIT wins, builtAt comes from the build file of the same commit', () => {
  const same = JSON.stringify({ commit: SHA, builtAt: '2026-11-02T10:00:00.000Z' });
  const info = readBuildInfo({ env: { RENDER_GIT_COMMIT: ` ${SHA} ` }, readBuildFile: () => same });
  assert.deepEqual(info, { commit: SHA, builtAt: '2026-11-02T10:00:00.000Z', source: 'env' });
  // A local build of the same commit with uncommitted edits is still that build.
  const dirty = JSON.stringify({ commit: `${SHA}-dirty`, builtAt: '2026-11-02T10:00:00.000Z' });
  assert.equal(readBuildInfo({ env: { RENDER_GIT_COMMIT: SHA }, readBuildFile: () => dirty }).builtAt, '2026-11-02T10:00:00.000Z');
});

test('B06: a stale build file (another commit) never lends its date to the running commit', () => {
  // 16 Nov 2026: 71341cc was deployed and /health still showed the 4 November build.
  const stale = JSON.stringify({ commit: 'b'.repeat(40), builtAt: '2026-11-04T09:00:00.000Z' });
  const info = readBuildInfo({ env: { RENDER_GIT_COMMIT: SHA }, readBuildFile: () => stale });
  assert.deepEqual(info, { commit: SHA, builtAt: null, source: 'env' });
  // A file that cannot say which commit it was built from (none, or "unknown") is not trusted for the time either.
  for (const f of [{ builtAt: '2026-11-04T09:00:00.000Z' }, { commit: 'unknown', builtAt: '2026-11-04T09:00:00.000Z' }]) {
    assert.equal(readBuildInfo({ env: { RENDER_GIT_COMMIT: SHA }, readBuildFile: () => JSON.stringify(f) }).builtAt, null);
  }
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
