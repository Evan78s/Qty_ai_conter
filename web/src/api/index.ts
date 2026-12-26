/** API 封装：access token 存内存，refresh 走 HttpOnly Cookie 自动续期。 */
import { APP_VERSION } from '../version';
let accessToken: string | null = null;
export const setAccessToken = (t: string | null) => { accessToken = t; };
export const getAccessToken = () => accessToken;

/**
 * 本地演示模式：仅当构建/运行时设置 VITE_DEMO=true 时开启。
 * 开启后所有接口走内置演示数据，不连后端——用于本地预览，服务器上不会开启。
 */
export const DEMO = (import.meta.env as any).VITE_DEMO === 'true';

export const DEMO_USER = {
  id: 'demo-admin', username: 'admin', displayName: '演示管理员', roleCode: 'super_admin',
  permissions: { overview: 1, store: 1, reconcile: 1, ads: 1, service: 1, social: 1, system: 1 },
};
export const DEMO_STORES = [
  { id: 's1', name: '鵲太醫·总店' },
  { id: 's2', name: '鵲太醫·静安店' },
  { id: 's3', name: '鵲太醫·浦东店' },
];
export const DEMO_SETTINGS = {
  integrations: [{ id: 'int1', scope: 'platform', appId: 'cli_demo123456', credentialsMasked: '••••••••abcd', status: 'active' }],
  bindings: [
    { id: 'b1', storeId: 's1', storeName: '鵲太醫·总店', appToken: 'bascnDEMO0001', baseUrl: 'https://feishu.cn/base/demo1', tableIds: { performance: 'tbl_perf', dsp: 'tbl_dsp', kb: 'tbl_kb', replies: 'tbl_rep' }, credentialId: 'int1', ownerName: '演示管理员', status: 'active' },
    { id: 'b2', storeId: 's2', storeName: '鵲太醫·静安店', appToken: 'bascnDEMO0002', baseUrl: 'https://feishu.cn/base/demo2', tableIds: { performance: 'tbl_perf2', dsp: 'tbl_dsp2' }, credentialId: 'int1', ownerName: '演示管理员', status: 'active' },
  ],
  brand: { platformName: '鵲太醫', logoUrl: '/logo.ico', logoText: '鵲', subtitle: 'AI OPERATION HUB' },
  database: { installed: true, reachable: true, config: { host: '127.0.0.1', port: 3306, name: 'yangyuanhui', user: 'yyh' }, tableCount: 15, systemTables: 15 },
};

