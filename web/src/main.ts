import { createApp } from 'vue';
import { createPinia } from 'pinia';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import App from './App.vue';
import router from './router';
import { useAppStore } from './stores/app';
import { APP_VERSION } from './version';
import './styles.css';

/**
 * 升级自愈：前端版本变化时清掉 PWA 旧缓存与旧 Service Worker。
 * 线上 Nginx 由宝塔面板生成，/sw.js 与 /assets/ 仍是 12h 强缓存、index.html 无 Cache-Control，
 * 老 SW 会「缓存优先」返回旧 chunk；升级脚本又会删掉服务器上旧哈希文件，于是出现
 * 「新页签不出现 / 懒加载页面打不开」。升级器已让 sw.js 随 commit 变化触发新 SW 接管，
 * 这里再兜一层：只要新版主 JS 跑起来一次，就主动清干净并重载一次。
 * sessionStorage 标记防止极端情况下反复 reload。
 */
try {
  const prev = localStorage.getItem('qty_frontend_version');
  if (prev && prev !== APP_VERSION && sessionStorage.getItem('qty_frontend_healed') !== APP_VERSION) {
    sessionStorage.setItem('qty_frontend_healed', APP_VERSION);
    localStorage.setItem('qty_frontend_version', APP_VERSION);
    (async () => {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
    })().catch(() => {}).finally(() => location.reload());
  } else {
    localStorage.setItem('qty_frontend_version', APP_VERSION);
  }
} catch { /* 隐私模式禁用 storage 时忽略，不影响主流程 */ }

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);
app.use(ElementPlus, { locale: zhCn });
// 关键：必须先恢复登录态，再安装路由。
// Vue Router 4 在 app.use(router) 时就会触发「初始导航」，路由守卫会读取 app.user。
// 若此时 init() 尚未完成、user 仍为 null，守卫会立即把页面重定向到 /login，
// 之后即使 refresh 成功、user 已恢复，页面也已经停在登录页——这就是刷新跳登录的根因。
useAppStore(pinia).init().finally(() => {
  app.use(router);
  app.mount('#app');
});
