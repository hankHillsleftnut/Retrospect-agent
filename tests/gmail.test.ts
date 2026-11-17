import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gmailListUrl, GMAIL_QUERY, pageTokenFor } from '../src/connectors/gmail';

test('Gmail is asked for real conversations and sent mail, not marketing', () => {
  const q = new URL(gmailListUrl()).searchParams.get('q') ?? '';
  for (const left of ['category:promotions', 'category:social', 'category:updates', 'category:forums', 'in:spam', 'in:trash']) {
    assert.ok(q.includes(`-${left}`), `leaves out ${left}`);
  }
  assert.equal(q, GMAIL_QUERY);
});

test('paging carries on where the last sync stopped', () => {
  const url = new URL(gmailListUrl('next-page'));
  assert.equal(url.searchParams.get('pageToken'), 'next-page');
  assert.equal(url.searchParams.get('maxResults'), '25');
});

test('no page token on the first sync', () => {
  assert.equal(new URL(gmailListUrl('')).searchParams.has('pageToken'), false);
});

test('a page token from an older, unfiltered search is not reused', () => {
  assert.equal(pageTokenFor({ pageToken: 'old-token' }), undefined);
  assert.equal(pageTokenFor({ pageToken: 'tok', query: 'something else' }), undefined);
  assert.equal(pageTokenFor({ pageToken: 'tok', query: GMAIL_QUERY }), 'tok');
});

// ── Q4 (F390): the first sync reads several pages; every later sync reads one, as before ──

import { stopCode, syncGmail, backfillPages, isFirstSync, GMAIL_BACKFILL_PAGES_DEFAULT, GMAIL_BACKFILL_PAGES_MAX, GMAIL_PAGE_SIZE } from '../src/connectors/gmail';
import type { ConnectorContext } from '../src/connectors/connector';

const ctx = (cursor: Record<string, unknown> = {}): ConnectorContext => ({ userId: 'u', connectionId: 'c', providerId: 'gmail', cursor, payload: {} });

/** A fake mailbox of `pages` pages. Page tokens are p2, p3...; `failAt` makes one request fail (1-based count of all requests). */
function mailbox(pages: number, opts: { failAt?: number; error?: string } = {}) {
  const urls: string[] = [];
  const getJson = async <T,>(_context: ConnectorContext, url: string): Promise<T> => {
    urls.push(url);
    if (opts.failAt === urls.length) throw new Error(opts.error ?? 'gmail rate limited the sync');
    const u = new URL(url);
    if (u.pathname.endsWith('/messages')) {
      const page = Number((u.searchParams.get('pageToken') ?? 'p1').slice(1));
      return {
        messages: Array.from({ length: GMAIL_PAGE_SIZE }, (_, i) => ({ id: `m${page}-${i}`, threadId: `t${page}-${i}` })),
        nextPageToken: page < pages ? `p${page + 1}` : undefined,
      } as T;
    }
    const id = u.pathname.split('/').pop()!;
    return { id, threadId: `t-${id}`, internalDate: '1794000000000', labelIds: ['INBOX'], snippet: 'hello <b>there</b>', payload: { headers: [{ name: 'Subject', value: `About ${id}` }, { name: 'From', value: 'a@example.com' }] } } as T;
  };
  const lists = () => urls.filter((u) => new URL(u).pathname.endsWith('/messages'));
  return { getJson, urls, lists };
}

test('Q4: the first sync of a source reads six pages (150 messages) and leaves the cursor at the seventh', async () => {
  const box = mailbox(20);
  const r = await syncGmail(ctx({}), box.getJson, {});
  assert.equal(box.lists().length, GMAIL_BACKFILL_PAGES_DEFAULT);
  assert.equal(r.items.length, GMAIL_BACKFILL_PAGES_DEFAULT * GMAIL_PAGE_SIZE);
  assert.equal(new Set(r.items.map((i) => i.providerObjectId)).size, r.items.length, 'no message twice');
  assert.equal(r.cursorAfter.pageToken, `p${GMAIL_BACKFILL_PAGES_DEFAULT + 1}`);
  assert.equal(r.cursorAfter.query, GMAIL_QUERY);
  assert.equal(r.cursorAfter.backfilledPages, GMAIL_BACKFILL_PAGES_DEFAULT);
  assert.equal(new URL(box.lists()[0]!).searchParams.has('pageToken'), false, 'it starts at the newest mail');
});

test('Q4: the sync after it is the normal one: one page of 25 from where the backfill stopped, and no second backfill', async () => {
  const box = mailbox(20);
  const first = await syncGmail(ctx({}), box.getJson, {});
  const seen = new Set(first.items.map((i) => i.providerObjectId));
  const calls = box.urls.length;
  const second = await syncGmail(ctx(first.cursorAfter), box.getJson, {});
  assert.equal(box.urls.length - calls, 1 + GMAIL_PAGE_SIZE, 'one list and 25 messages');
  assert.equal(second.items.length, GMAIL_PAGE_SIZE);
  assert.ok(second.items.every((i) => !seen.has(i.providerObjectId)), 'nothing is read twice');
  assert.equal(second.cursorAfter.pageToken, `p${GMAIL_BACKFILL_PAGES_DEFAULT + 2}`);
  assert.equal(second.cursorAfter.backfilledPages, undefined);
});

