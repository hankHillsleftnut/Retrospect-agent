import type { ConnectorContext, ConnectorResult, IntegrationConnector } from './connector';
import { oauthJson, stripHtml } from './oauth-http';

interface MessageList { messages?: { id: string; threadId: string }[]; nextPageToken?: string }
interface Part { headers?: { name: string; value: string }[] }
interface Message { id: string; threadId: string; internalDate?: string; labelIds?: string[]; payload?: Part; snippet?: string }

function header(part: Part | undefined, name: string): string {
  return part?.headers?.find((item) => item.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}
/**
 * Real conversations and what they sent -- not marketing. The first sync on the
 * founder's account (19 October 2026) was 25 messages of promotions,
 * newsletters and an overdue-library notice, each read into facts at a cost,
 * crowding out the calendar when questions about people were researched.
 * Gmail's own categories do the sorting.
 */
export const GMAIL_QUERY = '-category:promotions -category:social -category:updates -category:forums -in:spam -in:trash';

/** A page token belongs to the search that produced it; a cursor from a
 *  different search (e.g. before GMAIL_QUERY existed) starts again. */
export function pageTokenFor(cursor: Record<string, unknown>): string | undefined {
  return cursor.query === GMAIL_QUERY && typeof cursor.pageToken === 'string' && cursor.pageToken ? cursor.pageToken : undefined;
}

export function gmailListUrl(pageToken?: unknown): string {
  const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  url.searchParams.set('maxResults', String(GMAIL_PAGE_SIZE));
  url.searchParams.set('q', GMAIL_QUERY);
  if (typeof pageToken === 'string' && pageToken) url.searchParams.set('pageToken', pageToken);
  return url.toString();
}

/** Messages per page: one page is what every sync after the first reads. */
export const GMAIL_PAGE_SIZE = 25;
/** Pages the FIRST sync reads when GMAIL_BACKFILL_PAGES is unset (6 x 25 = 150 messages). */
export const GMAIL_BACKFILL_PAGES_DEFAULT = 6;
/** Never more than this on a first sync, whatever the setting says (8 x 25 = 200 messages). */
export const GMAIL_BACKFILL_PAGES_MAX = 8;

/**
 * How many pages the first sync reads (quick win Q4): GMAIL_BACKFILL_PAGES, a whole number from 1
 * to GMAIL_BACKFILL_PAGES_MAX. Unset or not a number: the default. 1 turns the backfill off (the
 * first sync is then one page, as it was before 16 Nov 2026).
 */
export function backfillPages(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.GMAIL_BACKFILL_PAGES);
  if (!Number.isInteger(n) || n < 1) return GMAIL_BACKFILL_PAGES_DEFAULT;
  return Math.min(n, GMAIL_BACKFILL_PAGES_MAX);
}

/** A source that has never completed a sync has an empty cursor (the worker passes `{}`). */
export function isFirstSync(cursor: Record<string, unknown>): boolean {
  return Object.keys(cursor).length === 0;
}

type GetJson = <T>(context: ConnectorContext, url: string) => Promise<T>;

