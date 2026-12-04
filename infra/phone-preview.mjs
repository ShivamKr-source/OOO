import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPhonePreview } from '../services/fixture-oidc/phone-preview.mjs';
import { migrate } from '../services/api/dist/scripts/migrate.js';
import { createApplication } from '../services/api/dist/src/app.js';
import { readConfig } from '../services/api/dist/src/config.js';
import { Database } from '../services/api/dist/src/db.js';
import { startRetention } from '../services/api/dist/src/retention.js';

const require = createRequire(new URL('../services/api/package.json', import.meta.url));
const { Pool } = require('pg');
const root = fileURLToPath(new URL('../', import.meta.url));
const lifetimeMs = 12 * 60 * 60 * 1000;

function previewSettings(env) {
  const origin = new URL(env.ATLAS_PHONE_ORIGIN);
  if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/` ||
      ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('ATLAS_PHONE_ORIGIN must be the public HTTPS origin of the tunnel.');
  }
  const postgres = new URL(env.ATLAS_PHONE_POSTGRES_URL);
  if (!['postgres:', 'postgresql:'].includes(postgres.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(postgres.hostname) || postgres.pathname !== '/postgres' ||
      postgres.search || postgres.hash) {
    throw new Error('ATLAS_PHONE_POSTGRES_URL must point to the postgres maintenance database on loopback.');
  }
  const port = Number(env.ATLAS_PHONE_PORT ?? '8091');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid ATLAS_PHONE_PORT.');
  return { origin: origin.origin, postgres, port };
}

function buildWeb(origin, buildDirectory) {
  return new Promise((resolve, reject) => {
    const build = spawn('npm', ['--prefix', 'apps/web', 'run', 'build', '--', '--outDir', buildDirectory], {
      cwd: root, stdio: 'inherit', env: {
        ...process.env,
        VITE_FIELD_ATLAS_API: origin,
        VITE_FIELD_ATLAS_ISSUER: origin,
        VITE_FIELD_ATLAS_CLIENT_ID: 'field-atlas-mobile',
        VITE_FIELD_ATLAS_FIXTURE: 'false',
        VITE_FIELD_ATLAS_PHONE_PREVIEW: 'true',
      },
    });
    build.once('error', reject);
    build.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Phone preview web build failed.')));
  });
}

async function createPreviewDatabase(postgres) {
  const name = `field_atlas_phone_${randomBytes(8).toString('hex')}`;
  const password = randomBytes(24).toString('base64url');
  const admin = new Pool({ connectionString: postgres.href });
  try {
    // Both SQL identifiers and the password are generated above with fixed safe alphabets.
    await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
    await admin.query(`CREATE DATABASE ${name} OWNER ${name}`);
    await admin.query(`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC`);
  } finally {
    await admin.end();
  }
  const databaseUrl = new URL(postgres);
  databaseUrl.pathname = `/${name}`;
  const installer = new Pool({ connectionString: databaseUrl.href });
  try {
    await installer.query('CREATE EXTENSION postgis');
  } finally {
    await installer.end();
  }
  databaseUrl.username = name;
  databaseUrl.password = password;
  const database = new Database(databaseUrl.href);
  try {
    await migrate(database);
  } finally {
    await database.onApplicationShutdown();
  }
  return databaseUrl.href;
}

function waitForStop(expiresAt) {
  return new Promise((resolve) => {
    function stop() {
      clearTimeout(timer);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    }
    const timer = setTimeout(stop, expiresAt - Date.now());
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

async function main() {
  const { origin, postgres, port } = previewSettings(process.env);
  const buildDirectory = await mkdtemp(join(tmpdir(), 'field-atlas-phone-'));
  let app, gateway, stopRetention;
  try {
    await buildWeb(origin, buildDirectory);
    const databaseUrl = await createPreviewDatabase(postgres);
    const config = readConfig({
      NODE_ENV: 'production', ENABLE_FIXTURES: 'false', FIELD_ATLAS_ENABLE_REAL_WORLD: 'true',
      DATABASE_URL: databaseUrl, OIDC_ISSUER: origin, OIDC_JWKS_URL: `${origin}/jwks`,
      OIDC_AUDIENCE: 'field-atlas-api', CORS_ORIGINS: origin,
      CHECKPOINT_KEY: randomBytes(32).toString('base64'), CURSOR_SECRET: randomBytes(32).toString('hex'),
    });
    const runtime = await createApplication(config);
    app = runtime.app;
    await app.listen(0, '127.0.0.1');
    stopRetention = await startRetention(runtime.atlas, runtime.economy, runtime.social, false);
    const expiresAt = Date.now() + lifetimeMs;
    const passphrase = randomBytes(18).toString('base64url');
    gateway = await startPhonePreview({
      origin, apiPort: app.getHttpServer().address().port, port, buildDirectory, passphrase, expiresAt,
    });
    console.log(`Phone preview: ${origin}/\nPassphrase: ${passphrase}\nExpires: ${new Date(expiresAt).toISOString()}`);
    await waitForStop(expiresAt);
  } finally {
    if (gateway) {
      const closed = new Promise((resolve) => gateway.close(resolve));
      gateway.closeAllConnections();
      await closed;
    }
    if (stopRetention) await stopRetention();
    if (app) await app.close();
    await rm(buildDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`Phone preview could not start: ${error.message}`);
  process.exitCode = 1;
});
