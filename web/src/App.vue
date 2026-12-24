<template>
  <div v-if="route.name === 'login' || route.name === 'setup'"><router-view /></div>
  <div v-else-if="app.ready" class="layout">
    <div v-if="sideOpen" class="sb-backdrop" @click="sideOpen = false"></div>
    <aside class="sidebar" :class="{ open: sideOpen }">
      <div class="sb-logo">
        <img class="m logo-img" :src="BRAND.logo" alt="logo" />
        <div><b>{{ BRAND.name }}</b><small>{{ BRAND.subtitle }}</small></div>
      </div>
      <div class="sb-store">
        <div class="lbl">当前门店范围</div>
        <el-select v-model="app.currentStore" size="small" style="width:100%;margin-top:4px" @change="onStoreChange">
          <el-option label="全部门店" value="all" />
          <el-option v-for="s in app.stores" :key="s.id" :label="s.name" :value="s.id" />
        </el-select>
      </div>
      <nav class="sb-nav">
        <div v-for="g in navGroups" :key="g.title" class="nav-group">
          <div class="gt">{{ g.title }}</div>
          <div v-for="it in g.items" :key="it.path" class="nav-item"
               :class="{ on: route.path === it.path }"
               @click="go(it.path)" v-show="canShow(it)">
            <el-icon><component :is="it.icon" /></el-icon>{{ it.label }}
          </div>
        </div>
      </nav>
      <div class="sb-foot">
        <div class="sb-user">
          <div class="av">{{ roleShort }}</div>
          <div>
            <div style="font-weight:600;color:#fff">{{ app.user?.displayName }}</div>
            <div style="font-size:10px">{{ roleName }}</div>
          </div>
          <el-button link style="margin-left:auto;color:#8FB3A6" @click="onLogout">退出</el-button>
        </div>
        <div class="sb-meta">
          <span>{{ APP_VERSION }}</span>
          <span class="sep">·</span>
          <span>{{ APP_EDITION }}</span>
          <span class="sep">·</span>
          <span>{{ APP_AUTHOR }}</span>
        </div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <el-button class="hamburger" text @click="sideOpen = !sideOpen"><el-icon><Menu /></el-icon></el-button>
        <div class="crumb">工作台 / <b>{{ currentTitle }}</b></div>
        <div class="top-right">
          <el-select class="top-store-select" v-model="app.currentStore" size="default" style="width:150px" @change="onStoreChange">
            <el-option label="全部门店" value="all" />
            <el-option v-for="s in app.stores" :key="s.id" :label="s.name" :value="s.id" />
          </el-select>
          <el-popover v-if="noticeVisible" placement="bottom-end" :width="320" trigger="click" popper-class="notice-popover">
            <template #reference>
              <el-badge :value="notices.length" :hidden="!notices.length" :max="99">
                <el-button circle text title="通知" @click="loadNotices"><el-icon><Bell /></el-icon></el-button>
              </el-badge>
            </template>
            <div class="notice-head"><b>通知</b><span v-if="notices.length" class="notice-count">{{ notices.length }} 条待处理</span></div>
            <div v-if="noticeLoading" class="notice-empty">加载中…</div>
            <div v-else-if="!notices.length" class="notice-empty">暂无待处理通知 ✓</div>
            <div v-else class="notice-list">
              <div v-for="(n, i) in notices" :key="i" class="notice-item" @click="openNotice(n)">
                <span class="notice-dot" :class="n.tag"></span>
                <div class="notice-txt"><b>{{ n.title }}</b><span>{{ n.desc }}</span></div>
                <el-icon class="notice-arrow"><ArrowRight /></el-icon>
              </div>
            </div>
          </el-popover>
          <el-dropdown trigger="click" @command="onUserCommand">
            <div class="top-avatar" title="账号菜单">{{ roleShort }}</div>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="chpwd"><el-icon><Lock /></el-icon>修改密码</el-dropdown-item>
                <el-dropdown-item command="logout" divided><el-icon><SwitchButton /></el-icon>退出登录</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </header>
      <main class="content">
        <router-view />
      </main>
    </div>

    <!-- 改密弹窗：首次强制（不可关）与自助修改（可关）复用 -->
    <el-dialog v-model="showPwd" :title="pwdMode === 'force' ? '首次登录 · 请设置新密码' : '修改密码'" width="420px" :close-on-click-modal="pwdMode !== 'force'" :show-close="pwdMode !== 'force'">
      <p style="color:var(--ink2);font-size:13px;margin-bottom:16px">{{ pwdMode === 'force' ? '首次登录请直接设置一个自己的新密码（至少 8 位）。设完会退出，需用刚设的新密码重新登录；无需再输入原密码。' : '修改密码后需重新登录，请输入原密码并两次输入新密码（至少 8 位）。' }}</p>
      <el-form label-position="top">
        <el-form-item v-if="pwdMode !== 'force'" label="原密码"><el-input v-model="oldPwd" type="password" autocomplete="new-password" /></el-form-item>
        <el-form-item label="新密码"><el-input v-model="newPwd" type="password" autocomplete="new-password" show-password /></el-form-item>
        <el-form-item label="确认新密码"><el-input v-model="confirmPwd" type="password" autocomplete="new-password" show-password /></el-form-item>
      </el-form>
      <template #footer>
        <el-button v-if="pwdMode === 'self'" @click="closePwd">取消</el-button>
        <el-button type="primary" @click="submitPwd" :loading="pwdLoading">确认修改</el-button>
      </template>
    </el-dialog>
  </div>
  <div v-else style="height:100vh;display:flex;align-items:center;justify-content:center;color:var(--ink2)">加载中…</div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { Menu, Bell, Grid, ChatDotRound, Shop, Document, DataAnalysis, Headset, VideoCamera, MagicStick, Lock, SwitchButton, Setting, Connection, Phone, Files, ArrowRight } from '@element-plus/icons-vue';
