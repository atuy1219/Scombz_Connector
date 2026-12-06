import { configured, digest, random, sign, verify, equalSecret } from './crypto.mjs';
export const json = (value, status = 200, headers = {}) =>
  Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
export const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export function htmlResponse(html, formRedirectUri) {
  // Browsers also check form-action on the 303 OAuth callback after approval.
  // Only the validated, registered callback origin may join the Worker itself.
  const formRedirectOrigin = validRedirect(formRedirectUri)
    ? ' ' + new URL(formRedirectUri).origin
    : '';
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // Preserve Origin on same-origin form POSTs while withholding referrers
      // from the external OAuth callback. no-referrer makes form Origin null.
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
        formRedirectOrigin,
    },
  });
}
export async function readBody(request, max = 65536) {
  if (Number(request.headers.get('content-length') ?? 0) > max) throw new Error('body too large');
  const reader = request.body?.getReader();
  if (!reader) return '';
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new Error('body too large');
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  const all = new Uint8Array(size);
  let i = 0;
  for (const c of chunks) {
    all.set(c, i);
    i += c.length;
  }
  return new TextDecoder().decode(all);
}
export async function admin(request, env) {
  return (
    configured(env) &&
    (await equalSecret(
      request.headers.get('authorization')?.replace(/^Bearer /, ''),
      env.ADMIN_TOKEN,
    ))
  );
}
function googleRedirect(value) {
  try {
    const u = new URL(value);
    return (
      u.protocol === 'https:' &&
      !u.port &&
      !u.username &&
      !u.password &&
      !u.hash &&
      [
        'oauth-redirect.googleusercontent.com',
        'oauth-redirect-sandbox.googleusercontent.com',
        'oauth-redirect-test.googleusercontent.com',
      ].includes(u.hostname) &&
      /^\/(r|a)\/[A-Za-z0-9._~-]+$/.test(u.pathname) &&
      !u.search
    );
  } catch {
    return false;
  }
}
const googleClient = (registration) =>
  registration.redirect_uris.length > 0 && registration.redirect_uris.every(googleRedirect);
