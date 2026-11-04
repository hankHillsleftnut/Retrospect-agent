// Test-only static review guard. Lives outside src/ so the server never loads the TypeScript compiler.
import ts from 'typescript';
import { tokenUrls, type ProviderReviewRule } from '../../src/integrations/provider-rules';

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
    // Network modules a connector must not reach around the guarded fetch with.
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && /^(node:)?(https?|http2|net|tls)$|^(undici|axios|got|node-fetch)$/.test(node.moduleSpecifier.text)) errors.push('Network module imported');
    // A URL's path or host changed after it was checked would defeat the check of the original.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      && ts.isPropertyAccessExpression(node.left) && /^(href|host|hostname|pathname|protocol|port|origin)$/.test(node.left.name.text)) errors.push('URL changed after construction');
    // `fetch` aliased, passed around, or read off globalThis is not a call the guard can see.
    if (ts.isIdentifier(node) && node.text === 'fetch' && !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node && ts.isCallExpression(node.parent.parent) && node.parent.parent.expression === node.parent)
      && !(ts.isFunctionDeclaration(node.parent) || ts.isParameter(node.parent) || ts.isPropertyAssignment(node.parent) && node.parent.name === node)) errors.push('fetch used outside a call');
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(https?|http2|axios|undici)$/.test(node.expression.expression.getText(file))) errors.push('Network module call');
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(file).replace(/^(globalThis|window|self)\./, '');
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