function demoResponse(path: string, method: string, body?: any): any {
  const isGet = method === 'GET';
  if (path === '/auth/login') return { accessToken: 'demo-token', user: DEMO_USER, mustChangePassword: false };
  if (path.includes('/auth/forgot/channels')) return { ok: true, email: true, sms: true };
  if (path.includes('/auth/forgot/send-code')) return { ok: true, message: '验证码已发送（演示模式不会真的发信）' };
  if (path.includes('/auth/forgot/reset')) return { ok: true, message: '密码已重置' };
  if (path.includes('/settings/recovery')) return isGet
    ? { ok: true, mail: { host: '', port: 587, configured: false }, sms: { configured: false } }
    : { ok: true };
  if (path === '/auth/me') return { user: DEMO_USER, stores: DEMO_STORES };
  if (path === '/auth/refresh') return { accessToken: 'demo-token' };
  if (path === '/stores') return DEMO_STORES;
  if (path.includes('/setup/status')) return { installed: true, configPath: '/opt/yangyuanhui/api/data/install.json', db: DEMO_SETTINGS.database.config };
  if (path.includes('/setup/test-db')) return { ok: true, server: '8.0.36 (demo)', database: 'yangyuanhui', user: 'yyh', canWrite: true };
  if (path.includes('/settings/integrations/feishu')) return isGet ? DEMO_SETTINGS.integrations : { ok: true, id: 'int1' };
  if (path.includes('/settings/bindings')) return isGet ? DEMO_SETTINGS.bindings : { ok: true, id: 'b1' };
  if (path.includes('/settings/stores')) return DEMO_STORES;
  if (path.includes('/settings/brand')) return isGet ? DEMO_SETTINGS.brand : { ok: true };
  if (path.includes('/settings/database')) return DEMO_SETTINGS.database;
  if (path.includes('/settings/ai-kb')) return isGet
    ? { ok: true, config: { storeId: '', tableIds: [] }, storeName: '' }
    : { ok: true, config: { storeId: '', tableIds: [] } };
  if (path.includes('/settings/ai-media')) return { ok: true, config: { watermarkFree: true } };
  if (path.includes('/settings/service-view')) {
    let n = 20;
    if (!isGet) { try { n = Number(JSON.parse(String(body || '{}')).defaultLimit) || 20; } catch { /* ignore */ } }
    return { ok: true, config: { defaultLimit: [20, 50, 100].includes(n) ? n : 20 } };
  }
  if (path.includes('/biz/capabilities/status')) {
    return { ok: true, capabilities: { feishu: { enabled: true }, ai: { enabled: false }, metaAds: { enabled: false }, googleAds: { enabled: false }, xiaohongshu: { enabled: false } } };
  }
  if (path.includes('/users/roles')) return [
    { id: 'r1', code: 'super_admin', name: '公司总管理员', permissions: { overview: 4, store: 4, reconcile: 4, ads: 4, service: 4, social: 4, system: 4 } },
    { id: 'r2', code: 'store_manager', name: '分店店长', permissions: { overview: 3, store: 3, reconcile: 3, ads: 1, service: 3, social: 3, system: 0 } },
    { id: 'r3', code: 'staff', name: '员工', permissions: { overview: 1, store: 1, reconcile: 2, ads: 0, service: 2, social: 2, system: 0 } },
    { id: 'r4', code: 'auditor', name: '只读审计', permissions: { overview: 1, store: 1, reconcile: 1, ads: 1, service: 1, social: 1, system: 1 } },
  ];
  if (path.includes('/users')) return [];
  if (path.includes('/audit')) return [];
  if (path.includes('/biz-remote/price-columns')) {
    const fields = ['service-name', 'category', 'price', 'card_price', 'duration', 'status'];
    return { tableId: 'tbl_price_demo', tableName: '项目价目表', fields, order: fields, nameField: 'service-name', labels: { 'service-name': '项目名称' }, configured: false };
  }
  if (path.startsWith('/agent-skills')) {
    if (!isGet) return { ok: true };
    const demoSkills = [
      { id: 'skl_demo_1', scope: 'global', code: 'builtin_xhs_note', name: '小红书图文生成', description: '一键生成种草图文笔记', content: '你是小红书运营，输出一篇种草图文笔记（标题+正文+话题标签），中文，真实自然。', isDefault: true, enabled: true, builtin: true, canEdit: true },
      { id: 'skl_demo_2', scope: 'global', code: 'builtin_video_script', name: 'AI 短视频脚本', description: '分镜脚本 + 旁白生成', content: '你是短视频编导，输出分镜脚本（镜头/画面/旁白/时长），中文，可直接拍摄。', isDefault: false, enabled: true, builtin: true, canEdit: true },
    ];
    return { skills: demoSkills, canManageGlobal: true, defaultId: 'skl_demo_1' };
  }
  if (path.startsWith('/google-ads')) {
    if (path.endsWith('/config') && isGet) return { ok: true, configured: false, apiVersion: 'v26', customerId: '', loginCustomerId: '', exchangeRate: 7.2 };
    if (path.endsWith('/campaigns')) return { ok: true, campaigns: [], message: '演示模式无 Google Ads 数据' };
    if (path.endsWith('/sync')) return { ok: true, added: 0, updated: 0, rawRows: 0 };
    return { ok: true };
  }
  if (path.includes('/biz/')) return isGet ? [] : { ok: true, id: 'demo' };
  if (path.startsWith('/service-remote/push')) {
    const demoCfg = { webhookUrl: '', hasSecret: false, chatLink: '', maxItems: 5, linkField: '' };
    if (path.includes('/push/config')) return isGet ? { ok: true, config: demoCfg, linkFields: [] } : { ok: true, config: demoCfg };
    if (path.includes('/push/preview')) {
      const demoCard = { config: { wide_screen_mode: true }, header: { template: 'green', title: { tag: 'plain_text', content: 'AI 客服待接待提醒（0 条）' } }, elements: [] };
      const demoMsg = { messageId: 'local-preview', title: 'AI 客服待接待提醒（0 条）', template: 'green', time: '', sender: '鵲太醫 AI 运营工作台', senderType: 'local', local: true, items: [], card: demoCard };
      return { ok: true, messages: [demoMsg], group: { chatName: '飞书客服接待群', chatLink: '' }, items: [], total: 0, card: demoCard, linkField: '', linkCount: 0, limit: 20, offline: false };
    }
    if (path.includes('/push/send')) return { ok: true, sent: 0, where: 'webhook' };
  }
  if (path.startsWith('/service-remote')) {
    if (!isGet) return { ok: true, updated: 0, skipped: [], cleared: [], recordId: '' };
    if (path.includes('/table-fields')) return { ok: true, tableId: '', fields: [] };
    if (path.includes('/kpis')) return { ok: true, pendingCount: 0, dealTotal: 0, repliesCount: 0, kbCount: 0, monthLabel: '', offline: false };
    if (path.includes('/meta')) return { ok: true, tables: {}, serviceFields: {}, serviceColumns: {} };
    return { ok: true, rows: [], columns: [], config: { order: [], visible: [], link: [] }, total: 0, limit: 20, hasMore: false, offline: false };
  }
  if (path.includes('/ai-assistant/conversations')) {
    if (isGet && /\/messages$/.test(path)) return [];
    if (isGet) return [];
    return { ok: true, id: 'demo', count: 1 };
  }
  return { ok: true };
}

