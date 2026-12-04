import { fileURLToPath } from 'node:url';

export const defaultFixtureDirectory = fileURLToPath(new URL('../../../../fixtures/', import.meta.url));
export const migrationDirectory = fileURLToPath(new URL('../../migrations/', import.meta.url));

export interface Config {
  databaseUrl: string;
  issuer: string;
  jwksUrl?: URL;
  audience: string;
  fixtureMode: boolean;
  enableRealWorld: boolean;
  production: boolean;
  checkpointKey: Buffer;
  cursorSecret: string;
  fixtureDirectory: string;
  port: number;
  corsOrigins: Set<string>;
  embedRetentionWorker: boolean;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  const fixtureMode = env.ENABLE_FIXTURES === 'true';
  if (production && fixtureMode) throw new Error('Fixture mode cannot run in production');

  const issuer = env.OIDC_ISSUER;
  const audience = env.OIDC_AUDIENCE;
  const databaseUrl = env.DATABASE_URL;
  if (!issuer || !audience || !databaseUrl) {
    throw new Error('OIDC_ISSUER, OIDC_AUDIENCE, and DATABASE_URL are required');
  }
  const issuerUrl = new URL(issuer);
  const jwksUrl = env.OIDC_JWKS_URL ? new URL(env.OIDC_JWKS_URL) : undefined;
  const fixtureIssuer = env.FIXTURE_OIDC_ISSUER ?? 'http://localhost:8081';
  if (production && (
    issuer === fixtureIssuer || issuerUrl.protocol !== 'https:' ||
    ['localhost', '127.0.0.1', '[::1]'].includes(issuerUrl.hostname) ||
    (jwksUrl && jwksUrl.protocol !== 'https:')
  )) {
    throw new Error('Production requires a non-fixture HTTPS OIDC issuer and JWKS endpoint');
  }

  const checkpointKey = Buffer.from(env.CHECKPOINT_KEY ?? '', 'base64');
  const cursorSecret = env.CURSOR_SECRET ?? '';
  if (checkpointKey.length !== 32 || cursorSecret.length < 32) {
    throw new Error('CHECKPOINT_KEY must encode 32 bytes and CURSOR_SECRET must be at least 32 characters');
  }
  return {
    databaseUrl, issuer, audience, production, fixtureMode, checkpointKey, cursorSecret,
    enableRealWorld: production ? env.FIELD_ATLAS_ENABLE_REAL_WORLD === 'true' : env.FIELD_ATLAS_ENABLE_REAL_WORLD !== 'false',
    jwksUrl: jwksUrl ?? (fixtureMode ? new URL(`${issuer.replace(/\/$/, '')}/jwks`) : undefined),
    fixtureDirectory: env.FIXTURE_DIR ?? defaultFixtureDirectory,
    port: Number(env.PORT ?? '3000'),
    corsOrigins: new Set((env.CORS_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean)),
    embedRetentionWorker: env.EMBED_RETENTION_WORKER !== 'false',
  };
}
