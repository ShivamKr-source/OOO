import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { identityFile, readReleaseIdentity, webDirectory } from './build-release.mjs';

const identity = readReleaseIdentity();
const publicFiles = ['index.html', 'sw.js', 'atlas-manifest.json', 'mark.svg', 'atlas-cover.jpg'];
const builtIdentity = await readFile(identityFile, 'utf8').then(JSON.parse, () => {
  throw new Error('Run npm run release:build before starting the release');
});
if (Object.entries(identity).some(([key, value]) => builtIdentity[key] !== value)) {
  throw new Error('The release build and server must use the same OIDC settings');
}
await Promise.all(publicFiles.map((file) => access(join(webDirectory, file))));

process.env.NODE_ENV = 'production';
const [{ createApplication }, { readConfig }, { startRetention }] = await Promise.all([
  import('../services/api/dist/src/app.js'),
  import('../services/api/dist/src/config.js'),
  import('../services/api/dist/src/retention.js'),
]);
const require = createRequire(new URL('../services/api/package.json', import.meta.url));
const express = require('express');
const config = readConfig();
if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535');
}

const { app, atlas, economy, social } = await createApplication(config);
const server = app.getHttpAdapter().getInstance();
const oidcOrigin = new URL(identity.issuer).origin;
const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'none'",
  `connect-src 'self' ${oidcOrigin}`,
  "frame-ancestors 'none'",
  "object-src 'none'",
  "style-src 'self' 'unsafe-inline'",
].join('; ');

server.use((_request, response, next) => {
  response.set({
    'Content-Security-Policy': contentSecurityPolicy,
    'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});
server.get(['/', '/index.html'], (request, response) => {
  const isSignIn = ['code', 'error', 'state'].some((key) => key in request.query);
  response.set('Cache-Control', isSignIn ? 'private, no-store' : 'no-cache');
  response.sendFile(join(webDirectory, 'index.html'), { cacheControl: false });
});
for (const file of publicFiles.slice(1)) {
  server.get(`/${file}`, (_request, response) => {
    response.set('Cache-Control', 'no-cache');
    response.sendFile(join(webDirectory, file), { cacheControl: false });
  });
}
server.use('/assets', express.static(join(webDirectory, 'assets'), {
  cacheControl: false, index: false, redirect: false,
  setHeaders(response, path) {
    const versioned = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/i.test(path);
    response.setHeader('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache');
  },
}));

try {
  await app.listen(config.port, '0.0.0.0');
} catch (error) {
  await app.close();
  throw error;
}
const worker = config.embedRetentionWorker ? startRetention(atlas, economy, social, false) : undefined;
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    const stop = await worker;
    await stop?.();
  } finally {
    await app.close();
  }
}
function onSignal() {
  void shutdown().catch(() => {
    console.error('Field Atlas could not complete shutdown');
    process.exitCode = 1;
  });
}
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);
console.log(`Field Atlas listening on port ${config.port}`);
