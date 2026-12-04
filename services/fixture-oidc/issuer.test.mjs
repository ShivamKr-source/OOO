import assert from 'node:assert/strict';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createIssuer } from './server.mjs';

const redirectUri = 'http://localhost:8080/';

async function hostedSignIn(issuer, accountId, redirect = redirectUri) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorize = new URL('/auth', issuer);
  authorize.search = new URLSearchParams({
    client_id: 'field-atlas-mobile', response_type: 'code', redirect_uri: redirect,
    scope: 'openid profile', state: 'fixture-state', nonce: 'fixture-nonce', prompt: 'login',
    code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  const cookies = new Map();
  async function request(url, options = {}) {
    const resp = await fetch(url, {
      ...options, redirect: 'manual',
      headers: { cookie: [...cookies.values()].join('; '), ...options.headers },
    });
    for (const header of resp.headers.getSetCookie()) {
      const pair = header.split(';')[0];
      const name = pair.split('=')[0];
      if (pair === `${name}=`) cookies.delete(name);
      else cookies.set(name, pair);
    }
    return resp;
  }

  let response = await request(authorize);
  let selected = false;
  for (let step = 0; step < 12; step++) {
    const location = response.headers.get('location');
    const next = location ? new URL(location, issuer) : undefined;
    if (next?.origin !== new URL(issuer).origin && next) {
      assert.equal(next.searchParams.get('state'), 'fixture-state');
      const code = next.searchParams.get('code');
      assert.ok(code);
      return async () => {
        const token = await fetch(new URL('/token', issuer), {
          method: 'POST',
          body: new URLSearchParams({
            client_id: 'field-atlas-mobile', grant_type: 'authorization_code',
            redirect_uri: redirect, code, code_verifier: verifier,
          }),
        });
        return { status: token.status, body: await token.json() };
      };
    }
    if (next) {
      response = await request(next);
      continue;
    }
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(selected, false);
    assert.match(await response.text(), /Choose a test player/);
    selected = true;
    response = await request(`${response.url}/${accountId}`, { method: 'POST', headers: { origin: issuer } });
  }
  assert.fail('Hosted sign-in did not return a code');
}

function claims(jwt, keys) {
  const [header, payload, signature] = jwt.split('.');
  const { kid } = JSON.parse(Buffer.from(header, 'base64url'));
  const jwk = keys.find((key) => key.kid === kid);
  assert.ok(jwk);
  assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`),
    createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url')));
  return JSON.parse(Buffer.from(payload, 'base64url'));
}

test('fixture issuer uses a hosted PKCE sign-in, distinct subjects, and one-use codes', async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const issuer = `http://127.0.0.1:${server.address().port}`;
  const provider = createIssuer(issuer);
  server.on('request', provider.callback());
  try {
    const { authorization_endpoint, jwks_uri } = await fetch(new URL('/.well-known/openid-configuration', issuer)).then((r) => r.json());
    assert.equal(authorization_endpoint, `${issuer}/auth`);
    const { keys } = await fetch(jwks_uri).then((r) => r.json());
    assert.equal(keys.length, 1);
    assert.equal(keys[0].d, undefined);

    const withoutPkce = new URL(authorization_endpoint);
    withoutPkce.search = new URLSearchParams({
      client_id: 'field-atlas-mobile', response_type: 'code', redirect_uri: redirectUri, scope: 'openid',
    }).toString();
    const rejected = await fetch(withoutPkce, { redirect: 'manual' });
    assert.equal(new URL(rejected.headers.get('location')).searchParams.get('error'), 'invalid_request');

    for (const [account, displayName, redirect] of [
      ['fixture-ada', 'Ada Mercer', redirectUri],
      ['fixture-rowan', 'Rowan Ellis', 'com.fieldatlas.app:/oauthredirect'],
    ]) {
      const exchange = await hostedSignIn(issuer, account, redirect);
      const tokens = await exchange();
      assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
      const access = claims(tokens.body.access_token, keys);
      const id = claims(tokens.body.id_token, keys);
      assert.equal(access.aud, 'field-atlas-api');
      assert.equal(access.iss, issuer);
      assert.equal(access.sub, account);
      assert.equal(access.name, displayName);
      assert.equal(access.fixture, true);
      assert.equal(id.sub, account);
      assert.equal(id.nonce, 'fixture-nonce');
      assert.equal((await exchange()).body.error, 'invalid_grant');
    }
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('fixture issuer refuses production startup', () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => createIssuer('http://localhost:8081'), /requires a development environment/);
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});
