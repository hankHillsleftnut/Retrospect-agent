import * as Sentry from '@sentry/node';

type Env = Record<string, string | undefined>;

/*
 * What a bug report (a Sentry event, transaction or span) from the brain may carry. Security sweep 15 Nov,
 * P1: the brain had no scrubbing at all. Its requests come from the backend and carry entry text, answers and
 * user ids in the body plus the internal secret in a header, and its supabase-js calls put names and emails
 * in query strings (`.eq('alias', <name>)`), which tracing records on fetch spans. For a request, a span and
 * a breadcrumb nothing is block-listed: everything is dropped except the fields named below.
 *
 * Not allow-listed, and why: an event's error text (`exception.values[].value`, `message`) is kept so a bug
 * can be read, minus the row values Postgres puts in it (`withoutRowValues`); `extra` and `tags` are kept
 * whole, and may only ever carry ids (job, connection, worker), never text a person wrote.
 *
 * Three locks, each enough on its own:
 *   1. the HTTP integration never reads an incoming body (`maxIncomingRequestBodySize: 'none'`);
 *   2. the request-data integration never copies a body, cookies, query string or IP onto an event;
 *   3. beforeSend / beforeSendTransaction / beforeSendSpan rebuild every request, span and breadcrumb from an
 *      allow-list, whatever an integration attached. A database span's statement never leaves.
 * The backend's telemetry.ts holds the same rules (and its invite-code scrub); keep the two in step.
 */

/** The request fields an event keeps. Everything else (data, cookies, query_string, env, …) is dropped. */
const KEPT_REQUEST_FIELDS = ['method', 'url'] as const;

/** The request headers an event keeps, lower case. The internal secret, Authorization, Cookie and the rest are dropped. */
const KEPT_HEADERS = new Set(['content-type', 'content-length', 'user-agent']);

/**
 * The span and breadcrumb attributes kept. URLs and targets keep their path only (the query goes, see
 * `withoutQuery`); a query attribute (`http.query`, `url.query`), a database statement, a peer IP or a
 * request-header attribute is not on the list, so it never leaves.
 */
const KEPT_SPAN_KEYS = new Set([
  'http.method', 'http.request.method', 'http.request.method_original', 'http.status_code', 'http.response.status_code',
  'http.route', 'http.url', 'http.target', 'http.host', 'http.scheme', 'http.flavor',
  'http.request_content_length', 'http.request_content_length_uncompressed',
  'http.response_content_length', 'http.response_content_length_uncompressed',
  'url', 'url.full', 'url.path', 'url.scheme', 'server.address', 'server.port',
  'net.host.name', 'net.host.port', 'net.transport', 'network.protocol.name', 'network.protocol.version',
  'express.name', 'express.type', 'db.system', 'db.name', 'db.operation', 'db.operation.name', 'db.collection.name',
  'method', 'status_code', 'reason', 'type', 'category', 'level',
]);
const KEPT_SPAN_PREFIXES = ['sentry.', 'otel.'];

/**
 * The breadcrumb categories kept: outgoing requests only, whose URL loses its query and whose data is
 * allow-listed. Everything else is dropped whole, `console` above all: a log line is free text and can carry a
 * person's words (security sweep review f286). The console integration is also left out, so none is made.
 */
const KEPT_BREADCRUMB_CATEGORIES = new Set(['http', 'fetch', 'xhr', 'navigation']);

