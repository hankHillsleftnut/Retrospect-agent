import { config } from '../config';
import { loadIntegrationCredentials, storeIntegrationCredentials } from '../services/credential-vault';
import type { ConnectorContext } from './connector';
import { supabase } from '../db/supabase';
import { Tables } from '../db/tables';

interface ProviderRefreshConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  basicAuth?: boolean;
  clientIdParam?: string;
  clientSecretParam?: string;
}

const refreshConfigs: Record<string, ProviderRefreshConfig> = {
  google_docs: {
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: config.integrations.googleClientId,
    clientSecret: config.integrations.googleClientSecret,
  },
  gmail: {
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: config.integrations.googleClientId,
    clientSecret: config.integrations.googleClientSecret,
  },
  youtube: {
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientId: config.integrations.googleClientId,
    clientSecret: config.integrations.googleClientSecret,
  },
  spotify: {
    tokenUrl: 'https://accounts.spotify.com/api/token',
    clientId: config.integrations.spotifyClientId,
    clientSecret: config.integrations.spotifyClientSecret,
    basicAuth: true,
  },
  reddit: {
    tokenUrl: 'https://www.reddit.com/api/v1/access_token',
    clientId: config.integrations.redditClientId,
    clientSecret: config.integrations.redditClientSecret,
    basicAuth: true,
  },
  pinterest: {
    tokenUrl: 'https://api.pinterest.com/v5/oauth/token',
    clientId: config.integrations.pinterestClientId,
    clientSecret: config.integrations.pinterestClientSecret,
    basicAuth: true,
  },
  tiktok: {
    tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
    clientId: config.integrations.tiktokClientKey,
    clientSecret: config.integrations.tiktokClientSecret,
    clientIdParam: 'client_key',
  },
  linkedin: {
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    clientId: config.integrations.linkedinClientId,
    clientSecret: config.integrations.linkedinClientSecret,
  },
  x: {
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    clientId: config.integrations.xClientId,
    clientSecret: config.integrations.xClientSecret,
    basicAuth: true,
  },
};

async function refreshCredentials(context: ConnectorContext, credentials: Record<string, unknown>) {
  const provider = refreshConfigs[context.providerId];
  const refreshToken = typeof credentials.refresh_token === 'string' ? credentials.refresh_token : '';
  if (!provider || !refreshToken || !provider.clientId || !provider.clientSecret) {
    throw new Error(`${context.providerId} credentials expired and cannot be refreshed`);
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const params = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
  if (provider.basicAuth) {
    headers.Authorization = `Basic ${Buffer.from(`${provider.clientId}:${provider.clientSecret}`).toString('base64')}`;
  } else {
    params.set(provider.clientIdParam ?? 'client_id', provider.clientId);
    params.set(provider.clientSecretParam ?? 'client_secret', provider.clientSecret);
  }
  const response = await fetch(provider.tokenUrl, { method: 'POST', headers, body: params });
  const refreshed = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(`${context.providerId} token refresh failed (${response.status})`);
  const merged = { ...credentials, ...refreshed, refresh_token: refreshed.refresh_token ?? refreshToken };
  const expiresIn = typeof refreshed.expires_in === 'number' ? refreshed.expires_in : null;
  const stored = await storeRefreshedCredentials(context, merged, expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined);
  if (!stored) throw new Error(`${context.providerId} was disconnected during the sync; the refreshed token was not stored`);
  return merged;
}

export interface RefreshStoreDeps {
  /** The connection's status, or null when the row is gone. */
  status(connectionId: string): Promise<string | null>;
  store: typeof storeIntegrationCredentials;
  /** Deletes the connection's stored token. */
  forget(userId: string, connectionId: string): Promise<void>;
}

const defaultRefreshStoreDeps: RefreshStoreDeps = {
  async status(connectionId) {
    const { data, error } = await supabase.from(Tables.INTEGRATION_CONNECTIONS).select('status').eq('id', connectionId).maybeSingle();
    if (error) throw new Error(`connection status lookup failed (${error.code ?? 'unknown'})`);
    return (data as { status?: string } | null)?.status ?? null;
  },
  store: storeIntegrationCredentials,
  async forget(userId, connectionId) {
    const { error } = await supabase.from(Tables.INTEGRATION_CREDENTIALS).delete().eq('connection_id', connectionId).eq('user_id', userId);
    if (error) throw new Error(`delete stored token failed (${error.code ?? 'unknown'})`);
  },
};

/**
 * A sync already running when the person disconnects must not write a refreshed token back after the
 * disconnect deleted it (security sweep review L1, F266). The connection is checked right before the write;
 * a disconnected or vanished one gets nothing stored (false). It is checked again after the write, because
 * the write is slow (a key round trip, then an upsert) and a disconnect can land inside it: the upsert would
 * put back the row the disconnect just deleted. The disconnect sets the status before it deletes the token,
 * so the second check always sees it, and the token is deleted again (PR #171 review).
 */
export async function storeRefreshedCredentials(
  context: ConnectorContext,
  credentials: Record<string, unknown>,
  expiresAt: string | undefined,
  deps: RefreshStoreDeps = defaultRefreshStoreDeps,
): Promise<boolean> {
  const status = await deps.status(context.connectionId);
  if (status === null || status === 'disconnected') return false;
  await deps.store({ userId: context.userId, connectionId: context.connectionId, credentials, expiresAt });
  const after = await deps.status(context.connectionId);
  if (after === null || after === 'disconnected') {
    // The delete is tried twice; if the token still can't be removed it is said so it can be found,
    // and the error surfaces (the job fails) rather than the row being left silently.
    try {
      await deps.forget(context.userId, context.connectionId);
    } catch {
      try {
        await deps.forget(context.userId, context.connectionId);
      } catch (err) {
        console.error(JSON.stringify({ event: 'integration_disconnect_token_left', connectionId: context.connectionId }));
        throw err;
      }
    }
    return false;
  }
  return true;
}

export async function oauthJson<T>(
  context: ConnectorContext,
  url: string,
  init: RequestInit = {}
): Promise<T> {
  let credentials = await loadIntegrationCredentials(context.userId, context.connectionId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = typeof credentials.access_token === 'string' ? credentials.access_token : '';
    if (!token) throw new Error(`${context.providerId} credentials do not contain an access token`);
    const response = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'Retrospect/1.0',
        ...(init.headers ?? {}),
      },
    });
    if (response.status === 401 && attempt === 0) {
      credentials = await refreshCredentials(context, credentials);
      continue;
    }
    if (response.status === 429) throw new Error(`${context.providerId} rate limited the sync`);
    if (!response.ok) throw new Error(`${context.providerId} API request failed (${response.status})`);
    return await response.json() as T;
  }
  throw new Error(`${context.providerId} authorization failed`);
}

export function stripHtml(value: string): string {
  return value.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