/**
 * 刷新 access token。后端 refresh 采用「轮转」：旧 refresh 用一次即吊销。
 * 页面刷新时可能有多个请求同时收到 401，若各自调一次 /auth/refresh，
 * 后到的那次会拿到已吊销的 token，导致整个会话家族被注销、被踢回登录页。
 * 因此这里做单飞（single-flight）：同一时刻只允许一个刷新请求。
 */
const REFRESH_FALLBACK_KEY = 'qty_refresh_fallback';
function saveRefreshToken(t?: string | null) {
  try {
    if (t) localStorage.setItem(REFRESH_FALLBACK_KEY, t);
    else localStorage.removeItem(REFRESH_FALLBACK_KEY);
  } catch { /* 隐私模式下忽略 */ }
}
function loadRefreshToken(): string {
  try { return localStorage.getItem(REFRESH_FALLBACK_KEY) || ''; } catch { return ''; }
}

let refreshing: Promise<string | null> | null = null;
export function refreshAccess(): Promise<string | null> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    // 关键：finally 必须包住整个流程，覆盖「本地 token 成功直接 return」这条分支。
    // 只放在 Cookie 分支的 finally 里会导致单飞标志永久停留在这次成功的 Promise 上，
    // 之后每次 401 都拿到旧的 access token，重试再 401 → 被踢回登录页、写操作全部失败。
    try {
      const apply = async (r: Response): Promise<string | null> => {
        if (!r.ok) return null;
        const data = await r.json().catch(() => ({}));
        if (!data?.accessToken) return null;
        setAccessToken(data.accessToken);
        if (data.refreshToken) saveRefreshToken(data.refreshToken);
        return data.accessToken as string;
      };
      // 优先用 localStorage 里的最新 token（多标签更可靠），失败再走 HttpOnly Cookie。
      const local = loadRefreshToken();
      if (local) {
        try {
          const t = await apply(await fetch('/api/auth/refresh', {
            method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: local }),
          }));
          if (t) return t;
          // 本地 token 被服务端拒绝（已轮转/过期）：清掉，避免下次继续用它撞 401。
          saveRefreshToken(null);
        } catch { /* 网络错误不清，保留下次重试机会 */ }
      }
      try {
        return await apply(await fetch('/api/auth/refresh', {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json' }, body: '{}',
        }));
      } catch {
        return null;
      }
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function raw(path: string, options: RequestInit = {}, retry = true): Promise<any> {
  const method = (options.method || 'GET').toUpperCase();
  if (DEMO) {
    await new Promise((r) => setTimeout(r, 80)); // 轻微延迟，贴近真实交互
    return demoResponse(path, method, options.body);
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(options.headers as any || {}) };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  // 浏览器网络层失败（Safari 显示 "Load failed"、Chrome 显示 "Failed to fetch"）不会走到 res.ok 判断。
  // 记录耗时并在报错里给出「掐断点」判断：卡在 60 秒几乎可确定是 Nginx 默认 proxy_read_timeout
  // 没生效，而不是模型不支持图片或图片太多——让管理员一眼定位，不再反复猜。
  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { ...options, headers, credentials: 'include' });
  } catch (e: any) {
    const elapsed = (Date.now() - startedAt) / 1000;
    const detail = String(e?.message || e || '').trim();
    let diagnosis: string;
    if (elapsed >= 50 && elapsed <= 80) {
      diagnosis = `本次请求耗时约 ${elapsed.toFixed(1)} 秒，正好卡在 60 秒——这几乎可以确定是服务器 Nginx 的 proxy_read_timeout 仍是默认 60s（300s 配置没生效，或改完没执行 nginx -t && systemctl reload nginx）。请到《网站目录部署-宝塔》文档的步骤，在站点配置的 location /api/ 块内确认 proxy_read_timeout 300s; proxy_send_timeout 300s; client_max_body_size 20m; 三项都在，再 reload 生效。深度思考模型（如 deepseek-v4.1-flash）带图时会先「沉默思考」很久，这段没有数据回流，最容易被 60s 掐断；换用响应快的视觉模型也能绕过`;
    } else if (elapsed > 5) {
      diagnosis = `本次请求耗时约 ${elapsed.toFixed(1)} 秒后被掐断，多半是 AI 响应太慢撞上了某一层网关超时（Nginx 300s 或上游 AI 网关自身的超时）。可换更快的视觉模型、减少图片或把图片改成文字粘贴`;
    } else {
      diagnosis = `请求在 ${elapsed.toFixed(1)} 秒内就失败，更像真实的网络波动、切换 App/锁屏导致连接断开，或请求体超过 Nginx 的 client_max_body_size（确认已设 20m）`;
    }
    throw new Error(`[当前前端版本 ${APP_VERSION}] 网络连接中断（浏览器提示：${detail || 'Load failed'}）。${diagnosis} 已保存的数据不受影响，可重试`);
  }
  // 只排除 /auth/refresh 本身（否则 401 会递归刷新）。
  // 旧写法排除所有 /auth/ 路径，把 /auth/change-password 一起误伤了：
  // access token 只有 15 分钟，管理员在后台停留一会儿再点「修改密码」，
  // 请求直接 401「登录已过期」且不会自动续期重试，看起来就是「修改密码不起作用」，
  // 而其它页面因为会自动 refresh 都正常。/auth/me、/auth/logout 同理受益。
  // login 也排除：账号密码错误本就是 401，不该触发一次无意义的刷新（还会轮转旧会话）。
  const skipRefresh = path.includes('/auth/refresh') || path.includes('/auth/login');
  if (res.status === 401 && retry && !skipRefresh) {
    const token = await refreshAccess();
    if (token) return raw(path, options, false);
    setAccessToken(null);
    throw new Error('登录已过期');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 504) throw new Error(`[前端版本 ${APP_VERSION}] 服务器网关超时（504）：AI 这次响应太慢，被网关掐断。请重试；若反复出现，确认服务器 Nginx 的 proxy_read_timeout 已设为 300s，或到「AI 模型与密钥」换响应更快的模型、把图片改为文字粘贴。你已保存的数据不受影响`);
  if (!res.ok) throw new Error(data.message || `请求失败(${res.status})`);
  // 飞书故障降级：后端用响应头标注数据来自只读快照，挂到结果上供看板状态栏显示，不改变数据形状。
  const offline = res.headers.get('X-Data-Offline');
  if (offline && data && typeof data === 'object') {
    try {
      Object.defineProperty(data, '__offline', { value: true, enumerable: false });
      Object.defineProperty(data, '__offlineAt', { value: res.headers.get('X-Data-Snapshot-At') || '', enumerable: false });
      Object.defineProperty(data, '__offlineErr', { value: res.headers.get('X-Data-Error') || '', enumerable: false });
    } catch { /* 忽略：只读标记失败不影响数据使用 */ }
  }
  return data;
}

