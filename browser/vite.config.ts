import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    {
      // The ort-wasm-simd-threaded.asyncify.wasm is 26 MB, exceeding Cloudflare
      // Pages' 25 MB per-file limit. We remove it from the bundle and load it
      // from CDN at runtime via env.backends.onnx.wasm.wasmPaths.
      name: 'remove-ort-asyncify-wasm',
      generateBundle(_options, bundle) {
        for (const key of Object.keys(bundle)) {
          if (key.includes('ort-wasm-simd-threaded.asyncify')) {
            delete bundle[key];
          }
        }
      },
    },
    {
      // In dev, rewrite /app to /app.html (production uses _redirects).
      name: 'app-route',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url === '/app' || req.url === '/app/') req.url = '/app.html';
          next();
        });
      },
    },
  ],
  optimizeDeps: {
    exclude: ['@electric-sql/pglite'],
  },
  server: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
  build: {
    rollupOptions: {
      input: new URL('app.html', import.meta.url).pathname,
    },
  },
  test: {
    exclude: ['tests/**', 'node_modules/**'],
  },
});
