import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { readBody, type NodeKind } from './claims';

/** Confirm only a visible claim belonging to this user; repeats do not write. */
export async function confirmClaim(userId: string, kind: NodeKind, id: string, db: typeof supabase = supabase): Promise<{ confirmed: true } | null> {
  const claim = await readBody(userId, kind, id, db);
  if (!claim) return null;
  if (claim.confirmed) return { confirmed: true };

  const table = kind === 'answer' ? Tables.QUESTION_ANSWERS : Tables.ASSERTIONS;
  const values = kind === 'answer'
    ? { user_verdict: 'confirmed', verdict_at: new Date().toISOString() }
    : { assertion_kind: 'user_confirmed' };
  const { error } = await db.from(table).update(values).eq('user_id', userId).eq('id', id);
  if (error) throw new Error('claim confirmation failed');
  return { confirmed: true };
}
