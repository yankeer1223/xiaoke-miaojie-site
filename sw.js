/* 小可秒记 · Service Worker
 *
 * 作用：让应用能"装到主屏幕"并且离线可用。
 *
 * 注意：**Service Worker 只在 http(s) 下工作，file:// 下注册不了。**
 * 所以想装到手机上，必须通过本地服务器或部署到网上，不能直接双击 index.html。
 *
 * 策略：
 * - 页面打开：缓存优先；带 ?v= 的升级跳转直接走网络，版本更新由自动检查触发；
 * - 版本化 JS / CSS：缓存优先（版本变化时 URL 本来就变了，不会串版本）；
 * - /icons/ 图片：缓存优先，未命中时才联网；
 * - 其余同源请求：网络优先，失败时回退缓存。
 */
const CACHE = 'xiaoke-miaojia-v186';
const SCOPE = self.registration.scope;
const INDEX_URL = new URL('./index.html', SCOPE).href;

// 完整运行骨架：安装时一次放好，断网也能直接打开记录页。
const CORE = [
  './index.html',
  './manifest.json?v=186',
  './css/style.css?v=186',
  './js/core.js?v=186',
  './js/app-v2.js?v=186',
  './icons/xiaoke-ip-idle.png',
  './icons/xiaoke-ip-cheer.png',
  './icons/xiaoke-ip-sleep.png',
  './icons/xiaoke-ip-think.png',
  './icons/xiaoke-ip-write.png',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(CORE.map(async (url) => {
        const target = new URL(url, SCOPE).href;
        const res = await fetch(target, { cache: 'reload' });
        if (!res || !res.ok) throw new Error('预缓存失败：' + url);
        await cache.put(target, res);
      })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

function isAppNavigation(req, url) {
  return req.mode === 'navigate'
    || url.pathname.endsWith('/')
    || url.pathname.endsWith('/index.html');
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch (err) {
    return Response.error();
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (!req.url.startsWith(self.location.origin)) return;
  // 版本检查本身就是探测网络，不经过缓存，也不写缓存
  if (req.cache === 'no-store') return;

  const url = new URL(req.url);

  if (isAppNavigation(req, url)) {
    // 自动更新跳转带 ?v=新版本&t=时间：必须联网拿新 HTML，避免旧缓存把升级卡住
    if (url.searchParams.has('v') || url.searchParams.has('t')) {
      e.respondWith((async () => {
        const cache = await caches.open(CACHE);
        try {
          return await fetch(req);
        } catch (err) {
          return (await cache.match(INDEX_URL)) || Response.error();
        }
      })());
      return;
    }

    // 普通打开：直接用本地页面，不在后台偷偷拉网；
    // 版本更新交给 SW 替换缓存 + 页面内版本检查跳转，避免旧缓存和新 HTML 串版本。
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(INDEX_URL);
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(INDEX_URL, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }

  if (url.pathname.includes('/icons/')) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }

  // 版本化 JS / CSS / manifest 直接走缓存，不再让每次启动等网络
  const isCodeOrManifest = /\.(?:css|js)$/.test(url.pathname)
    || url.pathname.endsWith('/manifest.json');
  if (isCodeOrManifest && url.searchParams.has('v')) {
    e.respondWith(cacheFirst(req));
    return;
  }

  e.respondWith(
    fetch(req, { cache: 'no-store' })
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true })
        .then((hit) => hit || caches.match(INDEX_URL)))
  );
});
