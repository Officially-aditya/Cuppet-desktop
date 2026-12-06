import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(process.cwd(), 'src/renderer'),
  base: './',
  plugins: [react()],
  define: {
    // Local builds can turn the workspace panel on by default: CUPPET_WORKSPACE_PANEL_DEFAULT=1.
    // A choice saved in Settings still wins.
    __CUPPET_WORKSPACE_PANEL_DEFAULT__: JSON.stringify(process.env.CUPPET_WORKSPACE_PANEL_DEFAULT === '1'),
  },
  build: {
    outDir: resolve(process.cwd(), 'dist-renderer'),
    emptyOutDir: true,
    sourcemap: true,
    target: 'es2022',
  },
});
