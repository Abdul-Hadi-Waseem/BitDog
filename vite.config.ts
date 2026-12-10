import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { DEV_PORT, LOOPBACK } from './src/server/config.ts';

// Vite requires a default export here.
export default defineConfig({
  root: 'src/web',
  plugins: [react(), tailwindcss()],
  // The files load from this machine, so one large script costs nothing.
  build: { outDir: '../../dist/web', emptyOutDir: true, chunkSizeWarningLimit: 3000 },
  server: { host: LOOPBACK, proxy: { '/api': `http://${LOOPBACK}:${DEV_PORT}` } },
});