export const api = {
  get: (p: string) => raw(p),
  post: (p: string, body?: any) => raw(p, { method: 'POST', body: JSON.stringify(body || {}) }),
  patch: (p: string, body?: any) => raw(p, { method: 'PATCH', body: JSON.stringify(body || {}) }),
  del: (p: string) => raw(p, { method: 'DELETE' }),
  login: async (username: string, password: string) => {
    const data = await raw('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) });
    if (data?.refreshToken) saveRefreshToken(data.refreshToken);
    return data;
  },
  logout: async () => {
    try { return await raw('/auth/logout', { method: 'POST', body: '{}' }); }
    finally { saveRefreshToken(null); }
  },
  me: () => raw('/auth/me'),
  // 找回密码（公开）
  forgotChannels: () => raw('/auth/forgot/channels', { method: 'POST', body: '{}' }),
  forgotSendCode: (body: { account: string; channel: string; target: string }) => raw('/auth/forgot/send-code', { method: 'POST', body: JSON.stringify(body) }),
  forgotReset: (body: { account: string; channel: string; target: string; code: string; newPassword: string }) => raw('/auth/forgot/reset', { method: 'POST', body: JSON.stringify(body) }),
  changePassword: async (oldPassword: string, newPassword: string) => {
    // 改密会吊销全部会话，本地兜底 token 必须一起清掉，否则刷新时会用失效 token 触发家族注销。
    const data = await raw('/auth/change-password', { method: 'POST', body: JSON.stringify({ oldPassword, newPassword }) });
    saveRefreshToken(null);
    return data;
  },
  // 安装向导（公开）
  setupStatus: () => raw('/setup/status'),
  testDb: (body: any) => raw('/setup/test-db', { method: 'POST', body: JSON.stringify(body) }),
  install: (body: any) => raw('/setup/install', { method: 'POST', body: JSON.stringify(body) }),
  // 系统设置
  feishuCredentials: () => raw('/settings/integrations/feishu'),
  saveFeishuCredential: (body: any) => raw('/settings/integrations/feishu', { method: 'POST', body: JSON.stringify(body) }),
  deleteCredential: (id: string) => raw(`/settings/integrations/feishu/${id}`, { method: 'DELETE' }),
  bindings: () => raw('/settings/bindings'),
  settingStores: () => raw('/settings/stores'),
  saveBinding: (body: any) => raw('/settings/bindings', { method: 'POST', body: JSON.stringify(body) }),
  deleteBinding: (id: string) => raw(`/settings/bindings/${id}`, { method: 'DELETE' }),
  brand: () => raw('/settings/brand'),
  saveBrand: (body: any) => raw('/settings/brand', { method: 'POST', body: JSON.stringify(body) }),
  recoveryConfig: () => raw('/settings/recovery'),
  saveRecoveryConfig: (body: any) => raw('/settings/recovery', { method: 'POST', body: JSON.stringify(body) }),
  testRecoveryMail: (body: any) => raw('/settings/recovery/test-mail', { method: 'POST', body: JSON.stringify(body) }),
  dbStatus: () => raw('/settings/database'),
  // AI 助手 / 自媒体 AI 统一知识库绑定（管理员 · 门店飞书子表可多选）
  aiKnowledgeConfig: () => raw('/settings/ai-kb'),
  saveAiKnowledgeConfig: (body: { storeId: string; tableIds: string[] }) => raw('/settings/ai-kb', { method: 'POST', body: JSON.stringify(body) }),
  // AI 生图/生视频：管理员配置是否要求上游无水印（默认开）
  aiMediaConfig: () => raw('/settings/ai-media'),
  saveAiMediaConfig: (body: { watermarkFree: boolean }) => raw('/settings/ai-media', { method: 'POST', body: JSON.stringify(body) }),
  // AI 客服接待：五个页签默认读取最新条数（20/50/100），管理员统一设置
  serviceViewConfig: () => raw('/settings/service-view'),
  saveServiceViewConfig: (body: { defaultLimit: number }) => raw('/settings/service-view', { method: 'POST', body: JSON.stringify(body) }),
  // 系统升级（仅超管可触发）
  upgradeStatus: (force = false) => raw(`/upgrade/status${force ? '?force=1' : ''}`),
  upgradeLog: () => raw('/upgrade/log'),
  upgradeTrigger: () => raw('/upgrade/trigger', { method: 'POST', body: '{}' }),
  // 用户与权限
  updateUser: (id: string, body: any) => raw(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  // 只读校验密码能否通过登录比对：不写库、不签发 token，仅超管可用。
  verifyUserPassword: (id: string, password: string) => raw(`/users/${id}/verify-password`, { method: 'POST', body: JSON.stringify({ password }) }),
  deleteUser: (id: string) => raw(`/users/${id}`, { method: 'DELETE' }),
  updateRole: (code: string, permissions: Record<string, number>) => raw(`/users/roles/${code}`, { method: 'PATCH', body: JSON.stringify({ permissions }) }),
  // 通用业务数据（各模块真实落库）
  bizList: async (type: string, storeId = 'all') => {
    const rows: any = await raw(`/biz/${type}?storeId=${encodeURIComponent(storeId)}`);
    // 兜底：后端 payload 是 text 列存 JSON 字符串。新后端已在出口解析成对象；
    // 若连的是未升级的旧后端，这里再解析一次，保证各页面 r.payload.xxx 能取到值。
    if (!Array.isArray(rows)) return rows;
    return rows.map((r: any) => {
      if (!r || typeof r.payload !== 'string') return r;
      try { return { ...r, payload: JSON.parse(r.payload) }; }
      catch { return { ...r, payload: {} }; }
    });
  },
  bizCreate: (type: string, body: any) => raw(`/biz/${type}`, { method: 'POST', body: JSON.stringify(body) }),
  bizUpdate: (type: string, id: string, body: any) => raw(`/biz/${type}/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  bizDelete: (type: string, id: string) => raw(`/biz/${type}/${id}`, { method: 'DELETE' }),
  capabilities: () => raw('/biz/capabilities/status'),
  // AI 配置
  aiConfig: () => raw('/ai-config'),
  saveAiGlobal: (body: any) => raw('/ai-config/global', { method: 'POST', body: JSON.stringify(body) }),
  saveAiPersonal: (body: any) => raw('/ai-config/personal', { method: 'POST', body: JSON.stringify(body) }),
  updateAiScene: (code: string, body: { model?: string; temperature?: string; enabled?: boolean; systemPrompt?: string }) => raw(`/ai-config/scene/${code}`, { method: 'PATCH', body: JSON.stringify(body) }),
  defaultSkill: (scene = 'reconcile') => raw(`/ai-config/default-skill?scene=${encodeURIComponent(scene)}`),
  testAi: (which: 'global' | 'personal') => raw('/ai-config/test', { method: 'POST', body: JSON.stringify({ which }) }),
  aiModels: (body: { which?: 'global' | 'personal'; apiKey?: string; baseUrl?: string } = {}) => raw('/ai-config/models', { method: 'POST', body: JSON.stringify(body) }),
  aiChat: (body: {
    prompt?: string; system?: string; scene?: string; preferGlobal?: boolean; images?: string[];
    /** 是否按本轮用户提示检索调用统一知识库；不传 = 开启（仅 assistant / social 场景生效） */
    useKnowledge?: boolean;
    /** v2.8.86：同一会话内锁定首轮自动选中的 Skill，避免每轮换角色。 */
    skillName?: string;
    messages?: { role: 'user' | 'assistant'; content: string }[];
  }) => raw('/ai-config/chat', { method: 'POST', body: JSON.stringify(body) }),
  // 素材工坊 Skill 管理（全局由超管设定，用户只能装自己的）
  agentSkills: () => raw('/agent-skills'),
  installAgentSkill: (body: { name: string; description?: string; content: string; scope?: 'global' | 'user' }) => raw('/agent-skills', { method: 'POST', body: JSON.stringify(body) }),
  updateAgentSkill: (id: string, body: { name?: string; description?: string; content?: string; enabled?: boolean }) => raw(`/agent-skills/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteAgentSkill: (id: string) => raw(`/agent-skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setDefaultAgentSkill: (id: string) => raw('/agent-skills/default', { method: 'POST', body: JSON.stringify({ id }) }),
  // 对话式 Skill 指令：用户下自然语言指令，Agent 直接安装/修改/更新/启停/卸载自己的 Skill
  agentSkillCommand: (body: { text: string; scene?: string }) => raw('/agent-skills/command', { method: 'POST', body: JSON.stringify(body) }),
  // AI 助手会话（每个用户独立保存在服务器）
  aiConversations: (scene = 'assistant') => raw(`/ai-assistant/conversations?scene=${encodeURIComponent(scene)}`),
  aiConversationCreate: (body: { title?: string; firstMessage?: string; model?: string; scene?: string } = {}) => raw('/ai-assistant/conversations', { method: 'POST', body: JSON.stringify(body) }),
  aiConversationRename: (id: string, title: string) => raw(`/ai-assistant/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title }) }),
  aiConversationDelete: (id: string) => raw(`/ai-assistant/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  aiMessages: (id: string) => raw(`/ai-assistant/conversations/${encodeURIComponent(id)}/messages`),
  aiMessagesAppend: (id: string, messages: { role: 'user' | 'assistant' | 'error'; content: string; model?: string; media?: any[] }[]) => raw(`/ai-assistant/conversations/${encodeURIComponent(id)}/messages`, { method: 'POST', body: JSON.stringify({ messages }) }),
  // Meta 投流：Graph API 同步 + CSV 导入
  metaConfig: () => raw('/meta/config'),
  saveMetaConfig: (body: any) => raw('/meta/config', { method: 'POST', body: JSON.stringify(body) }),
  metaTest: () => raw('/meta/test', { method: 'POST', body: '{}' }),
  metaProbe: () => raw('/meta/probe', { method: 'POST', body: '{}' }),
  metaSync: (body: { since?: string; until?: string } = {}) => raw('/meta/sync', { method: 'POST', body: JSON.stringify(body) }),
  metaCampaigns: (body: { since?: string; until?: string } = {}) => raw('/meta/campaigns', { method: 'POST', body: JSON.stringify(body) }),
  metaImportCsv: (body: { csv: string; exchangeRate?: number }) => raw('/meta/import', { method: 'POST', body: JSON.stringify(body) }),
  // Google Ads 投流：OAuth 刷新令牌 + 开发者令牌，GAQL 官方 API 同步 + CSV 兜底
  googleConfig: () => raw('/google-ads/config'),
  saveGoogleConfig: (body: any) => raw('/google-ads/config', { method: 'POST', body: JSON.stringify(body) }),
  googleTest: () => raw('/google-ads/test', { method: 'POST', body: '{}' }),
  googleProbe: () => raw('/google-ads/probe', { method: 'POST', body: '{}' }),
  googleSync: (body: { since?: string; until?: string } = {}) => raw('/google-ads/sync', { method: 'POST', body: JSON.stringify(body) }),
  googleCampaigns: (body: { since?: string; until?: string } = {}) => raw('/google-ads/campaigns', { method: 'POST', body: JSON.stringify(body) }),
  googleImportCsv: (body: { csv: string; exchangeRate?: number }) => raw('/google-ads/import', { method: 'POST', body: JSON.stringify(body) }),
  // 每日对账：飞书「门店每日台账」+ Agent 核对
  // 门店表格子表：后台逐模块选择 + 业务按模块直读飞书
  storeTables: (storeId = 'all') => raw(`/settings/store-tables?storeId=${encodeURIComponent(storeId)}`),
  bizRemote: (type: string, storeId = 'all') => raw(`/biz-remote/${type}?storeId=${encodeURIComponent(storeId)}`),
  bizRemoteMeta: (storeId = 'all') => raw(`/biz-remote/meta?storeId=${encodeURIComponent(storeId)}`),
  bizRemoteDiagnose: (storeId = 'all') => raw(`/biz-remote/diagnose?storeId=${encodeURIComponent(storeId)}`),
  // 项目价目表列配置：飞书真实字段顺序 + 后台调整后的生效顺序 + service-name→项目名称 别名
  priceColumns: (storeId = 'all') => raw(`/biz-remote/price-columns?storeId=${encodeURIComponent(storeId)}`),
  bizRemoteWrite: (type: string, body: any) => raw(`/biz-remote/${type}`, { method: 'POST', body: JSON.stringify(body) }),
  bizRemoteDelete: (type: string, recordId: string, storeId = 'all') => raw(`/biz-remote/${type}/${encodeURIComponent(recordId)}?storeId=${encodeURIComponent(storeId)}`, { method: 'DELETE' }),
  reconcileTables: (storeId = 'all') => raw(`/reconcile/tables?storeId=${encodeURIComponent(storeId)}`),
  reconcileRemote: (storeId = 'all') => raw(`/reconcile/remote?storeId=${encodeURIComponent(storeId)}`),
  reconcileAgent: (body: { storeId?: string; messages?: { role: 'user' | 'assistant'; content: string }[]; text?: string; images?: string[] }) => raw('/reconcile/agent', { method: 'POST', body: JSON.stringify(body) }),
  reconcilePreview: (body: any) => raw('/reconcile/preview', { method: 'POST', body: JSON.stringify(body) }),
  reconcileSync: (body: any) => raw('/reconcile/sync', { method: 'POST', body: JSON.stringify(body) }),
  reconcileDedupeLocal: () => raw('/reconcile/dedupe-local', { method: 'POST' }),
  reconcileRollup: (body: any) => raw('/reconcile/rollup', { method: 'POST', body: JSON.stringify(body) }),
  reconcileRepairDate: (body: { storeId?: string; date?: string; recordId?: string; scanOnly?: boolean }) => raw('/reconcile/repair-date', { method: 'POST', body: JSON.stringify(body) }),
  // 看板核对：确定性差异事实（日表全量 + ISO 周/自然月），AI 只负责转述不算数
  reconcileCheck: (body: { storeId?: string; month?: string }) => raw('/reconcile/check', { method: 'POST', body: JSON.stringify(body) }),
  // AI 客服接待管理：飞书直读（三张表 + 语义字段/列配置由后台绑定）
  serviceTableFields: (storeId = 'all', view = 'replies') => raw(`/service-remote/table-fields?storeId=${encodeURIComponent(storeId)}&view=${encodeURIComponent(view)}`),
  serviceMeta: (storeId = 'all') => raw(`/service-remote/meta?storeId=${encodeURIComponent(storeId)}`),
  serviceKpis: (p: { storeId?: string; month?: string; from?: string; to?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) if (v) q.set(k, v);
    return raw(`/service-remote/kpis?${q.toString()}`);
  },
  serviceView: (view: string, p: { storeId?: string; cursor?: number; limit?: number; month?: string; from?: string; to?: string } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== '') q.set(k, String(v));
    return raw(`/service-remote/data/${encodeURIComponent(view)}?${q.toString()}`);
  },
  // 阶段 2 字段级授权写入：kind 对应后端静态路由，权限位由 RolesGuard 判定
  serviceWrite: (kind: 'status' | 'kbflag' | 'kb' | 'appointment', body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) =>
    raw(`/service-remote/write/${kind}`, { method: 'POST', body: JSON.stringify(body) }),
  // 飞书推送（仅模式 A 表驱动 + Webhook；配置、预览、发送接口均仅公司总管理员可访问）
  servicePushConfig: () => raw('/service-remote/push/config'),
  servicePushSave: (body: { webhookUrl?: string; webhookSecret?: string; clearSecret?: boolean; chatLink?: string; maxItems?: number; linkField?: string }) =>
    raw('/service-remote/push/config', { method: 'POST', body: JSON.stringify(body) }),
  servicePushPreview: (p: { storeId?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== '') q.set(k, String(v));
    return raw(`/service-remote/push/preview?${q.toString()}`);
  },
  servicePushSend: (body: { storeId?: string }) =>
    raw('/service-remote/push/send', { method: 'POST', body: JSON.stringify(body) }),
};