test('Q4: a source that has synced before (any cursor at all) is never backfilled', async () => {
  for (const cursor of [{ query: GMAIL_QUERY, pageToken: '', completedAt: '2026-11-01T00:00:00Z' }, { pageToken: 'old-token' }, { query: GMAIL_QUERY, pageToken: 'p3' }]) {
    const box = mailbox(20);
    const r = await syncGmail(ctx(cursor), box.getJson, {});
    assert.equal(box.lists().length, 1);
    assert.equal(r.items.length, GMAIL_PAGE_SIZE);
  }
  assert.equal(isFirstSync({}), true);
  assert.equal(isFirstSync({ completedAt: 'x' }), false);
});

test('Q4: a small mailbox ends where it ends: the backfill stops at the last page', async () => {
  const box = mailbox(2);
  const r = await syncGmail(ctx({}), box.getJson, {});
  assert.equal(box.lists().length, 2);
  assert.equal(r.items.length, 2 * GMAIL_PAGE_SIZE);
  assert.equal(r.cursorAfter.pageToken, '');
});

test('Q4: the page count is 4 to 8 by setting, never more than 8, and 1 turns the backfill off', async () => {
  assert.equal(backfillPages({}), 6);
  assert.equal(backfillPages({ GMAIL_BACKFILL_PAGES: '4' }), 4);
  assert.equal(backfillPages({ GMAIL_BACKFILL_PAGES: '8' }), 8);
  assert.equal(backfillPages({ GMAIL_BACKFILL_PAGES: '50' }), GMAIL_BACKFILL_PAGES_MAX);
  assert.equal(backfillPages({ GMAIL_BACKFILL_PAGES: '1' }), 1);
  for (const bad of ['0', '-3', '2.5', 'many', '']) assert.equal(backfillPages({ GMAIL_BACKFILL_PAGES: bad }), GMAIL_BACKFILL_PAGES_DEFAULT);

  const box = mailbox(20);
  const r = await syncGmail(ctx({}), box.getJson, { GMAIL_BACKFILL_PAGES: '50' });
  assert.equal(box.lists().length, 8);
  assert.equal(r.items.length, 200);
});

test('Q4: rate limited part-way: the backfill stops, keeps the whole pages it has, and the cursor stays at the page that failed', async () => {
  // Page 1 is requests 1..26, page 2 is 27..52; the 60th request is a message on page 3.
  const box = mailbox(20, { failAt: 60 });
  const r = await syncGmail(ctx({}), box.getJson, {});
  assert.equal(r.items.length, 2 * GMAIL_PAGE_SIZE, 'a half-read page is not kept: it is read whole next time');
  assert.equal(r.cursorAfter.pageToken, 'p3');
  assert.equal(box.urls.length, 60, 'it stopped at the refusal: no retry loop');

  // Refused on the list call of a later page: the same.
  const atList = mailbox(20, { failAt: 27 });
  const r2 = await syncGmail(ctx({}), atList.getJson, {});
  assert.equal(r2.items.length, GMAIL_PAGE_SIZE);
  assert.equal(r2.cursorAfter.pageToken, 'p2');
});

test('Q4: a failure on the very first page fails the sync, as before (the job retries with its own back-off)', async () => {
  await assert.rejects(syncGmail(ctx({}), mailbox(20, { failAt: 1 }).getJson, {}), /rate limited/);
  await assert.rejects(syncGmail(ctx({}), mailbox(20, { failAt: 5, error: 'gmail API request failed (500)' }).getJson, {}), /500/);
});

test('Q4: the same search and the same fields: subject, people and snippet, never a body', async () => {
  const box = mailbox(3);
  const r = await syncGmail(ctx({}), box.getJson, {});
  for (const u of box.lists()) {
    assert.equal(new URL(u).searchParams.get('q'), GMAIL_QUERY);
    assert.equal(new URL(u).searchParams.get('maxResults'), '25');
  }
  for (const u of box.urls.filter((x) => !box.lists().includes(x))) assert.equal(new URL(u).searchParams.get('format'), 'metadata');
  const item = r.items[0]!;
  assert.equal(item.contentType, 'gmail');
  assert.equal((item.payload as { body_fetched: boolean }).body_fetched, false);
  assert.equal(item.canonicalText, 'Email: About m1-0\nFrom: a@example.com\nTo: \nSnippet: hello there');
});

test('L3 (PR #176 review): a backfill that stops on a later page says why, as a code only', async (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const events = () => log.mock.calls.map((c) => JSON.parse(String(c.arguments[0])) as Record<string, unknown>).filter((e) => e.event === 'gmail_backfill');
  // A revoked token on page 2: the job still succeeds with page 1, but the reason is on the log line.
  await syncGmail(ctx({}), mailbox(20, { failAt: 27, error: 'gmail API request failed (401)' }).getJson, {});
  await syncGmail(ctx({}), mailbox(20, { failAt: 60 }).getJson, {});
  await syncGmail(ctx({}), mailbox(3).getJson, {});
  assert.deepEqual(events().map((e) => [e.stoppedEarly, e.stoppedBy]), [[true, '401'], [true, '429'], [false, undefined]]);

  assert.equal(stopCode(new Error('gmail authorization failed')), '401');
  assert.equal(stopCode(Object.assign(new Error('x'), { status: 403 })), '403');
  assert.equal(stopCode(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 'ECONNRESET');
  assert.equal(stopCode(new TypeError('fetch failed: Dear Sam, about the offer')), 'TypeError', 'never the message');
  assert.equal(stopCode(undefined), 'unknown');
});
