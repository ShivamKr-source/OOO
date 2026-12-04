const loopback = ['localhost', '127.0.0.1'].includes(location.hostname);

export const isDemo = loopback && import.meta.env.VITE_FIELD_ATLAS_FIXTURE === 'true';
const apiOrigin = (import.meta.env.VITE_FIELD_ATLAS_API || (isDemo ? 'http://localhost:3000' : location.origin)).replace(/\/$/, '');
const issuer = import.meta.env.VITE_FIELD_ATLAS_ISSUER ?? (isDemo ? 'http://localhost:8081' : '');
const clientId = import.meta.env.VITE_FIELD_ATLAS_CLIENT_ID ?? 'field-atlas-mobile';
const audience = import.meta.env.VITE_FIELD_ATLAS_OIDC_AUDIENCE;
export const isPhonePreview = import.meta.env.VITE_FIELD_ATLAS_PHONE_PREVIEW === 'true';
const pendingKey = 'field-atlas-web-pkce';
const sessionKey = 'field-atlas-web-session';

export type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export function authenticated(token: string): Request {
  return async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    if (!isDemo && new URL(apiOrigin).protocol !== 'https:') throw new Error('Field Atlas requires an HTTPS API.');
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(`${apiOrigin}/v1${path}`, {
      ...init,
      headers,
      cache: 'no-store',
      signal: init.signal ?? AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new ApiError(response.status, result.code ?? 'request_failed',
        result.message ?? 'Field Atlas could not complete that request.');
    }
    return result as T;
  };
}

export function mutation(request: Request, path: string, body: unknown = {}, method = 'POST', key: string = crypto.randomUUID()) {
  return request(path, { method, headers: { 'Idempotency-Key': key }, body: JSON.stringify(body) });
}

function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function safeEndpoint(value: string) {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' && !(isDemo && parsed.origin === new URL(issuer).origin)) {
    throw new Error('The sign-in provider must use HTTPS.');
  }
  return parsed.href;
}

async function metadata() {
  if (!issuer) throw new Error('Set the Field Atlas sign-in provider before signing in.');
  const response = await fetch(safeEndpoint(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`), {
    cache: 'no-store', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('The sign-in service is unavailable.');
  const discovery = await response.json();
  if (discovery.issuer !== issuer) throw new Error('The sign-in provider returned an unexpected issuer.');
  return { auth: safeEndpoint(discovery.authorization_endpoint), token: safeEndpoint(discovery.token_endpoint) };
}

export async function signIn() {
  const settings = await metadata();
  const verifier = base64(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const redirect = `${location.origin}/`;
  sessionStorage.setItem(pendingKey, JSON.stringify({ verifier, state, redirect, hash: location.hash }));
  const url = new URL(settings.auth);
  const params = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirect, scope: 'openid profile',
    state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  if (audience) params.set('audience', audience);
  if (isDemo || isPhonePreview) params.set('prompt', 'login');
  url.search = params.toString();
  location.assign(url);
}

export async function restoreSession() {
  const url = new URL(location.href);
  if (!url.searchParams.has('code') && !url.searchParams.has('error')) return sessionStorage.getItem(sessionKey);
  const pending = sessionStorage.getItem(pendingKey);
  sessionStorage.removeItem(pendingKey);
  history.replaceState(null, '', '/');
  if (!pending) throw new Error('Start sign-in again.');
  const { verifier, state, redirect, hash } = JSON.parse(pending);
  if (url.searchParams.get('state') !== state) throw new Error('The sign-in response did not match this session.');
  const code = url.searchParams.get('code');
  if (!code) throw new Error('Sign-in was canceled.');
  const settings = await metadata();
  const response = await fetch(settings.token, {
    method: 'POST', body: new URLSearchParams({
      client_id: clientId, code, grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: verifier,
    }),
  });
  if (!response.ok) throw new Error('The sign-in code could not be exchanged.');
  const { access_token } = await response.json();
  if (typeof access_token !== 'string') throw new Error('The sign-in service returned no access token.');
  sessionStorage.setItem(sessionKey, access_token);
  if (typeof hash === 'string' && /^#[a-z]+$/.test(hash)) history.replaceState(null, '', `/${hash}`);
  return access_token as string;
}

export function clearSession() { sessionStorage.removeItem(sessionKey); }
