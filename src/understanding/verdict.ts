import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { readBody, type NodeKind } from './claims';

/** Confirm only a visible claim belonging to this user; repeats do not write. */
export async function confirmClaim(userId: string, kind: NodeKind, id: string, db: typeof supabase = supabase): Promise<{ confirmed: true } | null> {
  const claim = await readBody(userId, kind, id, db);
  if (!claim) return null;
  if (claim.confirmed) return { confirmed: true };

  if (kind === 'answer') {
    // service_role cannot UPDATE answers directly; the function can. It does not refuse an answer
    // rejected or retired after the read above (a migration would be needed to guard that).
    const { error } = await db.rpc('record_answer_verdict', { p_user: userId, p_answer: id, p_verdict: 'confirmed' });
    if (error) throw new Error('claim confirmation failed');
    return { confirmed: true };
  }
  // Same conditions as the read: a fact retired between read and write is not confirmed.
  const { data, error } = await db.from(Tables.ASSERTIONS).update({ assertion_kind: 'user_confirmed' })
    .eq('user_id', userId).eq('id', id).eq('status', 'active').select('id');
  if (error) throw new Error('claim confirmation failed');
  if (!data?.length) return null;
  return { confirmed: true };
}
