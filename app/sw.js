// 폰 앱(/flowday-mobile/app/) 오프라인 캐시.
// 빌드(client/vite.phone.config.ts)가 아래 두 값을 채운다: 빌드 해시와 app/의 실제 파일 목록.
// 같은 주소(origin)의 기존 앱(/flowday-mobile/, flowday-mobile-shell-*)과 캐시 목록을 같이 쓰므로
// 자기 접두사(flowday-app-)의 캐시만 만들고 지운다.
const BUILD_HASH = "363479db1ee0";
const APP_FILES = ["./assets/phone-DIFw3V5S.js","./assets/phone-GeXkQzMX.css","./assets/sqlite3-1OfyVWLO.wasm","./assets/sqlite3-opfs-async-proxy-DZfWh9lZ.js","./assets/sqlite3-worker1-DBpNjmRR.js","./assets/worker-VAbdybfu.js","./index.html","./manifest.json"];
const CACHE_PREFIX = 'flowday-app-';
const CACHE_NAME = `${CACHE_PREFIX}${BUILD_HASH}`;
// Google 로그인 Client ID는 기존 앱의 config.js를 같이 쓴다(배포 때 채워진다).
const CONFIG_URL = '../config.js';

const PRECACHE = [...APP_FILES, CONFIG_URL];
const toHref = (relative) => new URL(relative, self.location.href).href;
const PRECACHE_HREFS = new Set(PRECACHE.map(toHref));
const INDEX_HREF = toHref('./index.html');
const CONFIG_HREF = toHref(CONFIG_URL);
const SCOPE_PATH = new URL('./', self.location.href).pathname;

self.addEventListener('install', (event) => {
  // 새 버전은 바로 바꾸지 않는다. 화면의 "새 버전이 있어요 · 새로고침"을 누르면 바뀐다.
  // cache: 'reload' — 브라우저 HTTP 캐시(GitHub Pages는 10분)를 거치지 않고 새로 받는다.
  // 그러지 않으면 옛 index.html이 새 빌드 파일과 한 캐시에 묶여, 옛 파일을 찾다 빈 화면이 될 수 있다.
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(
    PRECACHE.map((url) => new Request(url, { cache: 'reload' })),
  )));
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function fromCache(href, request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(href);
  return cached || fetch(request);
}

// config.js는 저장해 둔 것을 바로 주고, 뒤에서 새로 받아 둔다(Client ID가 바뀌어도 다음 실행에 반영).
async function configStaleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(CONFIG_HREF);
  const refresh = fetch(request).then((response) => {
    if (response && response.ok) cache.put(CONFIG_HREF, response.clone());
    return response;
  });
  if (cached) {
    refresh.catch(() => {});
    return cached;
  }
  return refresh;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // 다른 origin(Google 로그인·Drive, 글꼴)은 건드리지 않는다.
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    if (!url.pathname.startsWith(SCOPE_PATH)) return;
    event.respondWith(fromCache(INDEX_HREF, request));
    return;
  }

  url.hash = '';
  if (url.href === CONFIG_HREF) {
    event.respondWith(configStaleWhileRevalidate(request));
    return;
  }
  if (PRECACHE_HREFS.has(url.href)) {
    event.respondWith(fromCache(url.href, request));
  }
});
