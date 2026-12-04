import { createHash, generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import Provider, { errors } from 'oidc-provider';

export const phonePreviewClientId = 'field-atlas-mobile';
const subject = 'phone-preview-player';
const name = 'Field Atlas Phone Preview';
const resource = 'urn:field-atlas:api';
const hour = 60 * 60;
const apiMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const mediaTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.jpg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.wasm', 'application/wasm'],
  ['.woff2', 'font/woff2'],
]);
const appPolicy = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');
const authPolicy = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function send(response, status, message) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end(message);
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

async function readPassphrase(req) {
  const contentType = req.headers['content-type']?.split(';')[0].trim();
  if (contentType !== 'application/x-www-form-urlencoded') return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2_048) return undefined;
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  const values = form.getAll('passphrase');
  return values.length === 1 ? values[0] : undefined;
}

function signInPage(uid, rejected = false) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Field Atlas phone preview</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100svh; padding: 24px; display: grid; place-items: center; background: #192b2e; color: #25342d; font: 1rem system-ui, sans-serif; }
  main { width: min(100%, 26rem); padding: clamp(24px, 8vw, 40px); border-radius: 20px; background: #f4ecdb; }
  h1 { margin: 0 0 8px; font: 2.25rem Georgia, serif; }
  p { margin: 0 0 24px; }
  label { display: block; font-weight: 600; }
  input, button { width: 100%; min-height: 48px; margin-top: 8px; padding: 10px 12px; border: 1px solid #476451; border-radius: 8px; font: inherit; }
  input { background: #fffdf7; color: inherit; }
  button { background: #315740; color: #fffdf7; cursor: pointer; }
  input:focus-visible, button:focus-visible { outline: 2px solid #364f62; outline-offset: 2px; }
  .error { margin: 12px 0 0; color: #872747; }
</style>
</head>
<body><main><h1>Field Atlas</h1><p>Enter the phone preview passphrase to sign in.</p>
<form method="post" action="/preview/sign-in/${uid}">
<label for="passphrase">Preview passphrase</label>
<input id="passphrase" name="passphrase" type="password" required autocomplete="off" autocapitalize="none" spellcheck="false">
${rejected ? '<p class="error" role="alert">The passphrase did not match. Try again.</p>' : ''}
<button type="submit">Sign in</button>
</form></main></body></html>`;
}

function createIssuer(origin, expectedPassphrase, expiresAt) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signingKey = {
    ...privateKey.export({ format: 'jwk' }),
    kid: randomBytes(12).toString('hex'),
    use: 'sig',
    alg: 'RS256',
  };
  const ttl = (max) => () => Math.max(1, Math.min(max, Math.floor((expiresAt - Date.now()) / 1000)));
  const provider = new Provider(origin, {
    clients: [{
      client_id: phonePreviewClientId,
      client_name: 'Field Atlas Phone Preview',
      application_type: 'web',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      redirect_uris: [`${origin}/`],
    }],
    pkce: { required: () => true },
    responseTypes: ['code'],
    jwks: { keys: [signingKey] },
    cookies: {
      keys: [randomBytes(32).toString('hex')],
      short: { secure: true, httpOnly: true, sameSite: 'lax' },
      long: { secure: true, httpOnly: true, sameSite: 'lax' },
    },
    ttl: {
      AccessToken: ttl(3 * hour),
      AuthorizationCode: ttl(60),
      IdToken: ttl(3 * hour),
      Interaction: ttl(10 * 60),
      Session: ttl(3 * hour),
      Grant: ttl(24 * hour),
    },
    claims: { openid: ['sub'], profile: ['name'] },
    clientBasedCORS: (_ctx, candidate) => candidate === origin,
    features: {
      devInteractions: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, indicator) {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { scope: '', audience: 'field-atlas-api', accessTokenFormat: 'jwt' };
        },
      },
    },
    extraTokenClaims(_ctx, token) {
      return token.accountId === subject ? { name } : {};
    },
    findAccount(_ctx, sub) {
      if (sub !== subject) return undefined;
      return { accountId: sub, claims: () => ({ sub, name }) };
    },
    interactions: { url: (_ctx, { uid }) => `/preview/sign-in/${uid}` },
  });
  provider.proxy = true;
  provider.silent = true;

  provider.use(async (ctx, next) => {
    const match = /^\/preview\/sign-in\/([\w-]+)$/.exec(ctx.path);
    if (!match) return next();
    const [, uid] = match;
    ctx.set('Content-Security-Policy', authPolicy);
    let interaction;
    try {
      interaction = await provider.interactionDetails(ctx.req, ctx.res);
    } catch {
      ctx.status = 400;
      ctx.body = 'Sign-in expired. Start again in Field Atlas.';
      return;
    }
    if (interaction.uid !== uid || interaction.params.client_id !== phonePreviewClientId) {
      ctx.status = 400;
      ctx.body = 'Sign-in expired. Start again in Field Atlas.';
      return;
    }
    if (interaction.prompt.name === 'consent' && ctx.method === 'GET') {
      if (interaction.session?.accountId !== subject) { ctx.status = 403; return; }
      const { details } = interaction.prompt;
      const grant = interaction.grantId
        ? await provider.Grant.find(interaction.grantId)
        : new provider.Grant({ accountId: subject, clientId: phonePreviewClientId });
      if (!grant) { ctx.status = 400; return; }
      if (details.missingOIDCScope) grant.addOIDCScope(details.missingOIDCScope.join(' '));
      if (details.missingOIDCClaims) grant.addOIDCClaims(details.missingOIDCClaims);
      for (const [indicator, scopes] of Object.entries(details.missingResourceScopes ?? {})) {
        grant.addResourceScope(indicator, scopes.join(' '));
      }
      return provider.interactionFinished(ctx.req, ctx.res, { consent: { grantId: await grant.save() } });
    }
    if (interaction.prompt.name !== 'login' || !['GET', 'POST'].includes(ctx.method)) {
      ctx.status = 405;
      return;
    }
    if (ctx.method === 'POST') {
      if (ctx.get('Origin') !== origin) { ctx.status = 403; return; }
      const submitted = await readPassphrase(ctx.req);
      if (submitted !== undefined && timingSafeEqual(digest(submitted), expectedPassphrase)) {
        return provider.interactionFinished(
          ctx.req, ctx.res, { login: { accountId: subject } }, { mergeWithLastSubmission: false },
        );
      }
      ctx.status = 401;
    }
    ctx.type = 'html';
    ctx.body = signInPage(uid, ctx.method === 'POST');
  });

  return provider.callback();
}

function proxyApi(req, response, apiPort, path, origin) {
  if (!apiMethods.has(req.method)) return send(response, 405, 'Method unavailable.');
  if (req.headers.origin && req.headers.origin !== origin) {
    return send(response, 403, 'Request origin is unavailable.');
  }
  const headers = {};
  for (const name of ['accept', 'authorization', 'content-type', 'content-length', 'idempotency-key']) {
    if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
  }
  const upstream = request(
    { host: '127.0.0.1', port: apiPort, method: req.method, path, headers, timeout: 70_000 },
    (incoming) => {
      const status = incoming.statusCode ?? 502;
      if (status >= 300 && status < 400 && status !== 304) {
        incoming.resume();
        return send(response, 502, 'Atlas API unavailable.');
      }
      if (incoming.headers['content-type']) response.setHeader('Content-Type', incoming.headers['content-type']);
      response.writeHead(status);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    },
  );
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => {
    if (response.headersSent) response.destroy();
    else send(response, 502, 'Atlas API unavailable.');
  });
  response.on('close', () => upstream.destroy());
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

function staticName(path) {
  if (path === '/') return 'index.html';
  if (['/sw.js', '/atlas-manifest.json', '/atlas-cover.jpg', '/mark.svg'].includes(path)) return path.slice(1);
  if (/^\/assets\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(path)) return path.slice(1);
  return undefined;
}

async function serveAsset(req, response, root, name) {
  if (!['GET', 'HEAD'].includes(req.method)) return send(response, 405, 'Method unavailable.');
  const type = mediaTypes.get(extname(name));
  if (!type) return send(response, 404, 'Page unavailable.');
  const target = await realpath(resolve(root, name)).catch(() => undefined);
  if (!target || !target.startsWith(root + sep)) return send(response, 404, 'Page unavailable.');
  const file = await stat(target).catch(() => undefined);
  if (!file?.isFile()) return send(response, 404, 'Page unavailable.');
  if (name === 'index.html') response.setHeader('Content-Security-Policy', appPolicy);
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': file.size });
  if (req.method === 'HEAD') return response.end();
  await pipeline(createReadStream(target), response);
}

export async function startPhonePreview({
  origin,
  apiPort,
  port,
  buildDirectory,
  passphrase,
  expiresAt = Date.now() + 24 * hour * 1000,
}) {
  const address = new URL(origin);
  if (address.protocol !== 'https:' || address.origin !== origin) {
    throw new Error('Phone preview requires an exact HTTPS origin.');
  }
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65_535 ||
      !Number.isInteger(port) || port < 0 || port > 65_535 || apiPort === port) {
    throw new Error('Phone preview requires separate API and gateway ports.');
  }
  if (typeof passphrase !== 'string' || Buffer.byteLength(passphrase) < 24 ||
      Buffer.byteLength(passphrase) > 256) {
    throw new Error('Phone preview requires a generated strong passphrase.');
  }
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new Error('Phone preview requires a future expiration.');
  }
  const root = await realpath(buildDirectory);
  if (!(await stat(resolve(root, 'index.html'))).isFile()) {
    throw new Error('Build the Phone Preview app before starting the gateway.');
  }
  const identity = createIssuer(origin, digest(passphrase), expiresAt);
  const ownHosts = new Set([address.host, `127.0.0.1:${port}`, `localhost:${port}`]);

  async function handle(req, response) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'strict-origin');
    response.setHeader('Permissions-Policy', 'geolocation=(self)');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if (!ownHosts.has(req.headers.host)) return send(response, 421, 'Host unavailable.');
    if (Date.now() >= expiresAt) return send(response, 410, 'The phone preview has ended.');
    const rawUrl = req.url ?? '';
    const path = rawUrl.split('?')[0];
    if (!path.startsWith('/') || path.startsWith('//') || new URL(rawUrl, origin).pathname !== path) {
      return send(response, 400, 'Invalid request path.');
    }
    if (path.startsWith('/v1/')) {
      if (!/^\/v1\/[a-zA-Z0-9/_:-]+$/.test(path)) return send(response, 400, 'Invalid API path.');
      return proxyApi(req, response, apiPort, rawUrl, origin);
    }
    const asset = staticName(path);
    if (asset) return serveAsset(req, response, root, asset);
    if (!/^\/auth(?:\/[\w-]+)?$/.test(path) &&
        !/^\/preview\/sign-in\/[\w-]+$/.test(path) &&
        !['/.well-known/openid-configuration', '/jwks', '/token'].includes(path)) {
      return send(response, 404, 'Page unavailable.');
    }
    if (req.headers.origin && req.headers.origin !== origin) {
      return send(response, 403, 'Request origin is unavailable.');
    }
    delete req.headers.forwarded;
    delete req.headers['x-forwarded-for'];
    req.headers.host = address.host;
    req.headers['x-forwarded-host'] = address.host;
    req.headers['x-forwarded-proto'] = 'https';
    req.headers['x-forwarded-port'] = address.port || '443';
    return identity(req, response);
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (req, response) => {
    void handle(req, response).catch(() => {
      if (response.headersSent) response.destroy();
      else send(response, 500, 'The phone preview could not finish that request.');
    });
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      if (port === 0) {
        const { port: assigned } = server.address();
        ownHosts.add(`127.0.0.1:${assigned}`);
        ownHosts.add(`localhost:${assigned}`);
      }
      resolveListen();
    });
  });
  return server;
}
