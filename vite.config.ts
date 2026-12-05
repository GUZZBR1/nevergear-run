import { defineConfig } from 'vite';

export default defineConfig({
  server: { host: 'localhost', port: 5173 },
  // The default `iife` output turns `import.meta.url` into `self.location`, and an AudioWorklet has no `self`.
  worker: { format: 'es' },
});
