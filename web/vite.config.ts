import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false, // registered in src/main.tsx (checks for updates when the app comes back to the front)
      includeAssets: ['icons/*.png', 'icons/*.svg'],
      manifest: {
        name: '點點 Diǎndiǎn',
        short_name: '點點',
        description: 'Taiwan Mandarin, a little every day.',
        lang: 'zh-Hant-TW',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#f6f3ed',
        theme_color: '#f6f3ed',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // A new version takes over at once (no waiting for every tab to close); main.tsx reloads the page once.
        skipWaiting: true,
        clientsClaim: true,
        // §13 web push: the `push` and `notificationclick` handlers (public/push-sw.js).
        importScripts: ['push-sw.js'],
        cleanupOutdatedCaches: true,
        // App shell is precached; the content pack and audio are cached at runtime.
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        globIgnores: ['content/**'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/content\//],
        runtimeCaching: [
          {
            urlPattern: ({ url }) => url.pathname === '/content/manifest.json',
            handler: 'NetworkFirst',
            options: { cacheName: 'content-manifest', networkTimeoutSeconds: 3 },
          },
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/content/') && url.pathname.endsWith('.json'),
            handler: 'CacheFirst',
            options: { cacheName: 'content-data', expiration: { maxEntries: 40 } },
          },
          {
            urlPattern: ({ url }) => url.pathname.startsWith('/content/audio/'),
            handler: 'CacheFirst',
            options: {
              cacheName: 'content-audio',
              expiration: { maxEntries: 30000 },
              cacheableResponse: { statuses: [0, 200] },
              rangeRequests: true,
            },
          },
        ],
      },
    }),
  ],
  server: { port: 5173 },
  test: {
    environment: 'node',
    passWithNoTests: true,
    include: ['src/**/*.test.{ts,tsx}', 'api/**/*.test.ts'],
    // Half the cores: the engine has timing tests (performance budgets, background sync) that a
    // fully loaded machine can starve.
    maxWorkers: '50%',
  },
});
