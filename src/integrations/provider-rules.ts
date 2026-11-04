export interface RevokeSpec {
  url: string;
  auth: 'basic' | 'body' | 'bearer';
  tokenParam: string;
  clientIdParam?: string;
  /** The provider documents only the access token for revoke: never send the refresh token. */
  accessTokenOnly?: boolean;
}

export interface ProviderReviewRule {
  revoke: RevokeSpec | null;
  hosts: string[];
  readPosts: Array<{ host: string; path: string }>;
}

export type ReviewProviderId = 'spotify' | 'reddit' | 'pinterest' | 'tiktok' | 'linkedin' | 'x'
  | 'google' | 'google_docs' | 'gmail' | 'youtube' | 'google_calendar';

function rule(_name: string, hosts: string[], revoke: RevokeSpec | null): ProviderReviewRule {
  return {
    revoke, hosts, readPosts: [],
  };
}

const googleRevoke: RevokeSpec = { url: 'https://oauth2.googleapis.com/revoke', auth: 'body', tokenParam: 'token' };

export const PROVIDER_REVIEW: Record<ReviewProviderId, ProviderReviewRule> = {
  spotify: rule('Spotify', ['api.spotify.com'], null),
  reddit: rule('Reddit', ['oauth.reddit.com'], { url: 'https://www.reddit.com/api/v1/revoke_token', auth: 'basic', tokenParam: 'token' }),
  pinterest: rule('Pinterest', ['api.pinterest.com'], null),
  tiktok: {
    ...rule('TikTok', ['open.tiktokapis.com'], { url: 'https://open.tiktokapis.com/v2/oauth/revoke/', auth: 'body', tokenParam: 'token', clientIdParam: 'client_key', accessTokenOnly: true }),
    // query body, no write
    readPosts: [{ host: 'open.tiktokapis.com', path: '/v2/video/list/' }],
  },
  linkedin: rule('LinkedIn', ['api.linkedin.com'], { url: 'https://www.linkedin.com/oauth/v2/revoke', auth: 'body', tokenParam: 'token', clientIdParam: 'client_id' }),
  x: rule('X', ['api.x.com'], { url: 'https://api.x.com/2/oauth2/revoke', auth: 'basic', tokenParam: 'token' }),
  google: rule('Google', ['www.googleapis.com', 'docs.googleapis.com', 'gmail.googleapis.com'], googleRevoke),
  google_docs: rule('Google Docs', ['www.googleapis.com', 'docs.googleapis.com'], googleRevoke),
  gmail: rule('Gmail', ['gmail.googleapis.com'], googleRevoke),
  youtube: rule('YouTube', ['www.googleapis.com'], googleRevoke),
  google_calendar: rule('Google Calendar', ['www.googleapis.com'], googleRevoke),
};

export const tokenUrls = new Set([
  'https://oauth2.googleapis.com/token',
  'https://accounts.spotify.com/api/token',
  'https://www.reddit.com/api/v1/access_token',
  'https://api.pinterest.com/v5/oauth/token',
  'https://open.tiktokapis.com/v2/oauth/token/',
  'https://www.linkedin.com/oauth/v2/accessToken',
  'https://api.x.com/2/oauth2/token',
]);
