/* Our Family Hub — service worker
 *
 * Makes the app open without a network connection. It caches the app shell
 * and nothing else.
 *
 * The shell is bigger than it looks: the page is built from a Claude Design
 * export, and support.js pulls React, ReactDOM and Babel from unpkg at
 * runtime to render it. Without those three the page loads and draws nothing,
 * so they are part of the shell, not an optional extra. They are requested
 * with Subresource Integrity, which means they MUST be cached as real CORS
 * responses — an opaque (no-cors) copy has no readable body, so the browser
 * cannot verify the hash and refuses to run it.
 *
 * It deliberately does NOT touch Firestore or Auth traffic. Those run over
 * long-lived streams that a cache would break, and Firestore keeps its own
 * offline copy of the data in IndexedDB — that is what makes the calendar and
 * budget readable offline, not this file.
 *
 * Bump CACHE_VERSION whenever the shell changes, so old caches are dropped.
 */

const CACHE_VERSION = 'v1';
const CACHE_NAME = 'family-hub-shell-' + CACHE_VERSION;

/* Same-origin files the app cannot start without. */
const LOCAL_SHELL = [
  './',
  './index.html',
  './support.js',
  './manifest.json',
];

/* Third-party files the app cannot start without.
   needsCors: the page requests it with an integrity hash, so an opaque copy
   is useless — cache it as CORS or not at all. */
const REMOTE_SHELL = [
  { url: 'https://unpkg.com/react@18.3.1/umd/react.production.min.js',              needsCors: true },
  { url: 'https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js',      needsCors: true },
  { url: 'https://unpkg.com/@babel/standalone@7.29.0/babel.min.js',                 needsCors: true },
  { url: 'https://www.gstatic.com/firebasejs/9.22.2/firebase-app-compat.js',       needsCors: false },
  { url: 'https://www.gstatic.com/firebasejs/9.22.2/firebase-auth-compat.js',      needsCors: false },
  { url: 'https://www.gstatic.com/firebasejs/9.22.2/firebase-firestore-compat.js', needsCors: false },
];

/* Hosts the service worker must never intercept: live data, sign-in, weather.
   The weather call already has its own catch, so offline it simply shows no
   forecast rather than a stale one. */
const BYPASS_HOSTS = [
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'firebaseinstallations.googleapis.com',
  'firebaselogging-pa.googleapis.com',
  'api.open-meteo.com',
];

/* Hosts whose URLs are versioned and immutable, so a cached copy stays correct. */
const RUNTIME_HOSTS = [
  'unpkg.com',
  'www.gstatic.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(LOCAL_SHELL);
    await Promise.all(REMOTE_SHELL.map(async ({ url, needsCors }) => {
      try {
        const res = await fetch(url, { mode: 'cors', cache: 'reload' });
        if (res && res.ok) { await cache.put(url, res); return; }
      } catch (e) { /* fall through */ }
      if (needsCors) return;          // an opaque copy would fail its hash check
      try {
        const res = await fetch(url, { mode: 'no-cors', cache: 'reload' });
        await cache.put(url, res);
      } catch (e) {
        /* Offline during install, or the CDN refused. The app still works
           online, and the next successful load caches it at runtime. */
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter(n => n.startsWith('family-hub-shell-') && n !== CACHE_NAME)
        .map(n => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (BYPASS_HOSTS.includes(url.hostname)) return;

  /* Opening the app: prefer the network so a new deploy lands, fall back to
     the cached page when there is none. */
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(req);
        const cache = await caches.open(CACHE_NAME);
        cache.put('./index.html', fresh.clone());
        return fresh;
      } catch (e) {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match('./index.html'))
            || (await cache.match('./'))
            || Response.error();
      }
    })());
    return;
  }

  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !RUNTIME_HOSTS.includes(url.hostname)) return;

  /* Everything else is a versioned asset: serve the cached copy at once and
     refresh it in the background. The original Request is reused as-is, so
     its mode, credentials and integrity are preserved — refetching it with a
     mode of our own would turn an integrity-checked script opaque. */
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(req);

    const update = fetch(req)
      .then((res) => {
        /* An opaque response has status 0; that is expected for a no-cors
           request the page itself made. */
        if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
        return res;
      })
      .catch(() => null);

    if (hit) return hit;
    const fresh = await update;
    return fresh || Response.error();
  })());
});
