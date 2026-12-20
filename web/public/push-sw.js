// 點點 push notifications (CONTRACTS §13). Loaded into the generated service worker through workbox
// `importScripts` (vite.config.ts). The server sends JSON { title, body, url, tag }; url is an app route (#/admin).
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  if (!data || typeof data !== 'object') data = {};
  const url = typeof data.url === 'string' && data.url.startsWith('#/') ? data.url : '#/today';
  event.waitUntil(
    self.registration.showNotification(data.title || '點點', {
      body: data.body || '',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: data.tag || undefined,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '#/today';
  const target = new URL('/' + url, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (open) {
        // The app (src/ui/push.ts) switches to the route without a reload.
        open.postMessage({ type: 'diandian:open', url });
        await open.focus();
        return;
      }
      await self.clients.openWindow(target);
    })(),
  );
});
