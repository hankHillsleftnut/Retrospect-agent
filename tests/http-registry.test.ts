import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/http/build-app';
import { groups } from '../src/http/groups';
import { crons, runtimeLoops, ENABLE_FLAGS } from '../src/jobs/crons';
import { requireInternalSecret, requireInternalSecretOrLocalDev } from '../src/middleware/internal-auth';

/**
 * P.split.server acceptance (brain): `buildApp()` mounts every protected prefix
 * the service had the day before the split, each behind requireInternalSecret,
 * and the cron table carries the same eight ENABLE_* switches. Nothing moves.
 */

/** The protected prefixes in src/index.ts @ ed73932 (4775b20 + BE1.6's /lineage), in mount order. */
const PROTECTED_PREFIXES = [
  '/ingest',
  '/cook0',
  '/podcasts',
  '/search',
  '/settings',
  '/preferences',
  '/feedback',
  '/people',
  '/corrections',
  '/actions',
  '/hypotheses',
  '/conversation',
  '/titles',
  '/onboarding',
  '/notifications',
  '/integrations',
  '/briefs',
  '/users',
  '/portrait',
  '/lineage',
  '/understanding',
  '/claims',
];

/** The switches src/index.ts @ 4775b20 read: five cron jobs and the three integration-runtime ones. */
const PINNED_FLAGS = [
  'ENABLE_DAILY_BRIEF',
  'ENABLE_MATERIAL_ARRIVALS',
  'ENABLE_ONBOARDING_PIPELINE',
  'ENABLE_AGENT_CRONS',
  'ENABLE_QUESTION_RESEARCH',
  'ENABLE_INTEGRATION_RUNTIME',
  'ENABLE_INTEGRATION_WORKER',
  'ENABLE_INTEGRATION_SCHEDULER',
];

interface Layer {
  regexp: RegExp;
  handle: unknown;
  route?: { path: string };
}

/** `/^\/ingest\/?(?=\/|$)/i` -> `/ingest`; a route layer or the root mount -> null. */
function mountPrefix(layer: Layer): string | null {
  if (layer.route) return null;
  const m = /^\^((?:\\\/[A-Za-z0-9_.-]+)+)\\\/\?\(\?=\\\/\|\$\)$/.exec(layer.regexp.source);
  return m ? m[1]!.replace(/\\\//g, '/') : null;
}

function layersOf(app: unknown): Layer[] {
  return (app as { _router: { stack: Layer[] } })._router.stack;
}

function isRouter(handle: unknown): boolean {
  return typeof handle === 'function' && Array.isArray((handle as { stack?: unknown }).stack);
}

test('buildApp() mounts the 22 protected prefixes, each as requireInternalSecret then its router, in the old order', () => {
  const app = buildApp();
  const layers = layersOf(app);
  // Walk the stack in order: a protected mount is two consecutive layers on the same prefix.
  const seen: string[] = [];
  for (let i = 0; i < layers.length - 1; i++) {
    const prefix = mountPrefix(layers[i]!);
    if (prefix === null || layers[i]!.handle !== requireInternalSecret) continue;
    assert.equal(mountPrefix(layers[i + 1]!), prefix, `${prefix}: the guard is followed by its router`);
    assert.ok(isRouter(layers[i + 1]!.handle), `${prefix}: what follows the guard is a Router`);
    seen.push(prefix);
    i++;
  }
  assert.deepEqual(seen, PROTECTED_PREFIXES);
  // No router is mounted on a prefix without the guard, except the three open ones.
  const unguarded = new Set<string>();
  for (let i = 0; i < layers.length; i++) {
    const prefix = mountPrefix(layers[i]!);
    if (prefix === null || !isRouter(layers[i]!.handle)) continue;
    const before = i > 0 ? layers[i - 1]! : null;
    const guarded = before !== null && mountPrefix(before) === prefix
      && (before.handle === requireInternalSecret || before.handle === requireInternalSecretOrLocalDev);
    if (!guarded) unguarded.add(prefix);
  }
  // (/public is express.static, a plain middleware, not a Router; it has no doors to guard.)
  assert.deepEqual([...unguarded].sort(), ['/health'], 'only health is an open router; /runs has its local-dev guard');
  const runs = layers.findIndex((l) => mountPrefix(l) === '/runs');
  assert.equal(layers[runs]!.handle, requireInternalSecretOrLocalDev, '/runs keeps its local-dev guard');
});

test('the group list is the only source of protected prefixes and names them exactly once', () => {
  const declared = groups.flatMap((g) => g.mounts.map((m) => m.prefix));
  assert.deepEqual(declared, PROTECTED_PREFIXES, 'groups/index.ts declares the same prefixes, in the same order');
  assert.equal(new Set(groups.map((g) => g.name)).size, groups.length, 'group names are unique');
});

test('buildApp() does not listen, and its tail is the redirect and the error handler', async () => {
  const app = buildApp();
  const server = app.listen(0);
  try {
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/runs');
    const guarded = await fetch(`http://127.0.0.1:${port}/ingest/anything`);
    assert.ok(guarded.status === 401 || guarded.status === 500, 'a protected prefix without the secret never reaches its router');
  } finally {
    server.close();
  }
});

test('the cron table has the 8 current ENABLE_* flags: five cron jobs plus the integration runtime', () => {
  assert.deepEqual([...ENABLE_FLAGS].sort(), [...PINNED_FLAGS].sort());
  assert.deepEqual(crons.map((c) => c.flag), [
    'ENABLE_DAILY_BRIEF',
    'ENABLE_DAILY_BRIEF',
    'ENABLE_DAILY_BRIEF',
    'ENABLE_MATERIAL_ARRIVALS',
    'ENABLE_ONBOARDING_PIPELINE',
    'ENABLE_AGENT_CRONS',
    'ENABLE_AGENT_CRONS',
    'ENABLE_QUESTION_RESEARCH',
    'ENABLE_AGENT_CRONS',
  ], 'nine schedules behind five flags, with catch-up and watchdog after the daily brief, and the weekly catch-up added last (review of #175)');
  assert.deepEqual(crons.map((c) => c.schedule), ['0 8 * * *', '0 9 * * *', '0 10 * * *', '* * * * *', '* * * * *', '0 5 * * *', '0 6 * * 0', '0 7 * * *', '0 7-23 * * 0']);
  for (const c of crons) assert.equal(typeof c.run, 'function', c.name);
  assert.deepEqual(runtimeLoops.map((l) => [l.flag, l.fallbackFlag]), [
    ['ENABLE_INTEGRATION_WORKER', 'ENABLE_INTEGRATION_RUNTIME'],
    ['ENABLE_INTEGRATION_SCHEDULER', 'ENABLE_INTEGRATION_RUNTIME'],
  ]);
});

test('index.ts is build, listen, loop crons and shutdown: no route, schedule or switch of its own', () => {
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const { join } = require('node:path') as typeof import('node:path');
  const source = readFileSync(join(__dirname, '..', 'src', 'index.ts'), 'utf8');
  assert.doesNotMatch(source, /app\.use\(/, 'routes are mounted in src/http');
  assert.doesNotMatch(source, /'[\d*/,-]+ [\d*/,-]+ [\d*/,-]+ [\d*/,-]+ [\d*/,-]+'/, 'cron lines live in src/jobs/crons');
  assert.doesNotMatch(source, /ENABLE_[A-Z_]+/, 'switches are read from the cron table');
  assert.doesNotMatch(source, /from '\.\/routes\//, 'no router is imported here');
  assert.match(source, /buildApp\(\)/);
  assert.match(source, /for \(const job of crons\)/);
});
