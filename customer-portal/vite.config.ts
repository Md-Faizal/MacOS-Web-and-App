import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const gatewayTarget = env.VITE_PORTAL_GATEWAY || 'http://127.0.0.1:3005';
  const nodeTarget = env.VITE_API_TARGET || 'http://127.0.0.1:3002';

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5174,
      host: '0.0.0.0',
      proxy: {
        '/api/portal': {
          target: gatewayTarget,
          changeOrigin: true,
        },
        '/api/billing': {
          target: nodeTarget,
          changeOrigin: true,
        },
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: mode !== 'production',
    },
  };
});
