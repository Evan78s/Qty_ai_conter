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
// v3：activate 时清掉旧版缓存壳；配合 index.html 的 updateViaCache:'none'，
// 一键升级后新 SW 能立刻接管并清空被 12h 强缓存锁住的旧 assets 条目。
const VERSION = 'v3';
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
  // cache:'no-store' 再兜一层：线上 index.html 没有 Cache-Control，浏览器会按 Last-Modified
  // 做启发式缓存，关标签页重开可能仍端着旧 HTML → 加载旧 JS（升级看起来没生效）。
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    // 用 URL + init 而不是 fetch(req, init)：导航请求的 mode:'navigate' 不允许被重新构造。
    e.respondWith(fetch(req.url, { cache: 'no-store', credentials: req.credentials, redirect: 'follow' }));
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
