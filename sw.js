// 같은 주소(origin)의 폰 앱(app/, flowday-app-*)과 캐시 목록을 같이 쓴다.
// 그래서 이 앱 접두사(flowday-mobile-shell-)의 캐시만 지운다.
const CACHE_PREFIX = 'flowday-mobile-shell-';
const CACHE_NAME = `${CACHE_PREFIX}v10`;
// 폰 앱은 자기 서비스 워커가 따로 있다. 여기서는 손대지 않는다.
const APP_PATH = new URL('./app/', self.location.href).pathname;
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './db.js',
  './drive.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-192.svg',
  './icons/icon-512.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL_ASSETS);
  })());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map((key) => caches.delete(key)));
  })());
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  if (url.origin !== self.location.origin) {
    return;
  }

  // check/ is the iPhone verification page (mobile step 0). It must always load
  // fresh, so the cache-first shell below never serves an old copy of it.
  if (url.pathname.includes('/check/')) {
    return;
  }

  // app/은 폰 앱(모바일 2단계)이다. 자기 서비스 워커와 캐시가 있으므로
  // 이 캐시 우선 셸은 주지도 저장하지도 않는다.
  if (url.pathname.startsWith(APP_PATH)) {
    return;
  }

  const destination = event.request.destination;
  const isShellRequest = destination === 'document'
    || destination === 'script'
    || destination === 'style'
    || destination === 'image'
    || destination === 'manifest'
    || destination === 'font';

  if (!isShellRequest) {
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(event.request);
    if (cached) return cached;

    const response = await fetch(event.request);
    const cache = await caches.open(CACHE_NAME);
    cache.put(event.request, response.clone());
    return response;
  })());
});
