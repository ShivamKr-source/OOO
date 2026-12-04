import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const webDirectory = resolve(root, 'dist/release/web');
export const identityFile = resolve(root, 'dist/release/identity.json');

export function readReleaseIdentity(env = process.env) {
  if (env.ENABLE_FIXTURES === 'true') throw new Error('Fixture mode cannot run in a release');
  for (const name of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_AUDIENCE']) {
    if (!env[name] || /\s/u.test(env[name])) throw new Error(`${name} is required without whitespace`);
  }

  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_AUDIENCE: audience } = env;
  const url = URL.parse(issuer);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      /(^|\.)localhost\.?$|^127\.|^\[::1\]$/i.test(url.hostname)) {
    throw new Error('OIDC_ISSUER must be a managed HTTPS issuer URL');
  }
  return { issuer, clientId, audience };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const identity = readReleaseIdentity();
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    VITE_FIELD_ATLAS_FIXTURE: 'false',
    VITE_FIELD_ATLAS_PHONE_PREVIEW: 'false',
    VITE_FIELD_ATLAS_API: '',
    VITE_FIELD_ATLAS_ISSUER: identity.issuer,
    VITE_FIELD_ATLAS_CLIENT_ID: identity.clientId,
    VITE_FIELD_ATLAS_OIDC_AUDIENCE: identity.audience,
  };
  const options = { cwd: root, env, stdio: 'inherit' };
  rmSync(identityFile, { force: true });
  execFileSync('npm', ['--prefix', 'services/api', 'run', 'build'], options);
  execFileSync('npm', ['--prefix', 'apps/web', 'run', 'build', '--', '--outDir', webDirectory, '--emptyOutDir'], options);
  writeFileSync(identityFile, JSON.stringify(identity));
}
