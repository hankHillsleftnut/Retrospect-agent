import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as revoke from '../src/integrations/revoke';
import { config } from '../src/config';

function fixture(providers: string[], credentials: Record<string, unknown>[] = providers.map((p) => ({ refresh_token: `fixture-${p}` }))) {
  const calls: Array<[string, string]> = [];
  const deps: revoke.RevokeDeps = {
    listConnections: async () => providers.map((provider_id, i) => ({ id: `c${i}`, provider_id })),
    loadCredentials: async (_user, id) => credentials[Number(id.slice(1))],
    revokeGoogleToken: async (token) => { calls.push(['google', token]); return true; },
    revokeProviderToken: async (provider, token) => { calls.push([provider, token]); return true; },
  };
  return { calls, deps };
}

test('provider grants prefer refresh tokens, fall back to access, and deduplicate', async () => {
  const { calls, deps } = fixture(['reddit', 'x', 'tiktok', 'linkedin', 'reddit'], [
    { refresh_token: 'fixture-reddit', access_token: 'unused' },
    { access_token: 'fixture-x' }, { access_token: 'fixture-tiktok', refresh_token: 'not-sent' },
    { refresh_token: 'fixture-linkedin' }, { refresh_token: 'fixture-reddit' },
  ]);
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 4, failed: 0, skipped: 0 });
  assert.deepEqual(calls, ['reddit', 'x', 'tiktok', 'linkedin'].map((p) => [p, `fixture-${p}`]));
});

test('providers without a revoke endpoint are skipped', async () => {
  const { calls, deps } = fixture(['spotify', 'pinterest']);
  deps.loadCredentials = async () => { throw new Error('must not load'); };
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 0, failed: 0, skipped: 0 });
  assert.deepEqual(calls, []);
});

test('empty credentials, Google or not, are nothing to revoke and never a failure', async () => {
  const providers = ['google', 'google_docs', 'gmail', 'youtube', 'google_calendar', 'reddit'];
  const { calls, deps } = fixture(providers, providers.map(() => ({})));
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 0, failed: 0, skipped: 0 });
  assert.deepEqual(calls, []);
});

test('TikTok revokes the access token only; a refresh token alone is recorded as skipped, never revoked', async () => {
  const { calls, deps } = fixture(['tiktok'], [{ refresh_token: 'fixture-refresh' }]);
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 0, failed: 0, skipped: 1 });
  assert.deepEqual(calls, []);
});

test('a provider the engine could not try is skipped, not failed, and not revoked', async () => {
  const { deps } = fixture(['reddit', 'x'], [{ access_token: 'a' }, { access_token: 'b' }]);
  deps.revokeProviderToken = async (provider) => (provider === 'reddit' ? 'skipped' : false);
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 0, failed: 1, skipped: 1 });
});

test('refusals and vault errors count failures and continue; missing credentials do not', async () => {
  const { deps } = fixture(['reddit', 'x', 'tiktok', 'linkedin'], [{ refresh_token: 'fixture' }, {}, {}, { access_token: 'fixture' }]);
  const load = deps.loadCredentials;
  deps.loadCredentials = async (user, id) => { if (id === 'c2') throw new Error('vault unavailable'); return load(user, id); };
  deps.revokeProviderToken = async (provider) => provider !== 'reddit';
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 1, failed: 2, skipped: 0 });
});

test('a thrown revoke call does not stop subsequent providers or conflate their tokens', async () => {
  const { deps } = fixture(['reddit', 'x'], [{ access_token: 'shared-fixture' }, { access_token: 'shared-fixture' }]);
  deps.revokeProviderToken = async (provider) => { if (provider === 'reddit') throw new Error('network'); return true; };
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 1, failed: 1, skipped: 0 });
});

test('disconnect revokes only the named connection owned by the user', async () => {
  const { deps, calls } = fixture(['reddit', 'x']);
  assert.deepEqual(await revoke.revokeConnectionGrant('user', 'c1', deps), { revoked: 1, failed: 0, skipped: 0 });
  assert.deepEqual(calls, [['x', 'fixture-x']]);
  assert.deepEqual(await revoke.revokeConnectionGrant('user', 'other', deps), { revoked: 0, failed: 0, skipped: 0 });
});

