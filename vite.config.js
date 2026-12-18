import { defineConfig, loadEnv } from 'vite';
import { resolve } from 'path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd());
  process.env.NODE_ENV = mode;

  return {
    root: 'apps/web-desktop',
    base: '/',
    plugins: [
      {
        name: 'ledger-rewrite-middleware',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const pathName = req.url.split('?')[0];
            if (pathName === '/customer-ledger' || pathName === '/ledger' || pathName.startsWith('/ledger/') || pathName === '/l' || pathName.startsWith('/l/')) {
              req.url = '/customer-ledger.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
            } else if (pathName === '/payment-gateway' || pathName === '/pay' || pathName.startsWith('/p/') || pathName.startsWith('/pay/')) {
              req.url = '/payment-gateway.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
            } else if (pathName === '/order-fulfillment' || pathName === '/plant' || pathName.startsWith('/plant/') || pathName.startsWith('/order-fulfillment/')) {
              req.url = '/order-fulfillment.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
            } else if (pathName === '/track/shipment' || pathName === '/shipment' || pathName.startsWith('/track/shipment') || pathName.startsWith('/shipment/') || pathName === '/s' || pathName.startsWith('/s/')) {
              req.url = '/shipment-track.html' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '');
            }
            next();
          });
        }
      }
    ],
    server: {
      port: Number(env.VITE_PORT) || 5173,
      host: '0.0.0.0',
      cors: true,
      proxy: {
        '/api': {
          target: env.VITE_API_TARGET || 'http://localhost:3002',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, '/api')
        },
        '/health': {
          target: env.VITE_API_TARGET || 'http://localhost:3002',
          changeOrigin: true
        },
        // Proxy clean wallpaper storage hierarchy during development
        '/storage': {
          target: env.VITE_API_TARGET || 'http://localhost:3002',
          changeOrigin: true
        }
      },
      hmr: {
        protocol: 'ws',
        host: mode === 'production' ? '0.0.0.0' : 'localhost'
      }
    },
    build: {
      outDir: '../../dist',
      emptyOutDir: true,
      sourcemap: mode !== 'production',
      minify: mode === 'production',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'apps/web-desktop/index.html'),
          home: resolve(__dirname, 'apps/web-desktop/home.html'),
          offline: resolve(__dirname, 'apps/web-desktop/offline.html'),
          'customer-ledger': resolve(__dirname, 'apps/web-desktop/customer-ledger.html'),
          'payment-gateway': resolve(__dirname, 'apps/web-desktop/payment-gateway.html'),
          'order-fulfillment': resolve(__dirname, 'apps/web-desktop/order-fulfillment.html'),
          'public-product': resolve(__dirname, 'apps/web-desktop/public-product.html'),
          'shipment-track': resolve(__dirname, 'apps/web-desktop/shipment-track.html')
        }
      }
    }
  };
});
