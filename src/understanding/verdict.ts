import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { readBody, type NodeKind } from './claims';

/** Confirm only a visible claim belonging to this user; repeats do not write. */
export async function confirmClaim(userId: string, kind: NodeKind, id: string, db: typeof supabase = supabase): Promise<{ confirmed: true } | null> {
  const claim = await readBody(userId, kind, id, db);
  if (!claim) return null;
  if (claim.confirmed) return { confirmed: true };

  // service_role can confirm answers through this function, but cannot UPDATE them directly.
  const { error } = kind === 'answer'
    ? await db.rpc('record_answer_verdict', { p_user: userId, p_answer: id, p_verdict: 'confirmed' })
    : await db.from(Tables.ASSERTIONS).update({ assertion_kind: 'user_confirmed' }).eq('user_id', userId).eq('id', id);
  if (error) throw new Error('claim confirmation failed');
  return { confirmed: true };
}
