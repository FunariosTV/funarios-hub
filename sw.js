// Minimal service worker: lets phones install the hub as an app.
// It never caches data — every request goes straight to the network, so
// people always see the latest version of the app and live data.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});

// ---- Push notifications (sent by the Hub through Supabase "send-push") ----
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'FUNarios Hub', {
    body: d.body || '',
    icon: 'icon-192.png',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    data: { url: d.url || '#/home' }
  }));
});

// Tapping a notification opens the Hub (or brings it forward) on the right page.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const hash = String((e.notification.data && e.notification.data.url) || '#/home');
  const base = self.registration.scope;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => c.url.startsWith(base));
    if (open) { open.postMessage({ type: 'hub-nav', url: hash }); return open.focus(); }
    return self.clients.openWindow(base + (hash.startsWith('#') ? hash : ''));
  }));
});
