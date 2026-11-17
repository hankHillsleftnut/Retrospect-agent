import assert from 'node:assert/strict';
import test from 'node:test';
import { cronsOn, loopsOn } from '../src/jobs/crons';
import { healthBody } from '../src/routes/health';

/**
 * BR.material-on acceptance: `/health` proves from outside which crons a
 * running build has on. `cronsOn` / `loopsOn` answer names only (never a
 * value, never any other env key), in table order, by the `envFlag` rule:
 * only the literal string 'true' turns a switch on.
 */

test('cronsOn lists the one job behind ENABLE_MATERIAL_ARRIVALS', () => {
  assert.deepEqual(cronsOn({ ENABLE_MATERIAL_ARRIVALS: 'true' }), ['material-arrivals']);
});

test('cronsOn is empty with no flags, and only the literal "true" counts', () => {
  assert.deepEqual(cronsOn({}), []);
  assert.deepEqual(cronsOn({ ENABLE_MATERIAL_ARRIVALS: 'TRUE' }), []);
  assert.deepEqual(cronsOn({ ENABLE_MATERIAL_ARRIVALS: '1' }), []);
});

test('cronsOn lists the jobs behind ENABLE_AGENT_CRONS in table order (the weekly catch-up was added last, review of #175)', () => {
  assert.deepEqual(cronsOn({ ENABLE_AGENT_CRONS: 'true' }), ['daily-ingestion', 'weekly-podcast', 'weekly-podcast-catch-up']);
});

test('loopsOn reads the loop flag, else the runtime fallback', () => {
  assert.deepEqual(loopsOn({ ENABLE_INTEGRATION_RUNTIME: 'true' }), ['worker', 'scheduler']);
  assert.deepEqual(
    loopsOn({ ENABLE_INTEGRATION_RUNTIME: 'true', ENABLE_INTEGRATION_WORKER: 'false' }),
    ['scheduler'],
  );
  assert.deepEqual(loopsOn({}), []);
  assert.deepEqual(loopsOn({ ENABLE_INTEGRATION_WORKER: 'true' }), ['worker']);
  assert.deepEqual(
    loopsOn({ ENABLE_INTEGRATION_RUNTIME: 'false', ENABLE_INTEGRATION_SCHEDULER: 'true' }),
    ['scheduler'],
  );
});

test('cronsOn never leaks a value or another env key', () => {
  const out = JSON.stringify(cronsOn({ ENABLE_MATERIAL_ARRIVALS: 'true', SUPABASE_KEY: 'SENTINEL' }));
  assert.ok(!out.includes('SENTINEL'), 'no env value in the answer');
  assert.ok(!out.includes('='), 'no key=value in the answer');
  assert.ok(!out.includes('SUPABASE'), 'no other env key in the answer');
});

test('healthBody answers crons and loops, the five existing keys and startedAt (B06), nothing else', () => {
  const body = healthBody(
    { commit: 'abc1234', builtAt: '2026-11-03T00:00:00.000Z' },
    null,
    { ENABLE_MATERIAL_ARRIVALS: 'true', ENABLE_INTEGRATION_RUNTIME: 'true', SUPABASE_KEY: 'SENTINEL' },
  );
  assert.deepEqual(Object.keys(body).sort(), ['builtAt', 'commit', 'crons', 'db', 'loops', 'startedAt', 'status', 'timestamp'].sort());
  assert.equal(body.status, 'ok');
  assert.equal(body.db, 'reachable');
  assert.equal(body.commit, 'abc1234');
  assert.equal(body.builtAt, '2026-11-03T00:00:00.000Z');
  assert.equal(typeof body.timestamp, 'string');
  assert.deepEqual(body.crons, ['material-arrivals']);
  assert.deepEqual(body.loops, ['worker', 'scheduler']);
  assert.ok(!JSON.stringify(body).includes('SENTINEL'), 'no env value in /health');

  const degraded = healthBody({ commit: 'unknown', builtAt: null }, 'connect refused', {});
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.db, 'connect refused');
  assert.equal(healthBody({ commit: 'x', builtAt: null }, '', {}).status, 'degraded');
  assert.deepEqual(degraded.crons, []);
  assert.deepEqual(degraded.loops, []);
});
