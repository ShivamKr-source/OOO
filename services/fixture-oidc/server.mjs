import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import Provider, { errors } from 'oidc-provider';

export const fixtureAccounts = {
  'fixture-ada': 'Ada Mercer',
  'fixture-rowan': 'Rowan Ellis',
};

const clientId = 'field-atlas-mobile';
const redirectUris = [
  'http://localhost:8080/',
  'http://127.0.0.1:8080/',
  'com.fieldatlas.app:/oauthredirect',
];
const webOrigins = new Set(redirectUris.slice(0, 2).map((uri) => new URL(uri).origin));

export function createIssuer(issuer, audience = 'field-atlas-api') {
  if (process.env.NODE_ENV === 'production') throw new Error('The fixture OIDC issuer requires a development environment');
  const issuerUrl = new URL(issuer);
  const resource = 'urn:field-atlas:api';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const signingKey = { ...privateKey.export({ format: 'jwk' }), kid: randomBytes(12).toString('hex'), use: 'sig', alg: 'RS256' };

  const provider = new Provider(issuer, {
    clients: [{
      client_id: clientId,
      client_name: 'Field Atlas',
      application_type: 'native',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      redirect_uris: redirectUris,
    }],
    pkce: { required: () => true },
    responseTypes: ['code'],
    jwks: { keys: [signingKey] },
    cookies: {
      keys: [randomBytes(32).toString('hex')],
      short: { secure: issuerUrl.protocol === 'https:', sameSite: 'lax' },
      long: { secure: issuerUrl.protocol === 'https:', sameSite: 'lax' },
    },
    claims: { openid: ['sub'], profile: ['name'] },
    clientBasedCORS: (_ctx, origin) => webOrigins.has(origin),
    features: {
      devInteractions: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo(_ctx, indicator) {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { scope: '', audience, accessTokenFormat: 'jwt', accessTokenTTL: 60 * 60 };
        },
      },
    },
    extraTokenClaims(_ctx, token) {
      return { fixture: true, name: fixtureAccounts[token.accountId] };
    },
    findAccount(_ctx, sub) {
      if (!Object.hasOwn(fixtureAccounts, sub)) return undefined;
      return { accountId: sub, claims: () => ({ sub, name: fixtureAccounts[sub] }) };
    },
    interactions: { url: (_ctx, { uid }) => `/fixture/sign-in/${uid}` },
  });

  provider.use(async (ctx, next) => {
    const route = /^\/fixture\/sign-in\/([\w-]+)(?:\/(fixture-ada|fixture-rowan|cancel))?$/.exec(ctx.path);
    if (!route) return next();
    ctx.set('Cache-Control', 'no-store');
    ctx.set('X-Content-Type-Options', 'nosniff');
    // Chromium checks form-action through the redirect back to the registered client.
    const replyOrigins = [...webOrigins, 'com.fieldatlas.app:'].join(' ');
    ctx.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${replyOrigins}; frame-ancestors 'none'`);
    const [, uid, selection] = route;
    let interaction;
    try {
      interaction = await provider.interactionDetails(ctx.req, ctx.res);
    } catch {
      ctx.throw(400, 'Sign-in expired. Start again in Field Atlas.');
    }
    if (interaction.uid !== uid || interaction.params.client_id !== clientId) ctx.throw(400);

    if (ctx.method === 'POST' && selection && interaction.prompt.name === 'login') {
      if (ctx.get('Origin') !== issuerUrl.origin) ctx.throw(403);
      const submission = selection === 'cancel' ? { error: 'access_denied' } : { login: { accountId: selection } };
      return provider.interactionFinished(ctx.req, ctx.res, submission, { mergeWithLastSubmission: false });
    }

    if (ctx.method !== 'GET' || selection) ctx.throw(405);
    if (interaction.prompt.name === 'consent') {
      const { details } = interaction.prompt;
      const grant = interaction.grantId
        ? await provider.Grant.find(interaction.grantId)
        : new provider.Grant({ accountId: interaction.session.accountId, clientId });
      if (details.missingOIDCScope) grant.addOIDCScope(details.missingOIDCScope.join(' '));
      if (details.missingOIDCClaims) grant.addOIDCClaims(details.missingOIDCClaims);
      for (const [indicator, scopes] of Object.entries(details.missingResourceScopes ?? {})) {
        grant.addResourceScope(indicator, scopes.join(' '));
      }
      return provider.interactionFinished(ctx.req, ctx.res, { consent: { grantId: await grant.save() } });
    }

    if (interaction.prompt.name !== 'login') ctx.throw(400);
    ctx.type = 'html';
    ctx.body = signInPage(uid);
  });
  return provider;
}

function signInPage(uid) {
  const options = Object.entries(fixtureAccounts).map(([id, name]) =>
    `<form method="post" action="/fixture/sign-in/${uid}/${id}"><button>${name}</button></form>`
  ).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to Field Atlas</title>
<style>
  * { box-sizing: border-box; }
  body { display: grid; min-height: 100svh; margin: 0; padding: 24px; place-items: center; background: #17282c; color: #273c3c; font: 1rem system-ui, sans-serif; }
  main { width: min(100%, 26rem); padding: clamp(24px, 8vw, 40px); border-radius: 20px; background: #f7efdc; }
  h1 { margin: 0 0 8px; font: 2.5rem Georgia, serif; }
  p { margin: 0 0 24px; }
  button { width: 100%; min-height: 48px; margin-top: 8px; padding: 10px 15px; border: 1px solid #315952; border-radius: 9px; background: #d8e5d4; color: #223d38; font: inherit; cursor: pointer; }
  button:hover { background: #c0d6c3; }
  button:focus-visible { outline: 3px solid #275b53; outline-offset: 3px; }
  .cancel button { border: 0; background: transparent; text-decoration: underline; }
</style>
</head>
<body><main><h1>Field Atlas</h1><p>Choose a test player to sign in.</p>
${options}
<form class="cancel" method="post" action="/fixture/sign-in/${uid}/cancel"><button>Cancel</button></form>
</main></body></html>`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const issuer = process.env.OIDC_ISSUER ?? 'http://localhost:8081';
  const port = Number(process.env.OIDC_PORT ?? 8081);
  createIssuer(issuer, process.env.OIDC_AUDIENCE).listen(
    port, process.env.OIDC_FIXTURE_HOST ?? '127.0.0.1',
    () => console.log(`Field Atlas fixture sign-in available at ${issuer}`),
  );
}