/** One page of the list, each message read as subject, people and snippet (never the body). */
async function readPage(context: ConnectorContext, list: MessageList, getJson: GetJson): Promise<ConnectorResult['items']> {
  const items: ConnectorResult['items'] = [];
  for (const summary of list.messages ?? []) {
    const messageUrl = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${summary.id}`);
    messageUrl.searchParams.set('format', 'metadata');
    for (const metadataHeader of ['Subject', 'From', 'To', 'Cc', 'Reply-To', 'Date']) {
      messageUrl.searchParams.append('metadataHeaders', metadataHeader);
    }
    const message = await getJson<Message>(context, messageUrl.toString());
    const subject = header(message.payload, 'Subject') || '(No subject)';
    const from = header(message.payload, 'From');
    const to = header(message.payload, 'To');
    const cc = header(message.payload, 'Cc');
    const replyTo = header(message.payload, 'Reply-To');
    const providerDate = header(message.payload, 'Date');
    const snippet = stripHtml(message.snippet ?? '');
    const occurredAt = message.internalDate ? new Date(Number(message.internalDate)).toISOString() : undefined;
    const payload = {
      message_id: message.id,
      thread_id: message.threadId,
      subject,
      from,
      to,
      cc,
      reply_to: replyTo,
      provider_date: providerDate,
      snippet,
      labels: message.labelIds ?? [],
      body_fetched: false,
      attachments_fetched: false,
    };
    items.push({
      providerObjectType: 'email_message',
      providerObjectId: message.id,
      payload,
      canonicalType: 'communication',
      canonicalText: `Email: ${subject}\nFrom: ${from}\nTo: ${to}${cc ? `\nCc: ${cc}` : ''}${replyTo ? `\nReply-To: ${replyTo}` : ''}${snippet ? `\nSnippet: ${snippet}` : ''}`,
      normalizedData: payload,
      occurredAt,
      parserVersion: 'gmail-api-v2',
      normalizerVersion: 'email-message-v2',
      contentType: 'gmail',
      // labels and sender let the trust classifier tell sent mail, people and machines apart.
      metadata: { source: 'gmail', thread_id: message.threadId, subject, labels: message.labelIds ?? [], from },
    });
  }
  return items;
}

/**
 * One Gmail sync. Every sync but the first reads one page of 25 and leaves the cursor at the next
 * (older) page, as before: 25 messages per 6 hours.
 *
 * The FIRST sync of a source reads several pages in a row (Q4, F390): at 25 messages per 6 hours a
 * new person had about 100 mails on day one, and the first read of who they are happened before
 * most of them. Same search, same fields and the scope already granted (subject, people,
 * snippet; never a body or an attachment). The cursor is left at the page after the last one read,
 * so the normal sync carries on from there and nothing is read twice.
 *
 * Rate limits: requests go one at a time (a list, then each message), far under Gmail's per-user
 * limit, and the page count is capped (backfillPages). If Gmail refuses a request part-way (a 429,
 * or any other failure) once at least one page is in, the backfill stops there: what was read is
 * kept, the cursor stays at the page that failed, and the next scheduled sync picks it up. It is
 * not retried in a loop. The `gmail_backfill` log line says why it stopped (`stoppedBy`, a code only),
 * so a revoked token on page 2 is not hidden behind a job that reports success. A failure on the very first page fails the job, as before.
 */
/**
 * Why a backfill stopped, as a code only (review of PR #176, L3): an HTTP status when the failure names
 * one (oauth-http.ts puts it in the message), 429 for a rate limit, 401 for a revoked or disconnected
 * source, else the error's own code or class name. Never the message: it is not ours to log.
 */
export function stopCode(err: unknown): string {
  const e = (err ?? {}) as { status?: unknown; code?: unknown; name?: unknown; message?: unknown };
  if (typeof e.status === 'number') return String(e.status);
  const message = typeof e.message === 'string' ? e.message : '';
  const status = /\((\d{3})\)/.exec(message)?.[1];
  if (status) return status;
  if (/rate limited/i.test(message)) return '429';
  if (/authorization failed|access token|token refresh/i.test(message)) return '401';
  return typeof e.code === 'string' && e.code ? e.code : typeof e.name === 'string' && e.name ? e.name : 'unknown';
}

export async function syncGmail(context: ConnectorContext, getJson: GetJson = oauthJson, env: NodeJS.ProcessEnv = process.env): Promise<ConnectorResult> {
  const first = isFirstSync(context.cursor);
  const maxPages = first ? backfillPages(env) : 1;
  const items: ConnectorResult['items'] = [];
  let pageToken = pageTokenFor(context.cursor) ?? '';
  let pages = 0;
  let stoppedEarly = false;
  let stoppedBy: string | undefined;
  while (pages < maxPages) {
    let pageItems: ConnectorResult['items'];
    let next: string;
    try {
      const list = await getJson<MessageList>(context, gmailListUrl(pageToken));
      pageItems = await readPage(context, list, getJson);
      next = list.nextPageToken ?? '';
    } catch (err) {
      if (pages === 0) throw err;
      stoppedEarly = true;
      stoppedBy = stopCode(err);
      break;
    }
    items.push(...pageItems);
    pages += 1;
    pageToken = next;
    if (!next) break;
  }
  if (first) console.log(JSON.stringify({ event: 'gmail_backfill', pages, messages: items.length, stoppedEarly, ...(stoppedBy ? { stoppedBy } : {}) }));
  return {
    cursorAfter: {
      query: GMAIL_QUERY,
      pageToken,
      completedAt: new Date().toISOString(),
      ...(first ? { backfilledPages: pages } : {}),
    },
    items,
  };
}

export const gmailConnector: IntegrationConnector = {
  providerId: 'gmail',
  sync: (context) => syncGmail(context),
};
