/**
 * Q2 (F390): the goal read is for everyone with ambient on, behind ENABLE_GOAL_READ. main auto-deploys, so
 * the flag must never carry a value in render.yaml: a value there would turn an Opus call a day on for every
 * person the moment a PR merges. The founder sets it in the dashboard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

interface EnvVar { key: string; value?: string; sync?: boolean }
const blueprint = parse(readFileSync(join(__dirname, '..', 'render.yaml'), 'utf8')) as { services: Array<{ name: string; autoDeploy?: boolean; envVars: EnvVar[] }> };
const service = blueprint.services.find((s) => s.name === 'retrospect-agent')!;
const env = (key: string) => service.envVars.find((v) => v.key === key);

test('Q2: render.yaml names both goal-read settings, and leaves their values to the dashboard', () => {
  for (const key of ['ENABLE_GOAL_READ', 'GOAL_READ_USER_IDS']) {
    const v = env(key);
    assert.ok(v, `${key} is listed`);
    assert.equal(v.sync, false, `${key} is set by hand`);
    assert.equal(v.value, undefined, `${key} carries no value: main auto-deploys`);
  }
  assert.equal(service.autoDeploy, true, 'if auto-deploy is ever turned off, this rule can be looked at again');
});
