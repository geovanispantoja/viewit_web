import legacy from '@vitejs/plugin-legacy';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// En desarrollo, /api y /socket.io van al backend local (puerto 8094).
// Al compilar, la web queda en ../backend/public y la sirve la propia API.
export default defineConfig({
  plugins: [
    react(),
    // Muchos teléfonos en Cuba tienen el "Android System WebView" viejo (la app lo usa, no Chrome).
    // Esto genera además una versión compatible; los navegadores nuevos siguen bajando la normal.
    legacy({
      targets: ['chrome >= 61', 'android >= 6'],
      modernTargets: ['chrome >= 64', 'safari >= 12', 'firefox >= 67'],
      modernPolyfills: true,
    }),
  ],
  build: {
    outDir: '../backend/public',
    emptyOutDir: true,
    chunkSizeWarningLimit: 900,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8094',
      '/socket.io': { target: 'http://localhost:8094', ws: true },
    },
  },
});
