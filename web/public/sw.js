// プッシュ通知の受信と、通知タップ時の画面遷移だけを行う (オフラインキャッシュはしない)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch (err) {
    data = { title: 'Claude Mobile', body: e.data ? e.data.text() : String(err) };
  }
  e.waitUntil(
    self.registration.showNotification(data.title || 'Claude Mobile', {
      body: data.body || '',
      tag: data.tag,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { sessionId: data.sessionId || null },
    }),
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const sessionId = e.notification.data && e.notification.data.sessionId;
  const url = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : '/';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const client = list[0];
      if (client) {
        if (sessionId) client.postMessage({ type: 'open-session', sessionId });
        return client.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
