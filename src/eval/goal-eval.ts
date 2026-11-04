import type { Checked, DropCode } from '../goals/read-check';
import type { LineKey } from '../goals/read';

export const FIELDS: LineKey[] = ['wants', 'shootingToward', 'whereTheyAre', 'couldAchieve'];
export type Verdict = 'supported' | 'partly' | 'not_supported';
export interface SheetRead {
  id: string;
  checked: Checked | null;
  evidence: Record<string, string>;
}
export interface Judged { readId: string; field: LineKey; verdict: Verdict; reason: string }
export type SheetRow =
  | { kind: 'kept'; readId: string; field: LineKey; line: string; quotes: string[]; evidence: string[]; judge?: Judged }
  | { kind: 'dropped'; code: DropCode };

/** Deliberately never accepts the unchecked read: dropped text cannot enter the sheet. */
export function buildSheetRows(reads: SheetRead[], judged: Judged[]): SheetRow[] {
  const rows: SheetRow[] = [];
  for (const read of reads) {
    if (!read.checked) continue;
    for (const field of FIELDS) {
      const line = read.checked.lines[field];
      if (line) {
        const evidence = line.cites.map((id) => {
          if (!(id in read.evidence)) throw new Error('missing_evidence');
          return read.evidence[id]!;
        });
        // Checked lines have already passed balanced quote verification.
        const quotes = [...line.text.matchAll(/["“”„]([^"“”„]+)["“”]/g)].map((m) => m[1]!);
        rows.push({ kind: 'kept', readId: read.id, field, line: line.text, quotes, evidence,
          judge: judged.find((j) => j.readId === read.id && j.field === field) });
      }
      const code = read.checked.dropped[field];
      if (code) rows.push({ kind: 'dropped', code });
    }
  }
  return rows;
}

// Text is always indented, so quoted evidence cannot masquerade as a rating or field header.
const block = (text: string) => text.split(/\r?\n/).map((s) => `    ${s}`).join('\n');
export function renderSheet(rows: SheetRow[]): string {
  const kept = rows.filter((r) => r.kind === 'kept');
  const dropped = rows.filter((r) => r.kind === 'dropped');
  const disagreements = kept.filter((r) => r.judge && r.judge.verdict !== 'supported').length;
  const text = ['# Goal read review', '', 'Fill rating: good / ok / wrong for each line.', '',
    `kept=${kept.length} dropped=${dropped.length} judge_disagreements=${disagreements}`, ''];
  const people = new Map<string, number>();
  let current: string | undefined;
  for (const row of rows) {
    if (row.kind === 'dropped') { text.push(`dropped: ${row.code}`, ''); continue; }
    if (current !== row.readId) {
      if (!people.has(row.readId)) people.set(row.readId, people.size + 1);
      text.push(`# Person ${people.get(row.readId)}`, '');
      current = row.readId;
    }
    text.push(`## ${row.field}`, 'line:', block(row.line), `quote: ${row.quotes.map((q) => q.replace(/[\r\n]/g, ' ')).join(' | ')}`,
      'evidence:', ...row.evidence.map(block), `judge: ${row.judge?.verdict ?? 'not_judged'}`,
      'reason:', block(row.judge?.reason ?? ''), 'rating: ', '');
  }
  return text.join('\n');
}

export function countRatings(sheet: string): Record<LineKey, { good: number; ok: number; wrong: number }> {
  const counts = Object.fromEntries(FIELDS.map((f) => [f, { good: 0, ok: 0, wrong: 0 }])) as Record<LineKey, { good: number; ok: number; wrong: number }>;
  let field: LineKey | undefined;
  for (const line of sheet.split(/\r?\n/)) {
    if (line.startsWith('## ')) field = FIELDS.find((f) => line === `## ${f}`);
    const rating = /^rating:\s*(good|ok|wrong)\s*$/.exec(line)?.[1] as 'good' | 'ok' | 'wrong' | undefined;
    if (field && rating) counts[field][rating]++;
    if (line.startsWith('rating:')) field = undefined;
  }
  return counts;
}
