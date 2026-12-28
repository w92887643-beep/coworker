// 알림을 받아 보여 준다. 화면 파일은 저장해 두지 않는다
// 새 버전은 앱을 다시 열 때까지 기다리지 않고 바로 쓴다
self.addEventListener('install', () => self.skipWaiting());

// 앱 아이콘 위의 숫자: 앱을 보고 있지 않을 때 온 알림 수. 앱을 열면 지운다(app/js/events.js)
async function bump() {
  const open = await clients.matchAll({ type: 'window' });
  if (open.some(c => c.visibilityState === 'visible')) return;
  const box = await caches.open('novaris-badge');
  const count = +(await (await box.match('count'))?.text() ?? 0) + 1;
  await box.put('count', new Response(String(count)));
  await self.navigator.setAppBadge?.(count);
}

self.addEventListener('push', event => {
  const data = event.data?.json() ?? {};
  event.waitUntil(Promise.all([
    self.registration.showNotification(data.title || 'NOVARIS', { body: data.body, icon: 'icon-192.png' }),
    bump().catch(() => {}),
  ]));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.matchAll({ type: 'window' }).then(open => open[0] ? open[0].focus() : clients.openWindow('./')));
});