function validRedirect(value) {
  try {
    const u = new URL(value);
    return (
      !u.hash &&
      !u.username &&
      !u.password &&
      (googleRedirect(value) ||
        (u.protocol === 'https:' &&
        ['chatgpt.com', 'chat.openai.com'].includes(u.hostname) &&
        !u.port) ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
    );
  } catch {
    return false;
  }
}
const oauthError = (error, description, status = 400) =>
  json({ error, error_description: description }, status);
export const resource = (origin) => origin + '/mcp';
async function client(env, id) {
  return verify(env, id, 'client');
}
const now = () => Math.floor(Date.now() / 1000);
async function clean(env) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(now()),
    env.DB.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(now()),
    env.DB.prepare('DELETE FROM oauth_scopes WHERE expires_at < ?').bind(now()),
  ]);
}
const supportedScopes = ['scombz:read', 'scombz:session'];
const scopeList = (scope) => [
  ...new Set(
    String(scope ?? '')
      .split(/\s+/)
      .filter(Boolean),
  ),
];
async function issue(env, clientId, audience, scope = 'scombz:read') {
  const access = random(),
    refresh = random();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO oauth_tokens(hash,kind,client_id,resource,expires_at) VALUES(?,?,?,?,?)',
    ).bind(await tokenHash(env, access), 'access', clientId, audience, now() + 3600),
    env.DB.prepare(
      'INSERT INTO oauth_tokens(hash,kind,client_id,resource,expires_at) VALUES(?,?,?,?,?)',
    ).bind(await tokenHash(env, refresh), 'refresh', clientId, audience, now() + 30 * 86400),
    env.DB.prepare('INSERT INTO oauth_scopes(hash,scope,expires_at) VALUES(?,?,?)').bind(
      await tokenHash(env, access),
      scope,
      now() + 3600,
    ),
    env.DB.prepare('INSERT INTO oauth_scopes(hash,scope,expires_at) VALUES(?,?,?)').bind(
      await tokenHash(env, refresh),
      scope,
      now() + 30 * 86400,
    ),
  ]);
  return json({
    access_token: access,
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: refresh,
    scope,
  });
}
export const tokenHash = (env, token) => digest(token + env.SESSION_ENCRYPTION_KEY);
export async function access(request, env, origin, requiredScope = 'scombz:read') {
  if (!configured(env)) return false;
  const token = request.headers.get('authorization')?.match(/^Bearer ([\w-]{43})$/)?.[1];
  if (!token) return false;
  const row = await env.DB.prepare(
    "SELECT COALESCE(s.scope,'scombz:read') AS scope FROM oauth_tokens t LEFT JOIN oauth_scopes s ON s.hash=t.hash WHERE t.hash=? AND t.kind='access' AND t.resource=? AND t.expires_at>?",
  )
    .bind(await tokenHash(env, token), resource(origin), now())
    .first();
  return !!row && scopeList(row.scope).includes(requiredScope);
}
export function challenge(origin, scope = 'scombz:read') {
  return (
    'Bearer resource_metadata="' +
    origin +
    '/.well-known/oauth-protected-resource/mcp", scope="' +
    scope +
    '"'
  );
}
export async function oauth(request, env, origin) {
  const url = new URL(request.url),
    path = url.pathname;
  if (
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-protected-resource/mcp'
  )
    return json({
      resource: resource(origin),
      authorization_servers: [origin],
      scopes_supported: supportedScopes,
      bearer_methods_supported: ['header'],
      resource_name: 'ScombZ Connector',
      resource_documentation: origin + '/',
    });
  if (path === '/.well-known/oauth-authorization-server')
    return json({
      issuer: origin,
      authorization_endpoint: origin + '/oauth/authorize',
      token_endpoint: origin + '/oauth/token',
      registration_endpoint: origin + '/oauth/register',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: supportedScopes,
    });
  if (!path.startsWith('/oauth/')) return null;
  if (!configured(env))
    return oauthError('temporarily_unavailable', 'Cloudflare SecretsとD1を設定してください。', 503);
  if (path === '/oauth/register' && request.method === 'POST') {
    let data;
    try {
      data = JSON.parse(await readBody(request, 8192));
    } catch {
      return oauthError('invalid_client_metadata', 'JSONの登録情報が必要です。');
    }
    if (
      !Array.isArray(data?.redirect_uris) ||
      !data.redirect_uris.length ||
      data.redirect_uris.length > 8 ||
      !data.redirect_uris.every(
        (u) => typeof u === 'string' && u.length <= 1024 && validRedirect(u),
      )
    )
      return oauthError(
        'invalid_redirect_uri',
        'ChatGPT、GeminiまたはローカルMCPクライアントのリダイレクトURLが必要です。',
      );
    const redirectUris = [...new Set(data.redirect_uris)],
      name = String(data.client_name ?? 'MCP client').slice(0, 80);
    const google = redirectUris.every(googleRedirect);
    const method = data.token_endpoint_auth_method ?? (google ? 'client_secret_basic' : 'none');
    if (
      !['none', 'client_secret_post', 'client_secret_basic'].includes(method) ||
      (!google && method !== 'none')
    )
      return oauthError('invalid_client_metadata', 'Unsupported client authentication method.');
    const secret = method === 'none' ? null : random();
    // Store only a secret digest in the signed, stateless client identifier.
    const clientId = await sign(env, {
      kind: 'client',
      redirect_uris: redirectUris,
      name,
      ...(secret ? { method, secret_hash: await digest(secret) } : {}),
    });
    return json(
      {
        client_id: clientId,
        client_id_issued_at: now(),
        client_name: name,
        redirect_uris: redirectUris,
        token_endpoint_auth_method: method,
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      201,
    );
  }
  if (path === '/oauth/authorize' && request.method === 'GET') {
    if (url.search.length > 12000) return oauthError('invalid_request', '入力が大きすぎます。');
    const p = url.searchParams,
      registration = await client(env, p.get('client_id'));
    if (!registration || !registration.redirect_uris.includes(p.get('redirect_uri')))
      return oauthError('invalid_request', '登録済みのclient_idとredirect_uriが必要です。');
    if (
      p.get('response_type') !== 'code' ||
      p.get('code_challenge_method') !== 'S256' ||
      !/^[-\w]{43}$/.test(p.get('code_challenge') ?? '')
    )
      return oauthError('invalid_request', 'S256 PKCEが必要です。');
    if ((p.get('resource') ?? (googleClient(registration) ? resource(origin) : null)) !== resource(origin))
      return oauthError('invalid_target', 'resourceにこのサーバーの /mcp URLを指定してください。');
    const scopes = scopeList(p.get('scope') ?? 'scombz:read');
    if (!scopes.length || scopes.some((x) => !supportedScopes.includes(x)))
      return oauthError('invalid_scope', 'scombz:read と scombz:session のみ対応しています。');
    const scope = scopes.join(' ');
    const ticket = await sign(env, {
      kind: 'consent',
      scope,
      exp: now() + 300,
      client_id: p.get('client_id'),
      redirect_uri: p.get('redirect_uri'),
      challenge: p.get('code_challenge'),
      resource: resource(origin),
      state: p.get('state') ?? '',
    });
    return htmlResponse(
      `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ScombZへの接続を承認</title><style>body{font:16px system-ui;max-width:560px;margin:60px auto;padding:24px;line-height:1.8}input,button{font:inherit;padding:12px;width:100%;box-sizing:border-box;margin:10px 0}code{overflow-wrap:anywhere}</style><h1>ScombZへの接続を承認</h1><p>${escape(registration.name)} に、あなたの時間割・教材・課題等を読み取る権限を与えます。</p>${scopes.includes('scombz:session') ? '<p><strong>ScombZ WebのSESSION Cookieを接続先のAIクライアントへ渡す権限も許可します。</strong>受け取った側は本人としてScombZへ直接アクセスできます。Cookieには提出・受験などの権限も含まれ、読み取り専用には制限できません。取得・調査にのみ使用し、書き込みには使用しないでください。Cookieを会話の本文・共有ファイル・GitHubに掲載しないでください。</p>' : ''}<p>戻り先: <code>${escape(new URL(p.get('redirect_uri')).origin)}</code></p><p>このWorkerの管理キーを入力してください。ScombZのパスワードは入力しません。</p><form method="post" action="/oauth/approve"><input type="hidden" name="ticket" value="${escape(ticket)}"><input name="admin_token" type="password" autocomplete="off" required aria-label="管理キー"><button>接続を承認</button></form></html>`,
      p.get('redirect_uri'),
    );
  }
  if (path === '/oauth/approve' && request.method === 'POST') {
    if (request.headers.get('origin') !== origin)
      return oauthError('access_denied', '別サイトからの承認は受け付けません。', 403);
    let form;
    try {
      form = new URLSearchParams(await readBody(request, 16384));
    } catch {
      return oauthError('invalid_request', '入力が大きすぎます。');
    }
    if (!(await equalSecret(form.get('admin_token'), env.ADMIN_TOKEN)))
      return oauthError('access_denied', '管理キーを確認してください。', 401);
    const ticket = await verify(env, form.get('ticket'), 'consent');
    if (!ticket || ticket.resource !== resource(origin))
      return oauthError(
        'invalid_request',
        '承認ページの期限が切れました。接続をやり直してください。',
      );
    await clean(env);
    const code = random();
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO oauth_codes(hash,client_id,redirect_uri,challenge,resource,expires_at) VALUES(?,?,?,?,?,?)',
      ).bind(
        await digest(code),
        ticket.client_id,
        ticket.redirect_uri,
        ticket.challenge,
        ticket.resource,
        now() + 120,
      ),
      env.DB.prepare('INSERT INTO oauth_scopes(hash,scope,expires_at) VALUES(?,?,?)').bind(
        await digest(code),
        ticket.scope ?? 'scombz:read',
        now() + 120,
      ),
    ]);
    const target = new URL(ticket.redirect_uri);
    target.searchParams.set('code', code);
    if (ticket.state) target.searchParams.set('state', ticket.state);
    // Google may redirect again to a Gemini origin. A form submission's CSP
    // form-action can block that later hop in Chromium. Finish the POST with
    // a new document and navigate from it instead of extending the form chain.
    if (googleRedirect(ticket.redirect_uri)) {
      const href = escape(target.href);
      const page = htmlResponse(
        `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="0;url=${href}"><title>接続を承認しました</title><style>body{font:16px system-ui;max-width:560px;margin:60px auto;padding:24px;line-height:1.8}</style><h1>接続を承認しました</h1><p>Googleへ戻ります。自動で移動しない場合は下のリンクを押してください。</p><p><a id="oauth-continue" href="${href}" rel="noreferrer">Googleへ戻る</a></p></html>`,
      );
      page.headers.set('Referrer-Policy', 'no-referrer');
      return page;
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: target.href,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }
  if (path === '/oauth/token' && request.method === 'POST') {
    let form;
    try {
      form = new URLSearchParams(await readBody(request, 16384));
    } catch {
      return oauthError('invalid_request', '入力が大きすぎます。');
    }
    let clientId = form.get('client_id');
    let suppliedSecret = form.get('client_secret');
    const authorization = request.headers.get('authorization');
    let method = suppliedSecret === null ? 'none' : 'client_secret_post';
    if (authorization !== null) {
      try {
        if (clientId !== null || suppliedSecret !== null || !/^Basic [A-Za-z0-9+/=]+$/i.test(authorization))
          throw new Error('invalid credentials');
        const credentials = atob(authorization.slice(6));
        const colon = credentials.indexOf(':');
        if (colon < 1) throw new Error('invalid credentials');
        const decode = (value) => decodeURIComponent(value.replaceAll('+', ' '));
        clientId = decode(credentials.slice(0, colon));
        suppliedSecret = decode(credentials.slice(colon + 1));
        method = 'client_secret_basic';
      } catch {
        return oauthError('invalid_client', 'クライアントを確認できません。', 401);
      }
    }
    const registration = await client(env, clientId);
    if (
      !registration ||
      (registration.method ?? 'none') !== method ||
      (method !== 'none' &&
        (!suppliedSecret || !(await equalSecret(await digest(suppliedSecret), registration.secret_hash))))
    )
      return oauthError('invalid_client', 'クライアントを確認できません。', 401);
    const audience = form.get('resource') ?? (googleClient(registration) ? resource(origin) : null);
    if (audience !== resource(origin))
      return oauthError('invalid_target', 'resourceを確認してください。');
    let grantedScope;
    if (form.get('grant_type') === 'authorization_code') {
      const hash = await digest(form.get('code') ?? ''),
        row = await env.DB.prepare('SELECT * FROM oauth_codes WHERE hash=? AND expires_at>?')
          .bind(hash, now())
          .first();
      const verifier = form.get('code_verifier') ?? '';
      if (
        !row ||
        row.client_id !== clientId ||
        row.redirect_uri !== form.get('redirect_uri') ||
        row.resource !== audience ||
        !/^[-\w.~]{43,128}$/.test(verifier) ||
        row.challenge !== (await digest(verifier))
      )
        return oauthError('invalid_grant', '認証コードまたはPKCEを確認できません。');
      grantedScope =
        (await env.DB.prepare('SELECT scope FROM oauth_scopes WHERE hash=?').bind(hash).first())
          ?.scope ?? 'scombz:read';
      const result = await env.DB.prepare('DELETE FROM oauth_codes WHERE hash=?').bind(hash).run();
      if (!result.meta.changes) return oauthError('invalid_grant', '認証コードは使用済みです。');
    } else if (form.get('grant_type') === 'refresh_token') {
      const refreshHash = await tokenHash(env, form.get('refresh_token') ?? '');
      grantedScope =
        (
          await env.DB.prepare('SELECT scope FROM oauth_scopes WHERE hash=?')
            .bind(refreshHash)
            .first()
        )?.scope ?? 'scombz:read';
      const result = await env.DB.prepare(
        "DELETE FROM oauth_tokens WHERE hash=? AND kind='refresh' AND client_id=? AND resource=? AND expires_at>? RETURNING hash",
      )
        .bind(await tokenHash(env, form.get('refresh_token') ?? ''), clientId, audience, now())
        .first();
      if (!result) return oauthError('invalid_grant', '再接続してください。');
    } else
      return oauthError(
        'unsupported_grant_type',
        'authorization_code または refresh_token を使用してください。',
      );
    await clean(env);
    return issue(env, clientId, audience, grantedScope);
  }
  return oauthError(
    'invalid_request',
    'このOAuthエンドポイント・メソッドには対応していません。',
    405,
  );
}
