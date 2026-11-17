/**
 * A fact's "when", made safe to store (B09; 16 November 2026).
 *
 * The extractor is asked for an ISO date "only if the text states when". Real
 * text says "in 2026", "March 2024", "last spring". On the founder's first
 * sync a bare year reached the database as it was written:
 *   facts FAILED: invalid input syntax for type timestamp with time zone: "2026"
 * and one bad date lost every fact in that batch.
 *
 * The column is a timestamp, so a partial date is stored as the first moment
 * it could mean (a year is 1 January, a month its first day), in UTC, and how
 * much of it was really stated is kept beside it (`precision`) so nothing
 * downstream mistakes "2026" for New Year's Day. Anything that is not a date
 * at all is null: the caller falls back to when the entry was written. Pure.
 */

export type EventTimePrecision = 'instant' | 'day' | 'month' | 'year';

export interface NormalizedEventTime {
  /** ISO 8601, UTC. */
  iso: string;
  precision: EventTimePrecision;
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
/** Years a fact in someone's life can plausibly carry. Outside it, the "year" is a number, not a date. */
const MIN_YEAR = 1900, MAX_YEAR = 2100;
const okYear = (y: number) => Number.isInteger(y) && y >= MIN_YEAR && y <= MAX_YEAR;
const pad = (n: number) => String(n).padStart(2, '0');
const utc = (y: number, m = 1, d = 1): string | null => {
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  // 2026-02-31 must not quietly become 3 March.
  if (!okYear(y) || back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}T00:00:00.000Z`;
};

export function normalizeEventTime(value: unknown): NormalizedEventTime | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : { iso: value.toISOString(), precision: 'instant' };
  if (typeof value === 'number') value = String(value);
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  let m: RegExpExecArray | null;

  // "2026"
  if ((m = /^(\d{4})$/.exec(s))) { const iso = utc(Number(m[1])); return iso ? { iso, precision: 'year' } : null; }
  // "2026-03", "2026/03", "2026-3"
  if ((m = /^(\d{4})[-/.](\d{1,2})$/.exec(s))) { const iso = utc(Number(m[1]), Number(m[2])); return iso ? { iso, precision: 'month' } : null; }
  // "03/2026", "3-2026"
  if ((m = /^(\d{1,2})[-/.](\d{4})$/.exec(s))) { const iso = utc(Number(m[2]), Number(m[1])); return iso ? { iso, precision: 'month' } : null; }
  // "March 2026", "Mar 2026", "March, 2026"
  if ((m = /^([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(s)) && MONTHS[m[1]!.toLowerCase()]) { const iso = utc(Number(m[2]), MONTHS[m[1]!.toLowerCase()]!); return iso ? { iso, precision: 'month' } : null; }
  // "2026 March"
  if ((m = /^(\d{4})\s+([A-Za-z]{3,9})\.?$/.exec(s)) && MONTHS[m[2]!.toLowerCase()]) { const iso = utc(Number(m[1]), MONTHS[m[2]!.toLowerCase()]!); return iso ? { iso, precision: 'month' } : null; }
  // "2026-03-14", "2026/3/14"
  if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s))) { const iso = utc(Number(m[1]), Number(m[2]), Number(m[3])); return iso ? { iso, precision: 'day' } : null; }
  // "14 March 2026", "March 14, 2026", "March 14th 2026"
  if ((m = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(s)) && MONTHS[m[2]!.toLowerCase()]) { const iso = utc(Number(m[3]), MONTHS[m[2]!.toLowerCase()]!, Number(m[1])); return iso ? { iso, precision: 'day' } : null; }
  if ((m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(s)) && MONTHS[m[1]!.toLowerCase()]) { const iso = utc(Number(m[3]), MONTHS[m[1]!.toLowerCase()]!, Number(m[2])); return iso ? { iso, precision: 'day' } : null; }

  // A date-time: ISO ("2026-03-14T09:30:00Z", "+02:00") and Postgres's own text ("2026-03-14 09:30:00+00",
  // "+0530"). Read by hand, never by Date.parse (PR #173 review, finding 8): Date.parse refuses the short
  // "+00" offset, and reads a time with no zone in the SERVER's time zone. A time with no zone is taken as
  // UTC, stated here, so the same words give the same moment on every machine. (The person's own zone is
  // not known at this point; the entry's content_date, which the fallback uses, always carries its offset.)
  if ((m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/.exec(s))) {
    const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number, number];
    const sec = Number(m[6] ?? 0), ms = Number(((m[7] ?? '') + '000').slice(0, 3));
    if (!utc(y, mo, d) || h > 23 || mi > 59 || sec > 59) return null;
    let offsetMinutes = 0;
    const zone = m[8];
    if (zone && zone.toUpperCase() !== 'Z') {
      const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone)!;
      const zh = Number(z[2]), zm = Number(z[3] ?? 0);
      if (zh > 14 || zm > 59) return null;
      offsetMinutes = (z[1] === '-' ? -1 : 1) * (zh * 60 + zm);
    }
    const at = new Date(Date.UTC(y, mo - 1, d, h, mi, sec, ms) - offsetMinutes * 60_000);
    return okYear(at.getUTCFullYear()) ? { iso: at.toISOString(), precision: 'instant' } : null;
  }
  // "last spring", "Q3", "next week", "2026-13", "20266": not something to store as a moment.
  return null;
}
