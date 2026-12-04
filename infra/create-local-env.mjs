import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const file = new URL('../.env.local', import.meta.url);
const dbPassword = randomBytes(24).toString('hex');
const connection = `postgresql://field_atlas:${dbPassword}@127.0.0.1:54329`;
const env = {
  POSTGRES_PASSWORD: dbPassword,
  DATABASE_URL: `${connection}/field_atlas`,
  TEST_DATABASE_URL: `${connection}/field_atlas_test`,
  ENABLE_FIXTURES: 'true',
  OIDC_ISSUER: 'http://localhost:8081',
  OIDC_AUDIENCE: 'field-atlas-api',
  CORS_ORIGINS: 'http://localhost:8080,http://127.0.0.1:8080',
  CHECKPOINT_KEY: randomBytes(32).toString('base64'),
  CURSOR_SECRET: randomBytes(32).toString('hex'),
};
try {
  writeFileSync(file, Object.entries(env).map(([key, value]) => `${key}=${value}\n`).join(''), { flag: 'wx', mode: 0o600 });
  console.log('Created .env.local for Field Atlas.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
