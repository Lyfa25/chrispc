// Shows order alerts, even when the site is closed
self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : {};
  event.waitUntil(self.registration.showNotification(data.title || 'Chris Gadgets', { body: data.body || '', tag: data.tag, vibrate: [200, 100, 200] }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.openWindow('/'));
});
