/* 小可秒记 · Service Worker
 *
 * 作用：让应用能"装到主屏幕"并且离线可用。
 *
 * 注意：**Service Worker 只在 http(s) 下工作，file:// 下注册不了。**
 * 所以想装到手机上，必须通过本地服务器或部署到网上，不能直接双击 index.html。
 *
 * 策略：
 * - HTML / JS / CSS：网络优先，保证在线时拿到最新代码；
 * - /icons/ 图片：缓存优先、后台更新，避免弱网下已缓存的猫图还要等网络。
 */
const CACHE = 'xiaoke-miaojia-v177';

// 这些是"骨架"，装的时候先塞进缓存，保证断网也能打开
const CORE = [
  './',
  './index.html',
  './manifest.json',
  './icons/xiaoke-ip-idle.png',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((cache) => Promise.all(CORE.map((url) => {
      const target = new URL(url, self.location.href).href;
      return fetch(target, { cache: 'reload' })
        .then((res) => {
          if (!res || !res.ok) throw new Error('预缓存失败：' + url);
          return cache.put(target, res);
        });
    }))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // 只管同源的，别去碰第三方
  if (!req.url.startsWith(self.location.origin)) return;
  // 自动更新检查用的 no-store 请求直接走网络，不写进缓存（否则每次检查都多一条）
  if (req.cache === 'no-store') return;

  const url = new URL(req.url);
  if (url.pathname.includes('/icons/')) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req)
        .then((res) => {
          if (!res || !res.ok) return res;
          return cache.put(req, res.clone()).catch(() => {}).then(() => res);
        })
        .catch(() => null);
      if (cached) {
        e.waitUntil(network);
        return cached;
      }
      return (await network) || Response.error();
    })());
    return;
  }

  e.respondWith(
    fetch(req, { cache: 'no-store' })
      .then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE).then((c) => c.put(req, clone));
        }
        return res;
      })
      .catch(() =>
        // 断网了：忽略 ?v= 这类查询参数去找缓存，否则改了版本号就找不到旧缓存
        caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html'))
      )
  );
});
