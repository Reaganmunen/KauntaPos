/* Kaunta service worker.
   1. Offline till: keeps a copy of the till page and its scripts so pos.html opens with no internet.
      Pages are fetched from the server first (so a shop always gets the newest version when online);
      the saved copy is only used when the network fails or is too slow.
      API calls (/api/...) are never touched here: the till keeps its own data in IndexedDB (offline.js).
   2. Push: shows a notification when a shopper messages the shop, even if Kaunta is closed. */

var VERSION = 'kaunta-v3';
var SHELL = VERSION + '-shell';      // our own pages, scripts, styles
var VENDOR = VERSION + '-vendor';    // fonts and icon CSS from other websites
var IMAGES = VERSION + '-images';    // product pictures

/* Saved when the worker installs, so the till works even if it was never opened offline before. */
var PRECACHE = [
  'pos.html',
  'css/ui.css', 'css/theme.css', 'css/pos.css',
  'js/theme.js', 'js/config.js', 'js/scale-barcode.js', 'js/promo-engine.js', 'js/app.js',
  'js/offline.js', 'js/receipt.js', 'js/printer.js', 'js/pos.js',
  'manifest.webmanifest', 'favicon.ico', 'img/logo-mark.svg', 'img/icon-192.png', 'img/apple-touch-icon.png'
];

/* Other websites the till page loads fonts and icons from. Saved the first time they load. */
var VENDOR_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net'];
var MAX_IMAGES = 300;
var NETWORK_WAIT = 4000;   // ms to wait for the network before using the saved copy

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(SHELL).then(function (cache) {
      /* one by one, so a single missing file never stops the rest from being saved */
      return Promise.all(PRECACHE.map(function (url) {
        return fetch(new Request(url, { cache: 'reload' })).then(function (res) { if (res.ok) return cache.put(url, res); }).catch(function () { /* try again next time */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k.indexOf(VERSION) !== 0; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function timeout(ms) { return new Promise(function (_, reject) { setTimeout(function () { reject(new Error('slow')); }, ms); }); }

/* Server first. If it fails or takes longer than NETWORK_WAIT, use the saved copy (when there is one). */
function networkFirst(req, cacheName) {
  return caches.open(cacheName).then(function (cache) {
    var net = fetch(req).then(function (res) {
      if (res && res.ok) cache.put(req, res.clone());
      return res;
    });
    net.catch(function () { /* handled below; this stops a late failure being reported twice */ });
    return Promise.race([net, timeout(NETWORK_WAIT)]).catch(function () {
      return cache.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        /* nothing saved and the slow request may still finish */
        return net.catch(function () {
          if (req.mode === 'navigate') return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body style="font-family:system-ui;padding:2rem;max-width:30rem;margin:auto"><h1>You are offline</h1><p>This page was not saved on this device yet. Open the till (pos.html) while you have internet once, and it will work offline from then on.</p><p><a href="pos.html">Open the till</a></p></body>', { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
          return Response.error();
        });
      });
    });
  });
}

/* Show the saved copy straight away and refresh it in the background. For fonts and pictures. */
function staleWhileRevalidate(req, cacheName, trim) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(req).then(function (hit) {
      var net = fetch(req).then(function (res) {
        /* opaque (status 0) answers from other websites are fine to keep: they are only fonts and CSS */
        if (res && (res.ok || res.type === 'opaque')) { cache.put(req, res.clone()).then(function () { if (trim) trimCache(cache, trim); }); }
        return res;
      }).catch(function () { return hit || Response.error(); });
      return hit || net;
    });
  });
}

function trimCache(cache, max) {
  cache.keys().then(function (keys) { if (keys.length > max) keys.slice(0, keys.length - max).forEach(function (k) { cache.delete(k); }); });
}

function isStaticPath(path) { return /\.(?:html|js|css|svg|png|jpe?g|webp|gif|ico|woff2?|webmanifest)$/i.test(path) || path === '/'; }

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  if (url.origin === self.location.origin) {
    if (url.pathname.indexOf('/api/') === 0) return;   // the till handles its own data
    if (req.destination === 'image' && url.pathname.indexOf('/img/') !== 0) { e.respondWith(staleWhileRevalidate(req, IMAGES, MAX_IMAGES)); return; }
    if (req.mode === 'navigate' || isStaticPath(url.pathname)) { e.respondWith(networkFirst(req, SHELL)); }
    return;
  }

  if (VENDOR_HOSTS.indexOf(url.hostname) > -1) { e.respondWith(staleWhileRevalidate(req, VENDOR)); return; }
  if (req.destination === 'image' && url.protocol === 'https:') { e.respondWith(staleWhileRevalidate(req, IMAGES, MAX_IMAGES)); }
});

/* ---------- push notifications (customer chat) ---------- */
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'New customer message', {
    body: d.body || '',
    icon: '/img/icon-192.png',
    badge: '/img/favicon-32.png',
    tag: d.tag || 'kaunta-chat',      /* a second message from the same shopper replaces the first */
    renotify: true,
    data: { url: d.url || '/chat.html' }
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = new URL((e.notification.data && e.notification.data.url) || '/chat.html', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.url.indexOf(self.location.origin) === 0 && 'focus' in c) {
        return c.focus().then(function (w) { return w && 'navigate' in w ? w.navigate(url) : null; });
      }
    }
    return self.clients.openWindow(url);
  }));
});
