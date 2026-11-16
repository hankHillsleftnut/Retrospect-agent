/**
 * Security sweep 15 Nov, P1 (brain). A bug report (a Sentry event, transaction or span) keeps an allow-list
 * of request fields and span attributes: no request body, cookie, query string, internal secret header or
 * database query text ever leaves.
 *
 * The end-to-end test runs Sentry with the brain's own options against a real Express app over a real socket,
 * makes the kind of supabase-js call that puts a name in the query string, and reads back every byte Sentry
 * would send. Every secret here is made of repeated words, never a key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Sentry from '@sentry/node';
import { keptBreadcrumb, keptRequest, scrubEvent, scrubSpan, sentryOptions, withoutRowValues } from '../src/services/telemetry';

const ENTRY_TEXT = 'I told Priya about the move to Lisbon and cried after';
const NAME = 'invented-person-' + 'name';
const INTERNAL_SECRET = 'invented-internal-' + 'secret-word';
const QUERY_WORD = 'invented-query-' + 'word';

test('keptRequest keeps only the method, the URL without its query, and the allowed headers', () => {
  const kept = keptRequest({
    method: 'POST', url: `http://brain/integrations/x?alias=${NAME}`, data: { text: ENTRY_TEXT }, cookies: { a: 'b' }, query_string: `alias=${NAME}`,
    headers: { 'x-internal-secret': INTERNAL_SECRET, authorization: 'Bearer x', 'content-type': 'application/json' }, anyNewField: ENTRY_TEXT,
  });
  assert.deepEqual(kept, { method: 'POST', url: 'http://brain/integrations/x', headers: { 'content-type': 'application/json' } });
});

test('a span keeps allowed attributes only; queries, statements and headers never leave', () => {
  const span = scrubSpan({
    op: 'http.client', description: `GET https://db.example/rest/v1/entity_aliases?alias=eq.${NAME}`,
    data: { 'http.method': 'GET', 'url.full': `https://db.example/rest/v1/entity_aliases?alias=eq.${NAME}`, 'url.query': `?alias=eq.${NAME}`, 'http.query': `alias=eq.${NAME}`, 'sentry.op': 'http.client' },
  });
  assert.equal(JSON.stringify(span).includes(NAME), false);
  assert.deepEqual(span.data, { 'http.method': 'GET', 'url.full': 'https://db.example/rest/v1/entity_aliases', 'sentry.op': 'http.client' });
  const db = scrubSpan({ op: 'db', description: `SELECT * FROM entity_aliases WHERE alias = '${NAME}'`, data: { 'db.system': 'postgresql', 'db.statement': `SELECT '${NAME}'`, 'db.operation': 'SELECT' } });
  assert.equal(db.description, 'db SELECT');
  assert.deepEqual(db.data, { 'db.system': 'postgresql', 'db.operation': 'SELECT' });
});

test('an event: request, transaction, spans, trace and breadcrumbs go through the allow-list', () => {
  const event = scrubEvent({
    transaction: `GET /x?alias=${NAME}`,
    request: { method: 'POST', url: '/x', data: ENTRY_TEXT, headers: { 'x-internal-secret': INTERNAL_SECRET } },
    spans: [{ description: `GET /rest/v1/a?alias=${NAME}`, data: { 'db.statement': NAME } }],
    contexts: { trace: { data: { 'url.query': NAME, 'url.path': '/x' } } },
    breadcrumbs: [{ category: 'http', data: { url: `https://db/a?alias=${NAME}`, body: ENTRY_TEXT } }, { category: 'console', message: `searching for ${NAME}` }],
  });
  const all = JSON.stringify(event);
  for (const word of [ENTRY_TEXT, NAME, INTERNAL_SECRET]) assert.equal(all.includes(word), false, word.slice(0, 8));
});

test('end to end: a failing brain route reports the bug without the body, the secret header or a query name', async () => {
  const sent: string[] = [];
  Sentry.init({
    ...sentryOptions({ SENTRY_DSN: 'https://public@sentry.invalid/1', SENTRY_TRACES_SAMPLE_RATE: '1' }),
    transport: () => ({
      send: async (envelope) => {
        sent.push(JSON.stringify(envelope));
        return {};
      },
      flush: async () => true,
    }),
  });
  // Loaded after Sentry starts, as src/index.ts does (telemetry is its first import).
  const express = (await import('express')).default;
  const http = await import('node:http');
  const upstream = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('[]'); });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const app = express();
  app.use(express.json());
  app.post('/integrations/connections/:id/delete-data', async (_req, res) => {
    // The supabase-js shape: a name in the query string of an outgoing fetch.
    await fetch(`${upstreamUrl}/rest/v1/entity_aliases?alias=eq.${NAME}`);
    Sentry.captureException(new Error('the brain broke today'));
    res.status(500).json({ error: 'internal' });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${url}/integrations/connections/c1/delete-data?q=${QUERY_WORD}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-secret': INTERNAL_SECRET },
      body: JSON.stringify({ userId: '11111111-1111-4111-8111-111111111111', text: ENTRY_TEXT }),
    });
    assert.equal(res.status, 500);
    await Sentry.flush(2000);
    const all = sent.join('\n');
    assert.ok(all.includes('the brain broke today'), 'the bug itself was reported');
    for (const word of [ENTRY_TEXT, NAME, INTERNAL_SECRET, QUERY_WORD]) assert.equal(all.includes(word), false, `left in a Sentry event: ${word.slice(0, 10)}`);
    const requests = sent.flatMap((envelope) => (JSON.parse(envelope) as [unknown, Array<[unknown, { request?: Record<string, unknown> }]>])[1])
      .map(([, payload]) => payload?.request).filter((r): r is Record<string, unknown> => r !== undefined);
    assert.ok(requests.length > 0, 'the report says which request it was');
    for (const request of requests) assert.deepEqual(Object.keys(request).filter((k) => !['method', 'url', 'headers'].includes(k)), []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await Sentry.close(2000);
  }
});

test('f286: breadcrumbs keep outgoing requests only; a console line is dropped whole', () => {
  assert.equal(keptBreadcrumb({ category: 'console', message: `searching for ${NAME}` }), null);
  assert.equal(keptBreadcrumb({ message: NAME }), null);
  assert.deepEqual(keptBreadcrumb({ category: 'http', message: `GET /a?alias=${NAME}`, data: { url: `/a?alias=${NAME}`, body: ENTRY_TEXT } }),
    { category: 'http', message: 'GET /a', data: { url: '/a' } });
  const defaults = ['Console', 'Http', 'RequestData', 'OnUncaughtException'].map((name) => ({ name, setupOnce() {} }));
  const options = sentryOptions({ SENTRY_DSN: 'https://public@sentry.invalid/1' });
  const names = (options.integrations as (d: typeof defaults) => { name: string }[])(defaults).map((i) => i.name);
  assert.equal(names.includes('Console'), false, 'no console breadcrumbs are made');
  assert.ok(names.includes('Http') && names.includes('RequestData') && names.includes('OnUncaughtException'));
});

// The review's probe (f286): social-research logs a handle as text, then an error is captured.
test('end to end: a console line before an error never reaches Sentry (f286)', async () => {
  const handle = 'invented-social-' + 'handle';
  const sent: string[] = [];
  Sentry.init({
    ...sentryOptions({ SENTRY_DSN: 'https://public@sentry.invalid/1', SENTRY_TRACES_SAMPLE_RATE: '1' }),
    transport: () => ({ send: async (envelope) => { sent.push(JSON.stringify(envelope)); return {}; }, flush: async () => true }),
  });
  try {
    // Not silenced: replacing console.* would also remove Sentry's hook, and the probe would prove nothing.
    console.log('[social-research] searching for', handle);
    console.warn(`[social-research] ${handle}`);
    Sentry.captureException(new Error('the brain probe broke today'));
    await Sentry.flush(2000);
  } finally {
    await Sentry.close(2000);
  }
  const all = sent.join('\n');
  assert.ok(all.includes('the brain probe broke today'));
  assert.equal(all.includes(handle), false, 'a console line reached Sentry');
});

test('PR #171 review: an error keeps its words and loses the row values Postgres put in it', () => {
  const pg = `Create integration connection failed: duplicate key value violates unique constraint "entity_aliases_key" Key (user_id, alias)=(7, ${NAME}) already exists.`;
  const event = scrubEvent({ message: pg, exception: { values: [{ value: pg }, { value: `null value in column "x". Failing row contains (1, ${NAME}, (a), null).` }, {}] } });
  assert.equal(JSON.stringify(event).includes(NAME), false);
  assert.match(event.exception.values[0]!.value!, /Create integration connection failed.*Key \(user_id, alias\)=\(…\) already exists/);
  assert.match(event.exception.values[1]!.value!, /Failing row contains \(…\)/);
  assert.equal(withoutRowValues('the brain probe broke today (again)'), 'the brain probe broke today (again)');
});