import { useAppStore } from './stores/app';
import { api } from './api';
import { APP_VERSION, APP_EDITION, APP_AUTHOR } from './version';
import { BRAND } from './brand';

const route = useRoute();
const router = useRouter();
const app = useAppStore();
const sideOpen = ref(false);

const navGroups = [
  { title: '工作台', items: [
    { label: '总览驾驶舱', path: '/', icon: Grid, mod: 'overview' },
    { label: 'AI 助手', path: '/ai-assistant', icon: ChatDotRound, mod: '' },
  ]},
  { title: '店铺管理', items: [
    { label: '店铺业绩看板', path: '/store', icon: Shop, mod: 'store' },
    { label: '每日对账录入', path: '/reconcile', icon: Document, mod: 'reconcile' },
    { label: '门店档案', path: '/storefile', icon: Files, mod: 'store' },
  ]},
  { title: '境外投流', items: [
    { label: '境外推广看板', path: '/ads', icon: DataAnalysis, mod: 'ads' },
    { label: 'AI 客服接待', path: '/service', icon: Headset, mod: 'service' },
    { label: '投流账户管理', path: '/adsaccount', icon: Connection, mod: 'ads' },
  ]},
  { title: '自媒体 AI', items: [
    { label: '自媒体工作台', path: '/social', icon: VideoCamera, mod: 'social' },
    { label: '素材生成工坊', path: '/material', icon: MagicStick, mod: 'social' },
  ]},
  { title: '系统设置', items: [
    { label: '权限管理', path: '/permission', icon: Lock, mod: 'system' },
    { label: '系统设置', path: '/settings', icon: Setting, mod: 'system', superOnly: true },
    { label: 'AI 模型与密钥', path: '/aiconfig', icon: Setting, mod: 'system' },
    { label: '小程序预览', path: '/miniapp', icon: Phone, mod: '' },
  ]},
];

const titles: Record<string, string> = {
  overview: '总览驾驶舱', 'ai-assistant': 'AI 助手', store: '店铺业绩看板', reconcile: '每日对账录入', storefile: '门店档案',
  ads: '境外推广看板', service: 'AI 客服接待管理', adsaccount: '投流账户管理',
  social: '自媒体 AI 工作台', material: '素材生成工坊', permission: '权限管理',
  aiconfig: 'AI 模型与密钥', miniapp: '小程序预览', settings: '系统设置', setup: '系统初始化',
};
const currentTitle = computed(() => titles[String(route.name)] || '工作台');
const roleName = computed(() => ({ super_admin: '公司总管理员', store_manager: '分店店长', staff: '员工', auditor: '只读审计' } as any)[app.user?.roleCode || ''] || '用户');
const roleShort = computed(() => roleName.value[0]);

function canShow(it: any) {
  if (it.superOnly && !app.isSuper) return false;
  return !it.mod || app.can(it.mod, 1);
}
function go(path: string) { router.push(path); sideOpen.value = false; }

