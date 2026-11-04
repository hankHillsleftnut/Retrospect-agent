/**
 * Revoke the OAuth grants a person gave, when they delete their account.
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
  listConnections: (userId: string) => Promise<Array<{ id: string; provider_id: string }>>;
  loadCredentials: (userId: string, connectionId: string) => Promise<Record<string, unknown>>;
  revokeGoogleToken: (token: string) => Promise<boolean>;
  // Optional for compatibility with existing Google-only callers and test stubs.
  revokeProviderToken?: (providerId: string, token: string) => Promise<boolean>;
}

async function revokeProviderToken(providerId: string, token: string): Promise<boolean> {
  const spec = PROVIDER_REVIEW[providerId as ReviewProviderId]?.revoke;
  if (!spec) return false;
  const clients: Record<string, [string, string]> = {
    reddit: [config.integrations.redditClientId, config.integrations.redditClientSecret],
    x: [config.integrations.xClientId, config.integrations.xClientSecret],
    tiktok: [config.integrations.tiktokClientKey, config.integrations.tiktokClientSecret],
    linkedin: [config.integrations.linkedinClientId, config.integrations.linkedinClientSecret],
  };
  const google = GOOGLE_PROVIDERS.has(providerId);
  const [clientId, clientSecret] = clients[providerId] ?? ['', ''];
  if (!google && (!clientId || !clientSecret)) return false;
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams({ [spec.tokenParam]: token });
  if (spec.auth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  else if (spec.auth === 'bearer') headers.Authorization = `Bearer ${token}`;
  else if (!google) {
    body.set(spec.clientIdParam ?? 'client_id', clientId);
    body.set('client_secret', clientSecret);
  }
  try {
    const response = await fetch(spec.url, { method: 'POST', headers, body });
    if (response.status === 200 || response.status === 204 || response.status === 401) return true;
    if (response.status === 400) {
      const result = await response.json() as { error?: unknown };
      return result.error === 'invalid_token';
    }
    return false;
  } catch { return false; }
}

export const defaultRevokeDeps: RevokeDeps = {
  listConnections: async (userId) => {
    const { data, error } = await supabase.from(Tables.INTEGRATION_CONNECTIONS)
      .select('id,provider_id').eq('user_id', userId).eq('collection_mode', 'oauth_api');
    if (error) throw new Error(error.message);
    return (data ?? []) as Array<{ id: string; provider_id: string }>;
  },
  loadCredentials: loadIntegrationCredentials,
  revokeProviderToken,
  revokeGoogleToken: async (token) => {
    const res = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    });
    // 400 "invalid_token" means it was already revoked or expired: nothing left to end.
    return res.ok || res.status === 400;
  },
};

export async function revokeAccountGrants(userId: string, deps: RevokeDeps = defaultRevokeDeps): Promise<{ revoked: number; failed: number }> {
  const connections = await deps.listConnections(userId);
  return revokeGrants(userId, connections, deps);
}

export async function revokeConnectionGrant(userId: string, connectionId: string, deps: RevokeDeps = defaultRevokeDeps): Promise<{ revoked: number; failed: number }> {
  const connections = await deps.listConnections(userId);
  return revokeGrants(userId, connections.filter((c) => c.id === connectionId), deps);
}

async function revokeGrants(userId: string, connections: Array<{ id: string; provider_id: string }>, deps: RevokeDeps): Promise<{ revoked: number; failed: number }> {
  const done = new Set<string>();
  let revoked = 0;
  let failed = 0;
  for (const c of connections) {
    if (!PROVIDER_REVIEW[c.provider_id as ReviewProviderId]?.revoke) continue;
    try {
      const creds = await deps.loadCredentials(userId, c.id);
      const refresh = typeof creds.refresh_token === 'string' ? creds.refresh_token : '';
      const access = typeof creds.access_token === 'string' ? creds.access_token : '';
      const token = refresh || access;
      const google = GOOGLE_PROVIDERS.has(c.provider_id);
      if (!token) {
        // The Google deletion caller uses empty credentials for an unfinished connect.
        if (!google) failed += 1;
        continue;
      }
      const key = JSON.stringify([google ? 'google' : c.provider_id, token]);
      if (done.has(key)) continue;
      done.add(key);
      const ok = google ? await deps.revokeGoogleToken(token)
        : await (deps.revokeProviderToken ?? revokeProviderToken)(c.provider_id, token);
      if (ok) revoked += 1;
      else failed += 1;
    } catch {
      failed += 1; // no stored credential, or a vault error -- keep going
    }
  }
  return { revoked, failed };
}
