import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// En desarrollo, /api y /socket.io van al backend local (puerto 8094).
// Al compilar, la web queda en ../backend/public y la sirve la propia API.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: '../backend/public',
    emptyOutDir: true,
    target: 'es2020',
    chunkSizeWarningLimit: 900,
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8094',
      '/socket.io': { target: 'http://localhost:8094', ws: true },
    },
  },
});
