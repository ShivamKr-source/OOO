import { createRemoteJWKSet, jwtVerify } from 'jose';
import { createHash } from 'node:crypto';
import type { Database } from './db.js';
import type { Config } from './config.js';
import { fail } from './errors.js';

export interface Identity {
  sub: string;
  displayName: string;
  fixture: boolean;
}

export class IdentityProvider {
  private keys?: ReturnType<typeof createRemoteJWKSet>;
  private pendingKeys?: Promise<ReturnType<typeof createRemoteJWKSet>>;

  constructor(private readonly config: Config, private readonly database?: Database) {}

  private async discoverKeys() {
    let url = this.config.jwksUrl;
    if (!url) {
      const issuer = this.config.issuer.replace(/\/$/, '');
      const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('OIDC discovery unavailable');
      const metadata = await response.json() as { issuer?: string; jwks_uri?: string };
      if (metadata.issuer !== this.config.issuer || !metadata.jwks_uri) {
        throw new Error('OIDC metadata has an invalid issuer or JWKS URI');
      }
      url = new URL(metadata.jwks_uri);
    }
    if (this.config.production && url.protocol !== 'https:') throw new Error('JWKS requires HTTPS');
    this.keys = createRemoteJWKSet(url, { timeoutDuration: 5000 });
    return this.keys;
  }

  private async getKeys() {
    if (this.keys) return this.keys;
    this.pendingKeys ??= this.discoverKeys().finally(() => { this.pendingKeys = undefined; });
    return this.pendingKeys;
  }

  async authenticate(authorization: string | undefined): Promise<Identity> {
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);
    if (!match || match[1].length > 8192) fail(401, 'unauthorized', 'Sign in to access your atlas.');
    try {
      const { payload } = await jwtVerify(match[1], await this.getKeys(), {
        issuer: this.config.issuer,
        audience: this.config.audience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
      });
      if (!payload.sub || payload.sub.length > 255) throw new Error('Invalid subject');
      if (payload.fixture === true && !this.config.fixtureMode) throw new Error('Fixture identity disabled');
      if (this.database) {
        const fingerprint = createHash('sha256').update(`${this.config.issuer}\n${payload.sub}`).digest();
        const deleted = await this.database.pool.query('SELECT 1 FROM deleted_accounts WHERE identity_fingerprint=$1', [fingerprint]);
        if (deleted.rowCount) throw new Error('Deleted account');
      }
      return {
        sub: payload.sub,
        displayName: typeof payload.name === 'string' && payload.name.trim()
          ? payload.name.trim().slice(0, 100)
          : 'Explorer',
        fixture: payload.fixture === true,
      };
    } catch {
      fail(401, 'unauthorized', 'Your sign-in expired or could not be verified.');
    }
  }
}