test('default revocation encodes authentication, classifies responses, and logs no credentials', async (t) => {
  const settings = { ...config.integrations };
  Object.assign(config.integrations, { redditClientId: 'fixture-id', redditClientSecret: 'fixture-secret', tiktokClientKey: 'fixture-key', tiktokClientSecret: 'fixture-secret' });
  t.after(() => Object.assign(config.integrations, settings));
  const logs: unknown[][] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) t.mock.method(console, method, (...args: unknown[]) => { logs.push(args); });
  let status = 200;
  let body = '';
  const requests: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return new Response(status === 204 ? null : body, { status });
  });
  const send = revoke.defaultRevokeDeps.revokeProviderToken!;
  assert.equal(await send('reddit', 'fixture-token'), true);
  assert.equal(requests[0].url, 'https://www.reddit.com/api/v1/revoke_token');
  assert.equal(new Headers(requests[0].init.headers).get('Authorization'), `Basic ${Buffer.from('fixture-id:fixture-secret').toString('base64')}`);
  assert.equal(new URLSearchParams(requests[0].init.body as URLSearchParams).get('token'), 'fixture-token');
  status = 400; body = JSON.stringify({ error: 'invalid_token' });
  assert.equal(await send('tiktok', 'fixture-token'), true);
  const params = requests[1].init.body as URLSearchParams;
  assert.equal(params.get('client_key'), 'fixture-key');
  assert.equal(params.get('client_secret'), 'fixture-secret');
  body = JSON.stringify({ error: 'invalid_client' });
  assert.equal(await send('reddit', 'fixture-token'), 'skipped');
  status = 401; // our own app credentials may have been rejected: never a success
  assert.equal(await send('reddit', 'fixture-token'), 'skipped');
  status = 204;
  assert.equal(await send('reddit', 'fixture-token'), true);
  status = 500;
  assert.equal(await send('reddit', 'fixture-token'), false);
  Object.assign(config.integrations, { redditClientId: '', redditClientSecret: '' });
  const before = requests.length;
  assert.equal(await send('reddit', 'fixture-token'), 'skipped', 'unconfigured is recorded, not a failure that blocks deletion');
  assert.equal(requests.length, before);
  const output = JSON.stringify(logs);
  for (const value of ['fixture-token', 'fixture-secret', 'fixture-key', Buffer.from('fixture-id:fixture-secret').toString('base64')]) assert.equal(output.includes(value), false);
});

test('all connector sources obey GET, token POSTs, and listed read-POSTs', async () => {
  const { PROVIDER_REVIEW } = await import('../src/integrations/provider-rules.js');
  const { checkReadOnly } = await import('./helpers/provider-rules-check.js');
  const directory = join(process.cwd(), 'src/connectors');
  for (const file of readdirSync(directory).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(join(directory, file), 'utf8');
    const provider = file.replace('.ts', '').replaceAll('-', '_');
    const rule = PROVIDER_REVIEW[provider as keyof typeof PROVIDER_REVIEW];
    assert.deepEqual(checkReadOnly(source, rule ?? PROVIDER_REVIEW), [], file);
  }
  const source = readFileSync(join(directory, 'tiktok.ts'), 'utf8');
  assert.ok(checkReadOnly(source.replace("method: 'POST'", "method: 'DELETE'"), PROVIDER_REVIEW.tiktok).length);
  assert.ok(checkReadOnly(source.replace('/v2/video/list/', '/v2/video/publish/'), PROVIDER_REVIEW.tiktok).length);
  assert.ok(checkReadOnly(source.replaceAll('open.tiktokapis.com', 'foreign.example'), PROVIDER_REVIEW.tiktok).length);
  for (const source of [
    "fetch('https://open.tiktokapis.com/v2/user/info/', { method: 'DELETE' })",
    "oauthJson(context, 'https://foreign.example/read')",
    "fetch('https://open.tiktokapis.com/v2/video/publish/', { method: 'POST' })",
    "globalThis.fetch('https://open.tiktokapis.com/v2/user/info/', { method: 'DELETE' })",
    "const f = fetch; f('https://open.tiktokapis.com/v2/user/info/', { method: 'DELETE' })",
    "import https from 'node:https'; https.request('https://open.tiktokapis.com/v2/user/info/')",
    "const u = new URL('https://open.tiktokapis.com/v2/video/list/'); u.pathname = '/v2/video/publish/'; fetch(u, { method: 'POST' })",
  ]) assert.ok(checkReadOnly(source, PROVIDER_REVIEW.tiktok).length, source);
});

test('the server never loads the TypeScript compiler through the provider rules', () => {
  assert.equal(/from 'typescript'/.test(readFileSync(join(process.cwd(), 'src/integrations/provider-rules.ts'), 'utf8')), false);
});

test('a hung provider or Google revoke is bounded by a timeout and counts as failed, never revoked', async (t) => {
  const settings = { ...config.integrations };
  Object.assign(config.integrations, { redditClientId: 'fixture-id', redditClientSecret: 'fixture-secret' });
  t.after(() => Object.assign(config.integrations, settings));
  const signals: Array<AbortSignal | null | undefined> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signals.push(init.signal);
    throw new DOMException('The operation timed out.', 'TimeoutError');
  });
  assert.equal(await revoke.defaultRevokeDeps.revokeProviderToken!('reddit', 'fixture-token'), false);
  assert.ok(signals[0] instanceof AbortSignal);
  await assert.rejects(revoke.defaultRevokeDeps.revokeGoogleToken('fixture-token'));
  assert.ok(signals[1] instanceof AbortSignal);
  // Through the engine, the Google timeout is a counted failure and the loop continues.
  const { deps } = fixture(['gmail', 'reddit']);
  deps.revokeGoogleToken = revoke.defaultRevokeDeps.revokeGoogleToken;
  assert.deepEqual(await revoke.revokeAccountGrants('user', deps), { revoked: 1, failed: 1, skipped: 0 });
});
