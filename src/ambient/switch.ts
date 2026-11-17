/**
 * Ambient on/off (founder's requirement, 20 Oct): "have an on/off switch so I
 * can turn off the ambient and turn on the ambient for every user."
 *
 * Two switches: the founder's master (AMBIENT_MASTER=off stops ambient for
 * everyone) and each person's own (users.ambient_enabled, migration 141).
 * Ambient = anything done without the person handing it over: syncing
 * connected sources, reading what syncs brought in, research, record patterns,
 * calendar placement. Off: only what they SEND is read.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { chunks } from '../db/paged';

export const masterOff = (env: NodeJS.ProcessEnv = process.env) => (env.AMBIENT_MASTER ?? '').toLowerCase() === 'off';

/** Postgres "undefined column": a database without migration 141 (the switch does not exist yet). */
const UNDEFINED_COLUMN = '42703';

/**
 * The people (of those given) whose ambient is off. One read, chunked.
 *
 * Fails CLOSED (review of PR #176, M2): if the switch cannot be read, everyone asked about counts as
 * off, and the failure is logged with its code only. "Off" is the safe answer: only what a person sent is
 * read, nothing is synced or paid for on their behalf, and the next run asks again. Before this, any
 * database error counted as "nobody is off", so a brief read failure ran ambient work for people who
 * had turned it off. The one error that still means "on" is the column not existing (a database from
 * before migration 141), which is how things behaved before there was a switch.
 */
export async function ambientOffAmong(userIds: string[], db: typeof supabase = supabase, env: NodeJS.ProcessEnv = process.env): Promise<Set<string>> {
  if (masterOff(env)) return new Set(userIds);
  const off = new Set<string>();
  for (const part of chunks([...new Set(userIds)])) {
    let data: unknown = null, error: { code?: string } | null = null;
    try {
      ({ data, error } = await db.from(Tables.USERS).select('id,ambient_enabled').in('id', part));
    } catch (err) {
      error = { code: (err as { code?: string }).code ?? (err as Error).name };
    }
    if (error?.code === UNDEFINED_COLUMN) return off;
    if (error) {
      console.error(`[ambient] switch could not be read for ${userIds.length} people code=${error.code ?? 'unknown'}; treated as off`);
      return new Set(userIds);
    }
    for (const u of (data ?? []) as Array<{ id: string; ambient_enabled: boolean | null }>) if (u.ambient_enabled === false) off.add(u.id);
  }
  return off;
}

/** One person's switch. Fails closed like ambientOffAmong: a database error means off, and is logged. */
export async function isAmbientOn(userId: string, db: typeof supabase = supabase, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return !(await ambientOffAmong([userId], db, env)).has(userId);
}

/** Unread items the person SENT (never passive syncs): all that's read with ambient off. */
export async function pendingSentIds(userId: string, sentTypes: Set<string>, db: typeof supabase = supabase): Promise<string[]> {
  const { data } = await db.from(Tables.RAW_CONTENT).select('id').eq('user_id', userId)
    .in('content_type', [...sentTypes]).in('processing_status', ['pending', 'failed']).limit(200);
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
}
