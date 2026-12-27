// 알림을 받아 보여 준다. 화면 파일은 저장해 두지 않는다
self.addEventListener('push', event => {
  const data = event.data?.json() ?? {};
  event.waitUntil(self.registration.showNotification(data.title || '우리 팀 업무', { body: data.body, icon: 'icon-192.png' }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.matchAll({ type: 'window' }).then(open => open[0] ? open[0].focus() : clients.openWindow('./')));
});
