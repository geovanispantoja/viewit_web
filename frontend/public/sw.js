// Service worker de ViewIT: guarda la app en el teléfono para no gastar datos cada vez.
// - La app (index y /assets): se guarda; los archivos con hash no se vuelven a bajar.
// - Los cuadros del mapa: se guardan hasta 400, para no bajar dos veces la misma zona.
// - /api, /socket.io y el video: nunca se guardan.
const APP = 'viewit-app-v2';
const TILES = 'viewit-tiles-v1';
const MAX_TILES = 400;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP).then((c) => c.addAll(['/', '/manifest.webmanifest', '/icon.svg'])));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== APP && k !== TILES).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function trimTiles() {
  const c = await caches.open(TILES);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Cuadros del mapa (OpenStreetMap)
  if (url.hostname.endsWith('tile.openstreetmap.org')) {
    e.respondWith(
      caches.open(TILES).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok || res.type === 'opaque') {
          c.put(req, res.clone());
          trimTiles();
        }
        return res;
      }),
    );
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (/^\/(api|socket\.io|webhooks|health)(\/|$)/.test(url.pathname)) return;

  // Archivos con hash: del teléfono primero
  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) caches.open(APP).then((c) => c.put(req, res.clone()));
            return res;
          }),
      ),
    );
    return;
  }

  // Páginas: de la red si hay, si no la copia guardada (la app abre aunque no haya conexión)
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          caches.open(APP).then((c) => c.put('/', res.clone()));
          return res;
        })
        .catch(() => caches.match('/')),
    );
  }
});

// ───── Avisos push: suenan aunque la app esté en segundo plano o cerrada ─────
self.addEventListener('push', (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch {
    data = { title: 'ViewIT', body: e.data ? e.data.text() : '' };
  }
  const title = data.title || 'ViewIT';
  e.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.tag || 'viewit',
      renotify: true,
      requireInteraction: !!data.urgent, // un pedido se queda en pantalla hasta que lo toque
      vibrate: data.urgent ? [300, 120, 300, 120, 600] : [150],
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: data.url || '/' },
    }),
  );
});

// Al tocar el aviso: abrir ViewIT (o traer al frente la pestaña que ya estaba abierta)
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (list) => {
      for (const c of list) {
        if (new URL(c.url).origin === self.location.origin) {
          await c.focus();
          if ('navigate' in c) return c.navigate(url).catch(() => {});
          return;
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