/* ---------- 右上角通知：真实待办，点击可跳转 ---------- */
interface Notice { title: string; desc: string; tag: 'r' | 'y'; path: string }
const notices = ref<Notice[]>([]);
const noticeLoading = ref(false);
// 按权限过滤：只看得到对应模块的人，才显示那条待办
const noticeVisible = computed(() =>
  app.can('service', 1) || app.can('social', 1) || app.can('reconcile', 1) || app.can('store', 1));
async function loadNotices() {
  noticeLoading.value = true;
  try {
    const [kpi, mat, posts] = await Promise.all([
      // 待办铃铛与「AI 客服接待」页同源：读飞书 AI回复记录表按接待状态确定性计数
      app.can('service', 1) ? api.serviceKpis({ storeId: app.currentStore || 'all' }).catch(() => null) : Promise.resolve(null),
      app.can('social', 1) ? api.bizList('material', app.currentStore) : Promise.resolve([]),
      app.can('social', 1) ? api.bizList('social_post', app.currentStore) : Promise.resolve([]),
    ]);
    const queueCount = Number(kpi?.pendingCount || 0);
    const list: Notice[] = [];
    if (queueCount > 0) list.push({ title: 'AI 客服', desc: `${queueCount} 条客户消息等待人工回复`, tag: 'r', path: '/service' });
    if (app.can('reconcile', 1)) list.push({ title: '每日对账', desc: '去录入/核对当日台账', tag: 'y', path: '/reconcile' });
    if (app.can('social', 1)) {
      if (!Array.isArray(mat) || mat.length === 0) list.push({ title: '内容创作', desc: '素材库为空，去生成营销素材', tag: 'y', path: '/material' });
      if (!Array.isArray(posts) || posts.length === 0) list.push({ title: '发布计划', desc: '暂无发布计划，去安排内容', tag: 'y', path: '/social' });
    }
    notices.value = list;
  } catch { /* 通知加载失败不影响主流程 */ }
  finally { noticeLoading.value = false; }
}
function openNotice(n: Notice) { go(n.path); }

function onStoreChange() {
  window.dispatchEvent(new CustomEvent('store-changed', { detail: app.currentStore }));
  loadNotices();
}
// 门店档案页新增/删除门店后，刷新侧栏与顶栏的门店下拉
function onStoresChanged() { app.loadMe().catch(() => {}); }
onMounted(() => { window.addEventListener('stores-changed', onStoresChanged); loadNotices(); });
onUnmounted(() => window.removeEventListener('stores-changed', onStoresChanged));
async function onLogout() { await app.logout(); router.push('/login'); }

const showPwd = ref(false);
const pwdMode = ref<'force' | 'self'>('force');
const oldPwd = ref(''); const newPwd = ref(''); const confirmPwd = ref(''); const pwdLoading = ref(false);
watch(() => app.mustChangePassword, (v) => { if (v) openPwd('force'); }, { immediate: true });

function onUserCommand(cmd: string) {
  if (cmd === 'chpwd') openPwd('self');
  else if (cmd === 'logout') onLogout();
}
function clearPwdInputs() { oldPwd.value = newPwd.value = confirmPwd.value = ''; }
function openPwd(mode: 'force' | 'self') {
  pwdMode.value = mode;
  clearPwdInputs();
  showPwd.value = true;
  // 浏览器密码管理器常在弹窗挂载后才填充 password 框，挂载后立刻再清一次，
  // 不允许任何已保存的登录密码（包括管理员的）被带进改密弹窗。
  nextTick(() => setTimeout(clearPwdInputs, 0));
}
function closePwd() {
  showPwd.value = false;
  clearPwdInputs();
}
async function submitPwd() {
  if (pwdMode.value !== 'force' && !oldPwd.value) return ElMessage.warning('请输入原密码');
  if (newPwd.value.length < 8) return ElMessage.warning('新密码至少 8 位');
  if (newPwd.value !== confirmPwd.value) return ElMessage.error('两次输入的新密码不一致');
  pwdLoading.value = true;
  try {
    await api.changePassword(oldPwd.value, newPwd.value);
    app.mustChangePassword = false;
    closePwd();
    ElMessage.success('密码已修改，请用新密码重新登录');
    await app.logout(); router.push('/login');
  } catch (e: any) { ElMessage.error(e.message || '修改失败'); }
  finally { pwdLoading.value = false; }
}
</script>
