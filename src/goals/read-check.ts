/**
 * BR.goal-read.check (goals v1 re-cut): the code check every line of a person's read must pass before anyone
 * sees it. Per line of `wants, shootingToward, whereTheyAre, couldAchieve`:
 *  - cites: ids not in the pack are removed; a line left with none is dropped (`no_cite`). couldAchieve needs
 *    two different known cites;
 *  - verdict words: dropped (`verdict`);
 *  - quotes: every span in quotation marks must pass `verifyExcerpt` against the OWN WORDS of a cited item
 *    (`own`: an excerpt read from something the person said or typed to us, or the words a goal row keeps
 *    as theirs), else the line is dropped (`quote_failed`), never repaired. A fact's text, an answer, a
 *    hypothesis and a goal title or description were written by a model: cited, never quoted (SHA-108).
 *    A background item (answer_who / answer_do, Q5; a want / in_the_way answer that mail, documents or
 *    calendar helped write, H1; a fact, excerpt or goal that came from mail, documents or calendar,
 *    SHA-108) has no own words, and is not a cite at all on wants / shootingToward;
 *  - a line not named in `guesses` needs at least one verified quote (`no_quote`); a named line may have none but
 *    still needs its cite. couldAchieve is always `guess: true`.
 * Drop reasons are codes only, never the line's text. Pure: nothing here logs or writes.
 */
import { verifyExcerpt } from '../brain/verify-span';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks } from '../db/paged';
import { hasVerdictWord } from './verdict-words';
import { LINE_KEYS, OWN_EVIDENCE_LINES, answerKinds, backgroundKind, factOfGoal, factText, goalItem, isContextKind, type GoalRead, type LineKey } from './read';
import { acceptedFactIds, factStandings, itemStandings } from './evidence-source';

export type DropCode = 'no_cite' | 'quote_failed' | 'verdict' | 'no_quote';
export interface CheckedLine { text: string; cites: string[]; guess: boolean }
export interface Checked { v: 1; lines: Partial<Record<LineKey, CheckedLine>>; dropped: Partial<Record<LineKey, DropCode>> }
export interface CheckResult { checked: Checked; kept: number; droppedCount: number }
/** `own`: the part of the item that is the person's own words (see read.ts, EvidenceItem). Quotes verify against this only. */
export type PackItem = { kind: string; text: string; own?: string };

