import ts from 'typescript';

export interface RevokeSpec {
  url: string;
  auth: 'basic' | 'body' | 'bearer';
  tokenParam: string;
  clientIdParam?: string;
}

export interface ProviderReviewRule {
  revoke: RevokeSpec | null;
  readOnly: true;
  keeps: string;
  hosts: string[];
  readPosts: Array<{ host: string; path: string }>;
}

export type ReviewProviderId = 'spotify' | 'reddit' | 'pinterest' | 'tiktok' | 'linkedin' | 'x'
  | 'google' | 'google_docs' | 'gmail' | 'youtube' | 'google_calendar';

function rule(name: string, hosts: string[], revoke: RevokeSpec | null): ProviderReviewRule {
  return {
    revoke, readOnly: true, hosts, readPosts: [],
    keeps: `What was read from ${name} stays after disconnect until you delete it, and is deleted with your account.`,
  };
}

const googleRevoke: RevokeSpec = { url: 'https://oauth2.googleapis.com/revoke', auth: 'body', tokenParam: 'token' };

export const PROVIDER_REVIEW: Record<ReviewProviderId, ProviderReviewRule> = {
  spotify: rule('Spotify', ['api.spotify.com'], null),
  reddit: rule('Reddit', ['oauth.reddit.com'], { url: 'https://www.reddit.com/api/v1/revoke_token', auth: 'basic', tokenParam: 'token' }),
  pinterest: rule('Pinterest', ['api.pinterest.com'], null),
  tiktok: {
    ...rule('TikTok', ['open.tiktokapis.com'], { url: 'https://open.tiktokapis.com/v2/oauth/revoke/', auth: 'body', tokenParam: 'token', clientIdParam: 'client_key' }),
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

const tokenUrls = new Set([
  'https://oauth2.googleapis.com/token',
  'https://accounts.spotify.com/api/token',
  'https://www.reddit.com/api/v1/access_token',
  'https://api.pinterest.com/v5/oauth/token',
  'https://open.tiktokapis.com/v2/oauth/token/',
  'https://www.linkedin.com/oauth/v2/accessToken',
  'https://api.x.com/2/oauth2/token',
]);

/** Static review guard: GET, plus token POSTs, plus the listed read-POSTs.
 * Resolves the connectors' URL constants/builders without executing their code.
 * The shared OAuth transport is checked with the complete provider rule map.
 */
export function checkReadOnly(source: string, rules: ProviderReviewRule | Record<string, ProviderReviewRule>): string[] {
  const file = ts.createSourceFile('connector.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const shared = !('hosts' in rules);
  const entries: ProviderReviewRule[] = shared ? Object.values(rules) : [rules as ProviderReviewRule];
  const hosts = new Set(entries.flatMap((r) => r.hosts));
  const readPosts = entries.flatMap((r) => r.readPosts);
  const errors: string[] = [];
  const declarations = new Map<string, ts.Expression>();
  const functions = new Map<string, ts.FunctionDeclaration>();
  function collect(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.set(node.name.text, node.initializer);
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    ts.forEachChild(node, collect);
  }
  collect(file);
  const refreshConfigs = declarations.get('refreshConfigs');
  const knownTokenConfigs = shared && refreshConfigs && ts.isObjectLiteralExpression(refreshConfigs)
    && refreshConfigs.properties.length > 0 && refreshConfigs.properties.every((provider) => {
      if (!ts.isPropertyAssignment(provider) || !ts.isObjectLiteralExpression(provider.initializer)) return false;
      const tokenUrl = provider.initializer.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText(file) === 'tokenUrl');
      return tokenUrl && ts.isPropertyAssignment(tokenUrl) && ts.isStringLiteral(tokenUrl.initializer) && tokenUrls.has(tokenUrl.initializer.text);
    });
  function resolve(node: ts.Expression | undefined, seen = new Set<ts.Node>()): string | undefined {
    if (!node || seen.has(node)) return undefined;
    seen = new Set(seen).add(node);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((span) => (resolve(span.expression, seen) ?? '/value') + span.literal.text).join('');
    }
    if (ts.isIdentifier(node)) return resolve(declarations.get(node.text), seen);
    if (ts.isNewExpression(node) && node.expression.getText(file) === 'URL') return resolve(node.arguments?.[0], seen);
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'toString') return resolve(node.expression.expression, seen);
      const fn = functions.get(node.expression.getText(file));
      let result: string | undefined;
      function returns(child: ts.Node): void {
        if (ts.isReturnStatement(child)) result ??= resolve(child.expression, seen);
        else ts.forEachChild(child, returns);
      }
      if (fn?.body) returns(fn.body);
      return result;
    }
    return undefined;
  }
  function enclosingFunction(node: ts.Node): string | undefined {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isFunctionDeclaration(parent)) return parent.name?.text;
    }
    return undefined;
  }
  function visit(node: ts.Node): void {
    // Also inspect URL builders, including those passed through local helpers.
    const literal = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? resolve(node) : undefined;
    if (literal?.startsWith('https://') || literal?.startsWith('http://')) {
      try {
        const url = new URL(literal);
        if (url.protocol !== 'https:' || (!hosts.has(url.host) && !(shared && tokenUrls.has(literal)))) errors.push('URL outside provider hosts');
        if (shared && ts.isPropertyAssignment(node.parent) && node.parent.name.getText(file) === 'tokenUrl' && !tokenUrls.has(literal)) errors.push('Unknown token endpoint');
      } catch { errors.push('Invalid URL'); }
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(file);
      if (name === 'fetch' || name === 'oauthJson' || name === 'fetchJson') {
        const urlArg = node.arguments[name === 'fetch' ? 0 : 1];
        const init = node.arguments[name === 'fetch' ? 1 : 2];
        let method: string | undefined = 'GET';
        if (init) {
          if (!ts.isObjectLiteralExpression(init)) method = undefined;
          else for (const property of init.properties) {
            if (ts.isSpreadAssignment(property)) method = undefined;
            else if (ts.isPropertyAssignment(property) && property.name.getText(file).replace(/['"]/g, '') === 'method') method = resolve(property.initializer)?.toUpperCase();
          }
        }
        const tokenExchange = knownTokenConfigs && name === 'fetch' && urlArg?.getText(file) === 'provider.tokenUrl'
          && declarations.get('provider')?.getText(file) === 'refreshConfigs[context.providerId]' && enclosingFunction(node) === 'refreshCredentials';
        const forwarding = shared && name === 'fetch' && urlArg?.getText(file) === 'url' && enclosingFunction(node) === 'oauthJson';
        // The transport forwards already-checked connector options; no method override is allowed here.
        const forwardsInit = forwarding && init && ts.isObjectLiteralExpression(init)
          && init.properties.every((p) => ts.isSpreadAssignment(p) ? p.expression.getText(file) === 'init' : ts.isPropertyAssignment(p) && p.name.getText(file) === 'headers');
        const value = resolve(urlArg);
        let url: URL | undefined;
        try { if (value) url = new URL(value); } catch { /* reported below */ }
        if (!tokenExchange && !forwardsInit && (!url || url.protocol !== 'https:' || !hosts.has(url.host))) errors.push('Unapproved request URL');
        const readPost = method === 'POST' && url && readPosts.some((r) => r.host === url.host && r.path === url.pathname);
        if (!forwardsInit && method !== 'GET' && !(method === 'POST' && tokenExchange) && !readPost) errors.push('Request method is not read-only');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return errors;
}