function keptSpanKey(key: string): boolean {
  return KEPT_SPAN_KEYS.has(key) || KEPT_SPAN_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** A URL, path or span name with its query string and fragment cut off. */
export function withoutQuery(text: string): string;
export function withoutQuery(text: unknown): unknown;
export function withoutQuery(text: unknown): unknown {
  return typeof text === 'string' ? text.replace(/[?#][^\s"']*/g, '') : text;
}

type Fields = Record<string, unknown>;

/** The request rebuilt from the allow-list: method, the URL without its query, and the kept headers. */
export function keptRequest<R extends object>(request: R): R {
  const source = request as Fields;
  const kept: Fields = {};
  for (const field of KEPT_REQUEST_FIELDS) {
    if (source[field] !== undefined) kept[field] = field === 'url' ? withoutQuery(source[field]) : source[field];
  }
  if (source.headers && typeof source.headers === 'object') {
    const headers: Fields = {};
    for (const [name, value] of Object.entries(source.headers as Fields)) {
      if (KEPT_HEADERS.has(name.toLowerCase())) headers[name] = value;
    }
    if (Object.keys(headers).length > 0) kept.headers = headers;
  }
  return kept as R;
}

/** Span or breadcrumb attributes rebuilt from the allow-list, URL-ish values without their query. */
function keptData(data: Fields): Fields {
  const kept: Fields = {};
  for (const [key, value] of Object.entries(data)) {
    if (keptSpanKey(key)) kept[key] = withoutQuery(value);
  }
  return kept;
}

type Span = { description?: string; op?: string; data?: object };
type Crumb = { category?: string; message?: string; data?: object };

/** A breadcrumb from a kept category, its message without a query and its data allow-listed; any other is dropped (null). */
export function keptBreadcrumb<C extends Crumb>(crumb: C): C | null {
  if (!crumb.category || !KEPT_BREADCRUMB_CATEGORIES.has(crumb.category)) return null;
  if (crumb.message !== undefined) crumb.message = withoutQuery(crumb.message);
  if (crumb.data) crumb.data = keptData(crumb.data as Fields);
  return crumb;
}
/**
 * An error's text without the row values Postgres writes into it: `Key (alias)=(Sam) already exists` keeps
 * its column and loses the value, and `Failing row contains (…)` loses the row (PR #171 review).
 */
export function withoutRowValues(text: string): string {
  return text
    .replace(/\(([^()]*)\)=\((?:[^()]|\([^()]*\))*\)/g, '($1)=(…)')
    .replace(/(Failing row contains )\(.*\)/gs, '$1(…)');
}
type Event = {
  message?: string;
  exception?: { values?: { value?: string }[] };
  transaction?: string;
  request?: object;
  spans?: Span[];
  contexts?: { trace?: Span };
  breadcrumbs?: Crumb[];
};

/**
 * A span keeps its allow-listed attributes, and its name loses any query. A database span's name is its
 * statement, so it becomes the operation only (`db select`): query text never leaves.
 */
export function scrubSpan<T extends Span>(span: T): T {
  const data = span.data as Fields | undefined;
  if (span.op?.startsWith('db') || data?.['db.system'] !== undefined) {
    const operation = data?.['db.operation'] ?? data?.['db.operation.name'];
    span.description = typeof operation === 'string' ? `db ${operation}` : 'db';
  } else if (span.description !== undefined) {
    span.description = withoutQuery(span.description);
  }
  if (data) (span as Span).data = keptData(data);
  return span;
}

/** Every event and transaction goes through here: request, spans, trace, breadcrumbs and error text. */
export function scrubEvent<T extends Event>(event: T): T {
  if (event.transaction !== undefined) event.transaction = withoutQuery(event.transaction);
  if (event.request) event.request = keptRequest(event.request);
  for (const span of event.spans ?? []) scrubSpan(span);
  if (event.contexts?.trace) scrubSpan(event.contexts.trace);
  if (event.breadcrumbs) event.breadcrumbs = event.breadcrumbs.map(keptBreadcrumb).filter((c): c is Crumb => c !== null);
  if (typeof event.message === 'string') event.message = withoutRowValues(event.message);
  for (const thrown of event.exception?.values ?? []) {
    if (typeof thrown.value === 'string') thrown.value = withoutRowValues(thrown.value);
  }
  return event;
}

/** Sentry's settings, in one place so a test can run Sentry exactly as the brain does. */
export function sentryOptions(env: Env): Sentry.NodeOptions {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.RETROSPECT_ENV ?? env.NODE_ENV ?? 'development',
    release: env.RENDER_GIT_COMMIT,
    tracesSampleRate: Number(env.SENTRY_TRACES_SAMPLE_RATE ?? 0.1),
    sendDefaultPii: false,
    // The defaults, minus Console (log lines are free text, f286), with Http and RequestData set as above.
    integrations: (defaults) => [
      ...defaults.filter((i) => !['Console', 'Http', 'RequestData'].includes(i.name)),
      Sentry.httpIntegration({ ignoreIncomingRequestBody: () => true, maxIncomingRequestBodySize: 'none' }),
      Sentry.requestDataIntegration({ include: { cookies: false, data: false, ip: false, query_string: false, headers: true, url: true } }),
    ],
    beforeBreadcrumb: (crumb) => keptBreadcrumb(crumb),
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeSendSpan: (span) => scrubSpan(span),
  };
}

if (process.env.SENTRY_DSN) {
  Sentry.init(sentryOptions(process.env));
}

export function captureException(error: unknown, context?: Record<string, unknown>): void {
  Sentry.captureException(error, { extra: context });
}

/** Something the founder should see that is not a bug. A new `key` is a new issue, so the tracker emails about it. Never a person's words. */
export function captureAlert(key: string[], message: string): void {
  console.warn(`[alert] ${message}`);
  Sentry.captureMessage(message, { level: 'warning', fingerprint: key });
}