const OPEN = /["\u201c\u201d\u201e\u00ab\u2018]/;
/** Which marks may close a span, by the mark that opened it. Any other quote mark inside a span is a nested quotation. */
const CLOSERS: Record<string, string> = { '"': '"\u201d', '\u201c': '"\u201d', '\u201d': '"\u201d', '\u201e': '"\u201c\u201d' };
/**
 * Spans in double quotes (straight or curly, mixed allowed). `balanced` is false when any quote mark is left over
 * (an unclosed or stray one) or when a quotation opens inside another one: such a line cannot be verified and is
 * dropped. German low-high pairs (\u201ex\u201c) and mixed straight/curly pairs that do not nest still extract.
 */
export function quotedSpans(text: string): { spans: string[]; balanced: boolean } {
  const spans: string[] = [];
  let outside = '', inner = '', opener = '', balanced = true;
  const chars = [...text];
  for (const [i, ch] of chars.entries()) {
    if (!opener) {
      if (CLOSERS[ch]) { opener = ch; inner = ''; } else outside += ch;
    } else if (CLOSERS[opener]!.includes(ch)) {
      // a straight mark closing a curly-opened span while a curly closer still follows is a nested quotation
      if (ch === '"' && opener !== '"' && chars.slice(i + 1).includes('\u201d')) balanced = false;
      spans.push(inner.trim()); opener = ''; outside += ' ';
    } else if (CLOSERS[ch]) {
      balanced = false; inner += ch; // a quotation opens while another is still open
    } else inner += ch;
  }
  if (opener) balanced = false;
  return { spans, balanced: balanced && !OPEN.test(outside.replace(/(?<=\p{L})\u2019|(?<=\p{L})'/gu, '')) };
}

export function checkRead(read: GoalRead, items: Map<string, PackItem>): CheckResult {
  const lines: Checked['lines'] = {};
  const dropped: Checked['dropped'] = {};
  const named = new Set<string>(Array.isArray(read?.guesses) ? read.guesses : []);
  for (const key of LINE_KEYS) {
    const raw = read?.lines?.[key];
    if (!raw) continue;
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    // Q5: background items (who they are, a normal week) may be cited, but what the person wants never rests on
    // one: on wants / shootingToward a background cite is removed like an unknown one.
    const cites = [...new Set((Array.isArray(raw.cites) ? raw.cites : []).filter((c): c is string => typeof c === 'string' && items.has(c) && !(OWN_EVIDENCE_LINES.has(key) && isContextKind(items.get(c)!.kind))))];
    if (!text || cites.length < (key === 'couldAchieve' ? 2 : 1)) { dropped[key] = 'no_cite'; continue; }
    if (hasVerdictWord(text)) { dropped[key] = 'verdict'; continue; }
    const { spans, balanced } = quotedSpans(text);
    // A quote is the person's words: it must be found in the own words of a cited item that is not background, on every line.
    const quotable = cites.map((c) => items.get(c)!).filter((i) => i.own && !isContextKind(i.kind)).map((i) => i.own!);
    if (!balanced || !spans.every((s) => quotable.some((own) => verifyExcerpt(s, own).ok))) { dropped[key] = 'quote_failed'; continue; }
    const guess = key === 'couldAchieve' || named.has(key);
    if (!guess && !spans.length) { dropped[key] = 'no_quote'; continue; }
    lines[key] = { text, cites, guess };
  }
  const kept = Object.keys(lines).length;
  return { checked: { v: 1, lines, dropped }, kept, droppedCount: Object.keys(dropped).length };
}

/**
 * Run the check again on a stored row (BR.goal-eval): reloads the items named in `evidence_ids` from their tables,
 * the same text the read was made from. Writes nothing.
 */
export async function recheck(db: typeof supabase, rowId: string): Promise<CheckResult> {
  const one = await db.from(Tables.GOAL_READS).select('user_id,read,evidence_ids').eq('id', rowId).limit(1);
  if (one.error || !one.data?.length) throw new Error(`recheck_row_${one.error?.code ?? 'missing'}`);
  const row = one.data[0] as { user_id: string; read: GoalRead; evidence_ids: string[] };
  const ids = Array.isArray(row.evidence_ids) ? row.evidence_ids : [];
  const byPrefix = (p: string) => ids.filter((i) => i.startsWith(`${p}:`)).map((i) => i.slice(p.length + 1));
  const items = new Map<string, PackItem>();
  const load = async (prefix: string, table: string, idCol: string, cols: string, fn: (r: Record<string, unknown>) => PackItem) => {
    for (const part of chunks(byPrefix(prefix))) {
      const r = await db.from(table).select(cols).eq('user_id', row.user_id).in(idCol, part);
      if (r.error) throw new Error(`recheck_${prefix}_${r.error.code ?? 'error'}`);
      for (const x of (r.data ?? []) as unknown as Record<string, unknown>[]) items.set(`${prefix}:${x[idCol] as string}`, fn(x));
    }
  };
  const fail = (code: string) => new Error(`recheck_${code}`);
  await load('fact', Tables.ASSERTIONS, 'id', 'id,predicate,object_value', (x) => ({ kind: x.predicate as string, text: factText(x.object_value) }));
  // SHA-108: the same rule as the read. A fact is evidence only when something said or typed to us supports it.
  const factIds = [...items.keys()].filter((id) => id.startsWith('fact:')).map((id) => id.slice(5));
  const goalRows: Array<{ id: string; title: string; description: string | null; origin_key: string | null }> = [];
  for (const part of chunks(byPrefix('goal'))) {
    const r = await db.from(Tables.GOALS).select('id,title,description,origin_key').eq('user_id', row.user_id).in('id', part);
    if (r.error) throw new Error(`recheck_goal_${r.error.code ?? 'error'}`);
    goalRows.push(...((r.data ?? []) as typeof goalRows));
  }
  const goalFacts = goalRows.map(factOfGoal).filter((id): id is string => Boolean(id));
  const standing = await factStandings(row.user_id, [...new Set([...factIds, ...goalFacts])], db, fail);
  for (const id of factIds) if (!standing.get(id)?.told) items.get(`fact:${id}`)!.kind = backgroundKind(items.get(`fact:${id}`)!.kind);
  // An excerpt is theirs to quote only when the item it was read from was said or typed to us.
  const excerpts: Array<{ id: string; excerpt: string | null; raw_content_id: string | null }> = [];
  for (const part of chunks(byPrefix('ex'))) {
    const r = await db.from(Tables.ASSERTION_EVIDENCE).select('id,excerpt,raw_content_id').eq('user_id', row.user_id).in('id', part);
    if (r.error) throw new Error(`recheck_ex_${r.error.code ?? 'error'}`);
    excerpts.push(...((r.data ?? []) as typeof excerpts));
  }
  const sources = await itemStandings(row.user_id, excerpts.map((e) => e.raw_content_id).filter((id): id is string => Boolean(id)), db, fail);
  for (const e of excerpts) {
    const text = e.excerpt ?? '';
    const told = e.raw_content_id ? sources.get(e.raw_content_id)?.told === true : false;
    items.set(`ex:${e.id}`, told ? { kind: 'excerpt', text, own: text } : { kind: backgroundKind('excerpt'), text });
  }
  await load('ans', Tables.CURRENT_ANSWERS, 'answer_id', 'answer_id,domain_id,answer', (x) => ({ kind: `answer_${x.domain_id as string}`, text: x.answer as string }));
  // H1: the same rule as the read. A want / in_the_way answer that rests on anything but what they said or typed is background.
  const answers = [...items].filter(([id]) => id.startsWith('ans:')).map(([id, item]) => ({ answer_id: id.slice(4), domain_id: item.kind.slice('answer_'.length) }));
  const kindOf = await answerKinds(row.user_id, answers, db).catch((e: Error) => { throw new Error(`recheck_ans_kind_${e.message}`); });
  for (const a of answers) items.get(`ans:${a.answer_id}`)!.kind = kindOf.get(a.answer_id)!;
  await load('hyp', Tables.HYPOTHESES, 'id', 'id,question,status', (x) => ({ kind: 'hypothesis', text: `${x.question as string} (they said ${x.status === 'confirmed' ? 'yes' : 'no'})` }));
  const accepted = goalFacts.some((id) => !standing.get(id)?.told) ? await acceptedFactIds(row.user_id, db, fail) : new Set<string>();
  for (const g of goalRows) {
    const fact = factOfGoal(g);
    items.set(`goal:${g.id}`, goalItem(g, fact ? standing.get(fact)?.told === true || accepted.has(fact) : true));
  }
  return checkRead(row.read, items);
}
