import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

import { build, server } from './vite.settings';

// `server` and `build` live in vite.settings.ts, where jest can read them: this file cannot be loaded from a CommonJS test since Vite 8. Add or change a value
// there, never here — test/guards/vite-proxy.test.ts fails on one set in this file.
export default defineConfig({
  root: 'client',
  plugins: [react()],
  server,
  build
});
