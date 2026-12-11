/*
 * 鵲太醫 PWA Service Worker（保守策略 · 升级优先）
 * 目标：既能离线打开应用外壳，又绝不让旧版页面把升级"锁死"。
 *
 * 关键教训（v2.8.26）：旧版本缓存名写死 qty-shell-v1 且预缓存了 index.html，
 * 一键升级后浏览器可能一直端着旧的 index.html → 加载旧的 JS → 报错文案还是旧的，
 * 让人误以为"配置没生效"。因此从本版起：
 *   1) 缓存名带版本号，activate 时清理所有非当前缓存；
 *   2) 页面导航 / index.html 一律 network-only（不读缓存、不写缓存），永远拿最新前端；
 *   3) 只有带内容哈希的 /assets/ 静态资源与图标做缓存（哈希变了文件名就变，天然防陈旧）；
 *   4) API / setup 一律直连网络，绝不缓存业务数据。
 */
const VERSION = 'v2';
const CACHE = 'qty-shell-' + VERSION;
// 仅离线壳所需的图标/manifest，不含 index.html（页面必须每次从网络取新版）。
const SHELL = ['/manifest.webmanifest', '/logo.ico', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL).catch(() => undefined)) // 某个图标缺失不阻断安装
      .then(() => self.skipWaiting())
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
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  // API / 安装向导：直连网络，绝不缓存
  if (url.pathname.startsWith('/api/') || url.pathname === '/setup' || url.pathname.startsWith('/setup/')) return;

  // 页面导航（含 / 与 /index.html）：只走网络，不读不写缓存。
  // 这是"升级即时生效"的关键——HTML 必须每次都是服务器最新版，它引用的带哈希 JS 才会是新的。
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(fetch(req));
    return;
  }

  // 带内容哈希的构建产物：缓存优先（文件名含哈希，内容变了文件名就变，缓存不会陈旧）。
  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }))
    );
    return;
  }

  // 图标 / manifest 等其它静态资源：网络优先，失败回退缓存（离线可用）。
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req))
  );
});
