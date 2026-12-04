import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  server: { fs: { allow: [fileURLToPath(new URL('.', import.meta.url)), fileURLToPath(new URL('../../packages/craft-core', import.meta.url))] } },
  build: { manifest: 'atlas-manifest.json', rollupOptions: { output: { manualChunks: { three: ['three'] } } } },
});
