/**
 * Revoke the OAuth grants a person gave, when they delete their account, and one connection's grant when
 * they disconnect it (revokeConnectionGrant, run first by the delete_connection_data job: P4).
 *
 * The backend deletes the account; only the agent can read the encrypted tokens,
 * so it asks here first. Google's grant is one token behind every Google
 * connection (Docs, Gmail, YouTube, Calendar); revoking it once ends all of
 * them. Other providers use their published revocation rules. Best effort:
 * the account is deleted either way.
 */

import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';
import { loadIntegrationCredentials } from '../services/credential-vault';
import { config } from '../config';
import { PROVIDER_REVIEW, type ReviewProviderId } from './provider-rules';

const GOOGLE_PROVIDERS = new Set(['google', 'google_docs', 'gmail', 'youtube', 'google_calendar']);

export interface RevokeDeps {
  /** Every OAuth connection of the person; `status` lets a disconnect tell a live Google connection from one going away. */
  listConnections: (userId: string) => Promise<Array<{ id: string; provider_id: string; status?: string }>>;
  loadCredentials: (userId: string, connectionId: string) => Promise<Record<string, unknown>>;
  revokeGoogleToken: (token: string) => Promise<boolean>;
  // Optional for compatibility with existing Google-only callers and test stubs.
  // true: revoked. false: tried and failed (worth retrying). 'skipped': could not be tried or was
  // refused for a reason a retry will not fix (app credentials missing or rejected); never a success.
  revokeProviderToken?: (providerId: string, token: string) => Promise<boolean | 'skipped'>;
}

export interface RevokeResult { revoked: number; failed: number; skipped: number }

/**
 * The credential to send and the key that says two connections share one grant.
 * Undefined when there is nothing to revoke. TikTok documents only the access token,
 * so a TikTok refresh token is never sent in its place.
 */
export function grantOf(providerId: string, creds: Record<string, unknown>): { key: string; token: string; usable: boolean } | undefined {
  const refresh = typeof creds.refresh_token === 'string' ? creds.refresh_token : '';
  const access = typeof creds.access_token === 'string' ? creds.access_token : '';
  const google = GOOGLE_PROVIDERS.has(providerId);
  const accessOnly = PROVIDER_REVIEW[providerId as ReviewProviderId]?.revoke?.accessTokenOnly === true;
  const token = accessOnly ? access : refresh || access;
  if (!token) return refresh && accessOnly ? { key: JSON.stringify([providerId, refresh]), token: '', usable: false } : undefined;
  return { key: JSON.stringify([google ? 'google' : providerId, token]), token, usable: true };
}

// A hung provider must not hang account deletion; a timeout is a failure (retryable), never a success.
const REVOKE_TIMEOUT_MS = 10_000;

async function revokeProviderToken(providerId: string, token: string): Promise<boolean | 'skipped'> {
  const spec = PROVIDER_REVIEW[providerId as ReviewProviderId]?.revoke;
  if (!spec) return 'skipped';
  const clients: Record<string, [string, string]> = {
    reddit: [config.integrations.redditClientId, config.integrations.redditClientSecret],
    x: [config.integrations.xClientId, config.integrations.xClientSecret],
    tiktok: [config.integrations.tiktokClientKey, config.integrations.tiktokClientSecret],
    linkedin: [config.integrations.linkedinClientId, config.integrations.linkedinClientSecret],
  };
  const google = GOOGLE_PROVIDERS.has(providerId);
  const [clientId, clientSecret] = clients[providerId] ?? ['', ''];
  // Unconfigured: a retry cannot help, and it must not block a person's account deletion forever.
  if (!google && (!clientId || !clientSecret)) return 'skipped';
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams({ [spec.tokenParam]: token });
  if (spec.auth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else if (spec.auth === 'bearer') headers.Authorization = `Bearer ${token}`;
  else if (!google) {
    body.set(spec.clientIdParam ?? 'client_id', clientId);
    body.set('client_secret', clientSecret);
  }
  try {
    const response = await fetch(spec.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS) });
    if (response.status === 200 || response.status === 204) return true;
    // 401 can mean our own app credentials were rejected (rotated or wrong): the grant may be live.
    // Never a success; also not a retry loop that blocks deletion.
    if (response.status === 401) return 'skipped';
    if (response.status === 400) {
      const result = await response.json() as { error?: unknown };
      // Our own app credentials rejected: same as 401, recorded and not a loop that blocks deletion.
      if (result.error === 'invalid_client') return 'skipped';
      return result.error === 'invalid_token';
    }
    return false;
  } catch { return false; }
}

export const defaultRevokeDeps: RevokeDeps = {
  listConnections: async (userId) => {
    const { data, error } = await supabase.from(Tables.INTEGRATION_CONNECTIONS)
      .select('id,provider_id,status').eq('user_id', userId).eq('collection_mode', 'oauth_api');
    if (error) throw new Error(error.message);
    return (data ?? []) as Array<{ id: string; provider_id: string; status?: string }>;
  },
  loadCredentials: loadIntegrationCredentials,
  revokeProviderToken,
  revokeGoogleToken: async (token) => {
    const res = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    // 400 "invalid_token" means it was already revoked or expired: nothing left to end.
    return res.ok || res.status === 400;
  },
};

export async function revokeAccountGrants(userId: string, deps: RevokeDeps = defaultRevokeDeps): Promise<RevokeResult> {
  const connections = await deps.listConnections(userId);
  return revokeGrants(userId, connections, deps);
}

export async function revokeConnectionGrant(userId: string, connectionId: string, deps: RevokeDeps = defaultRevokeDeps): Promise<RevokeResult> {
  const connections = await deps.listConnections(userId);
  const target = connections.filter((c) => c.id === connectionId);
  // One Google grant backs every Google connection; revoking it for one disconnect would end the others.
  // Only a live one counts: a Google connection that is also disconnecting (P4) no longer needs the grant,
  // or the last of several disconnects would never revoke it.
  const sharesGoogleGrant = target.some((c) => GOOGLE_PROVIDERS.has(c.provider_id))
    && connections.some((c) => c.id !== connectionId && c.status !== 'disconnected' && GOOGLE_PROVIDERS.has(c.provider_id));
  if (sharesGoogleGrant) return { revoked: 0, failed: 0, skipped: 0 };
  return revokeGrants(userId, target, deps);
}

async function revokeGrants(userId: string, connections: Array<{ id: string; provider_id: string }>, deps: RevokeDeps): Promise<RevokeResult> {
  const done = new Set<string>();
  let revoked = 0;
  let failed = 0;
  let skipped = 0;
  for (const c of connections) {
    if (!PROVIDER_REVIEW[c.provider_id as ReviewProviderId]?.revoke) continue;
    try {
      const creds = await deps.loadCredentials(userId, c.id);
      const grant = grantOf(c.provider_id, creds);
      // No stored credential means there is no grant to revoke: not a failure.
      if (!grant) continue;
      if (done.has(grant.key)) continue;
      done.add(grant.key);
      // A credential we cannot send (TikTok refresh token only) is recorded, never reported as revoked.
      if (!grant.usable) { skipped += 1; continue; }
      const google = GOOGLE_PROVIDERS.has(c.provider_id);
      const outcome = google ? await deps.revokeGoogleToken(grant.token)
        : await (deps.revokeProviderToken ?? revokeProviderToken)(c.provider_id, grant.token);
      if (outcome === 'skipped') skipped += 1;
      else if (outcome) revoked += 1;
      else failed += 1;
    } catch {
      failed += 1; // a vault error -- keep going
    }
  }
  return { revoked, failed, skipped };
}
