<template>
  <div>
    <div class="page-head"><div><div class="page-title">AI 模型与密钥</div><div class="page-desc">全局默认密钥（总管理员配置）+ 个人自带密钥 · 统一适配器多厂商接入</div></div><el-button type="primary" :loading="saving" @click="saveAll">保存配置</el-button></div>
    <div class="card"><div class="card-h"><h3>🔑 全局默认模型（所有用户回退使用）</h3><span class="tag g">总管理员可配置</span></div><div class="card-b">
      <div class="grid g3">
        <el-form-item label="默认供应商"><el-select v-model="global.provider" style="width:100%" :disabled="!canEditGlobal"><el-option label="Aiporto 智港（推荐）" value="aiporto"/><el-option label="DeepSeek" value="deepseek"/><el-option label="方舟 Agent Plan" value="arkplan"/><el-option label="方舟 Ark（按量）" value="ark"/><el-option label="阿里百炼" value="bailian"/><el-option label="自定义接口" value="custom"/></el-select></el-form-item>
        <el-form-item label="默认模型（当前模型）"><el-select v-model="global.model" filterable allow-create default-first-option clearable placeholder="选一个或手动输入模型名" style="width:100%" :disabled="!canEditGlobal"><el-option v-for="m in availableModels" :key="m" :label="m" :value="m" /><el-option v-if="global.model && !availableModels.includes(global.model)" :label="global.model + '（当前已保存）'" :value="global.model" /></el-select></el-form-item>
        <el-form-item label="全局 API Key"><el-input v-model="global.apiKey" type="password" :placeholder="global.hasKey ? ('已配置 '+global.apiKeyMasked+'，留空不修改') : '粘贴 API Key'" show-password :disabled="!canEditGlobal" /><div v-if="keyStale" class="mini-note" style="color:#D64545;margin-top:4px;font-weight:600">⚠️ 当前保存的是上一家供应商的 Key。切换供应商后必须在这里填入新厂家的 Key 再保存，留空会沿用旧 Key 导致 401 认证失败。</div></el-form-item>
      </div>
      <div class="grid g2">
        <el-form-item label="接口地址（OpenAI 兼容）"><el-input v-model="global.baseUrl" placeholder="https://api.deepseek.com" :disabled="!canEditGlobal" /></el-form-item>
        <el-form-item label="温度"><el-input v-model="global.temperature" placeholder="0.3" :disabled="!canEditGlobal" /></el-form-item>
      </div>
      <div v-if="isAiporto" class="aiporto-guide">
        <div class="ag-head"><b>🛳 Aiporto 智港 · 开通三步</b><span>一个账户一把 Key（sk-wb- 开头），升降级沿用；订单只是购买记录</span></div>
        <div class="ag-links"><a href="https://www.aiporto.net/register" target="_blank" rel="noopener">① 免费注册 ↗</a><a href="https://www.aiporto.net/plans" target="_blank" rel="noopener">② 购买套餐（自动开通 Key）↗</a><a href="https://www.aiporto.net/keys" target="_blank" rel="noopener">③ API Key 页领取 / 轮换 ↗</a><a href="https://www.aiporto.net/workbench" target="_blank" rel="noopener">模型配置（复制模型名）↗</a><a href="https://www.aiporto.net/models" target="_blank" rel="noopener">可用模型 ↗</a><a href="https://www.aiporto.net/docs" target="_blank" rel="noopener">接入指南 ↗</a></div>
        <div class="ag-model"><span>模型名：</span><el-select v-model="global.model" filterable allow-create default-first-option placeholder="可从下拉选，也可直接输入模型名" style="width:280px" :disabled="!canEditGlobal"><el-option v-for="m in availableModels" :key="m" :label="m" :value="m" /></el-select><el-button size="small" :loading="modelsLoading" :disabled="!canEditGlobal" @click="loadModels">拉取可用模型</el-button><span class="mini-note" style="margin:0">Key 形如 sk-wb-xxx；模型名到「模型配置」页一键复制，通常就是 <code>deepseek-chat</code> 这类官方名，按页面显示原样填写即可。</span></div>
        <div class="ag-tip" :class="modelMsgType">{{ modelMsg }}</div>
        <div class="mini-note" style="margin:6px 0 0">若报 <b>HTTP 502 upstream unavailable</b>：表示 Aiporto 网关没拿到上游的有效响应（通道不可达、挂起或上游密钥失效），<b>不是</b>地址或 Key 填错，也不需要你手动开流式——网关已自动把非流式请求转成上游流式并聚合回标准 JSON，本系统也默认用流式 + 150 秒软超时（避免服务器网关 504，可用环境变量 `AI_SOFT_TIMEOUT_MS` 调整）。请把报错里的模型名与请求时间反馈给运营方核查通道；若返回 401，则是上游 Key 失效需运营方更换。</div>
        <div class="mini-note" style="margin:6px 0 0">接口地址按官方指南填 <code>https://gw.aiporto.net/v1</code>（<b>必须带 /v1</b>）。<b>不要把 <code>/v1/models</code> 或 <code>/v1/chat/completions</code> 粘进来</b>——系统会自动纠正，但请以这里的写法为准。拉不到列表也能用：打开「模型配置」页一键复制模型名，粘贴到模型框即可（支持手动输入）。Key 请到「API Key 页」领取或轮换（明文只显示一次）：一个账户只有一把 Key、支付套餐后自动开通，升降级沿用同一把，订单页只是购买记录，不再用于领 Key。</div>
      </div>
      <div v-if="effectiveKey" class="effective-key" :class="effectiveKey.source === 'personal' ? 'warn' : ''">
        <b>当前实际生效的密钥（AI 助手 / 对账 Agent / 通用对话框）：{{ effectiveKey.source === 'personal' ? '个人自带 Key' : '全局 Key' }} <code>{{ effectiveKey.mask }}</code></b>
        <span v-if="effectiveKey.source === 'personal'">个人 Key 优先级高于全局，三处 AI 功能都用它，地址和模型仍跟随全局。如果这把 Key 失效（401），即使上面全局换了新 Key 也不会生效——到下方「个人自带密钥」清空它，或填入正确的新 Key。</span>
        <span v-else>未配置个人 Key，三处 AI 功能都走全局配置。</span>
      </div>
      <div style="display:flex;gap:8px;align-items:center"><el-button size="small" :loading="testing" @click="test('global')">测试连接</el-button><span class="mini-note" style="margin:0">Key 以 AES-256-GCM 加密存储，前端仅显示掩码。</span></div>
    </div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h3>模型供应商接入</h3><span class="page-desc">OpenAI 兼容统一适配器 · 选「配置」会填入下方默认供应商</span></div><div class="card-b"><div class="grid g2">
      <div v-for="p in providers" :key="p.id" style="border:1px solid var(--line);border-radius:10px;padding:14px"><div style="display:flex;align-items:center;gap:8px;margin-bottom:10px"><span style="width:10px;height:10px;border-radius:50%" :style="{background:p.color}"></span><b>{{p.name}}</b><span v-if="p.tag" class="tag g">{{p.tag}}</span></div><div style="font-size:12px;color:var(--ink2);line-height:1.9"><div>{{p.desc}}</div><div style="font-family:monospace;font-size:11px;color:var(--ink3)">{{p.base}}</div><div>模型：{{p.model || '保存 Key 后点「拉取可用模型」获取'}}</div></div><div v-if="p.note" class="mini-note" style="margin-top:8px">{{p.note}}</div><div v-if="p.links" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px"><a v-for="l in p.links" :key="l.label" :href="l.href" target="_blank" rel="noopener" class="provider-link">{{l.label}} ↗</a></div><div style="margin-top:10px;display:flex;gap:8px"><el-button size="small" :disabled="!canEditGlobal" @click="useProvider(p)">选用此供应商</el-button></div></div>
    </div></div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h3>场景模型绑定</h3></div><div class="card-b" style="padding:0">
      <table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr><th v-for="h in ['使用场景','当前模型','温度','状态','操作']" :key="h" style="text-align:left;padding:11px 12px;background:#FAFBF9">{{h}}</th></tr></thead><tbody>
        <tr v-for="s in scenes" :key="s.code"><td style="padding:11px 12px;border-bottom:1px solid var(--line2);font-weight:600">{{s.name}}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)"><el-select v-model="s.model" size="small" filterable allow-create default-first-option clearable placeholder="留空用全局" style="width:230px" :disabled="!canEditGlobal"><el-option v-for="m in availableModels" :key="m" :label="m" :value="m" /><el-option v-if="s.model && !availableModels.includes(s.model)" :label="s.model + '（当前已保存）'" :value="s.model" /></el-select></td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)"><el-input v-model="s.temperature" size="small" style="width:80px" :disabled="!canEditGlobal" /></td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)"><el-switch v-model="s.enabled" :disabled="!canEditGlobal" /></td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)"><el-button size="small" text :disabled="!canEditGlobal" @click="saveScene(s)">保存</el-button></td></tr>
      </tbody></table>
    </div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h3>Agent Skill 提示词</h3><span class="page-desc">无需安装插件 · 在这里配置全公司统一使用的 Skill（对账 Agent 仅负责对账核对）</span></div><div class="card-b">
      <el-select v-model="skillScene" style="width:220px;margin-bottom:10px"><el-option v-for="s in scenes" :key="s.code" :label="s.name" :value="s.code" /></el-select>
      <el-input v-model="skillPrompt" type="textarea" :rows="8" placeholder="留空则使用系统内置默认提示词" :disabled="!canEditGlobal" />
      <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap"><el-button size="small" type="primary" :disabled="!canEditGlobal" @click="saveSkill">保存提示词</el-button><el-button size="small" :disabled="!canEditGlobal" @click="applyDefaultSkill">套用默认 Skill 模板</el-button><el-button size="small" @click="refreshSkillPrompt">刷新提示词</el-button><el-button size="small" @click="copySkillPrompt">复制当前生效提示词</el-button><span class="mini-note" style="margin:0;align-self:center">当前 {{ skillChars }} 字 · 这份就是 AI 实际使用的提示词（留空则运行内置默认）</span></div>
      <div class="mini-note" style="margin-top:8px">在「对账 AI」里说「把…规则更新到 skill 里」时，规则会直接追加进这份提示词；本页打开时读取的就是库里最新版，若页面一直开着，点「刷新提示词」即可同步。「复制当前生效提示词」总是复制库里实际生效的那份（留空时复制内置默认），不会复制到页面上的旧文本。保存前如发现库里已被对话更新过，会先提示确认，避免旧文本把新规则覆盖掉。</div>
      <div v-if="skillScene === 'reconcile' && skillIsOldDual" class="mini-note" style="margin-top:8px;color:#b45309">检测到旧版「对账 + AI 助理」双能力模板：对账 Agent 现在只负责对账。请点上方「套用默认 Skill 模板」再「保存提示词」更新一次。</div>
      <div v-if="skillIsPolluted" class="mini-note" style="margin-top:8px;color:#b45309;background:#fffbeb;padding:8px 10px;border-radius:6px">
        ⚠️ 检测到疑似「对话里被误写进来的普通内容」（当前 {{ skillChars }} 字，以「【管理员追加规则】」开头）：这不是规则条款，会让本场景 AI 每次都带着这句话。v2.8.85 起普通输入不会再被写进来。
        <el-button size="small" type="danger" plain :disabled="!canEditGlobal" style="margin-left:6px" @click="clearPollutedSkill">清空这条误写内容并保存</el-button>
      </div>
    </div></div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h3>个人自带密钥</h3><span class="tag y">优先级高于全局</span></div><div class="card-b"><el-form label-position="top"><el-form-item label="我的 API Key（留空保存=清空，改用全局）"><el-input v-model="personal.apiKey" type="password" :placeholder="personal.hasKey ? ('已配置 '+personal.apiKeyMasked+'，留空并保存即清空') : 'sk-...'" show-password /></el-form-item></el-form><div style="display:flex;gap:8px;flex-wrap:wrap"><el-button size="small" @click="savePersonal">保存个人 Key</el-button><el-button size="small" type="danger" plain :disabled="!personal.hasKey" @click="clearPersonal">清空个人 Key（改用全局）</el-button><el-button size="small" :loading="testingPersonal" @click="test('personal')">测试连接</el-button></div><div class="mini-note">密钥优先级：个人自带 Key &gt; 全局默认 Key，<b>AI 助手、对账 Agent、通用对话框三处都生效</b>（接口地址和模型名仍跟随公司全局，个人只提供密钥）。每位成员都可保存自己的 Key，不影响他人。<b>如果全局换了 Key 仍报 401，多半是这里留着旧 Key 顶住了全局</b>——点「清空个人 Key」即可让全局生效。</div></div></div>
  </div>
</template>
<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '../api';

const providers = [
  { id: 'aiporto', name: 'Aiporto 智港', desc: '一个账户一把 Key · 购买套餐自动开通，到 API Key 页领取后即可对接', base: 'https://gw.aiporto.net/v1', model: '', tag: '推荐', color: '#12B39A',
    links: [
      { label: '免费注册', href: 'https://www.aiporto.net/register' },
      { label: '选择套餐', href: 'https://www.aiporto.net/plans' },
      { label: 'API Key 页（领取/轮换）', href: 'https://www.aiporto.net/keys' },
      { label: '模型配置（复制模型名）', href: 'https://www.aiporto.net/workbench' },
      { label: '可用模型', href: 'https://www.aiporto.net/models' },
      { label: '接入指南', href: 'https://www.aiporto.net/docs' },
    ] },
  { id: 'deepseek', name: 'DeepSeek', desc: '默认模型 · OpenAI 兼容', base: 'https://api.deepseek.com', model: 'deepseek-chat', tag: '', color: '#4A6CF7' },
  { id: 'arkplan', name: '方舟 Agent Plan', desc: '订阅制 AFP · 含多模态/视频', base: 'https://ark.cn-beijing.volces.com/api/plan/v3', model: 'doubao-seed-2.1-pro', tag: '', color: '#E8582F',
    note: '⚠ Key 必须用 Agent Plan 订阅页的「专属 API Key」（ak- 开头），不能用普通方舟 API Key；模型名按你订阅的套餐选，官方无 doubao-seed-2.0-pro。',
    links: [{ label: '订阅/领专属Key', href: 'https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan' }, { label: '支持模型列表', href: 'https://console.volcengine.com/ark/region:cn-beijing/docs/agent-plan-personal-plan-overview#supported-models-harness' }] },
  { id: 'ark', name: '方舟 Ark（按量）', desc: '独立端点 · 接入点 ep-xxx', base: 'https://ark.cn-beijing.volces.com/api/v3', model: 'ep-2026xxxx', tag: '', color: '#E88A2F',
    note: '用方舟控制台的普通 API Key，模型填你创建的接入点 ID（ep- 开头）。与 Agent Plan 专属 Key 不通用。',
    links: [{ label: '方舟控制台', href: 'https://console.volcengine.com/ark' }] },
  { id: 'bailian', name: '阿里百炼', desc: 'DashScope 兼容模式', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', tag: '', color: '#627EF6' },
  { id: 'custom', name: '自定义接口', desc: '通用 OpenAI 兼容端点', base: 'https://your-api.com/v1', model: 'custom-model', tag: '', color: '#8A97A2' },
];
const global = ref<any>({ provider: 'deepseek', model: '', baseUrl: '', temperature: '0.3', apiKey: '', apiKeyMasked: '', hasKey: false });
const personal = ref<any>({ apiKey: '', apiKeyMasked: '', hasKey: false });
const scenes = ref<any[]>([]);
const canEditGlobal = ref(false);
const saving = ref(false); const testing = ref(false); const testingPersonal = ref(false);
const modelsLoading = ref(false);
const availableModels = ref<string[]>([]);
const keyStale = ref(false); // 切换供应商后旧 Key 不再适用，提醒必须重新填入
const effectiveKey = ref<any>(null); // 后端回显：AI 助手实际用的是个人还是全局 Key
const modelMsg = ref('');
const modelMsgType = ref('');
const isAiporto = computed(() => global.value.provider === 'aiporto' || /aiporto\.net/i.test(global.value.baseUrl || ''));
const skillScene = ref('reconcile');
const skillPrompt = computed({
  get: () => scenes.value.find((s) => s.code === skillScene.value)?.systemPrompt || '',
  set: (v: string) => { const s = scenes.value.find((x) => x.code === skillScene.value); if (s) s.systemPrompt = v; },
});
// 旧版「对账 + AI 助理」双能力模板仍保存在库里时，提示管理员重新套用默认模板
const skillIsOldDual = computed(() => /能力二：AI 运营助理|同时兼任运营 AI 助理/.test(skillPrompt.value || ''));
const skillChars = computed(() => (skillPrompt.value || '').length);
/** v2.8.85：v2.8.81 兜底曾把用户整句原话塞成场景提示词，这里识别出来让管理员一键清掉。 */
const skillIsPolluted = computed(() => {
  const p = (skillPrompt.value || '').trim();
  return p.startsWith('【管理员追加规则】') && p.length <= 200;
});
/** 清空误写内容：留空即运行系统内置默认提示词（不做 fresh 比对，本就是要覆盖）。 */
async function clearPollutedSkill() {
  const s = scenes.value.find((x) => x.code === skillScene.value);
  if (!s) return;
  try {
    await api.updateAiScene(s.code, { systemPrompt: '' });
    s.systemPrompt = '';
    ElMessage.success(`已清空「${s.name}」的误写内容，现运行系统内置默认提示词`);
  } catch (e: any) { ElMessage.error(e.message || '清空失败'); }
}

/** 只刷新提示词，不动页面上正在编辑的 Key / 模型等输入框。 */
async function refreshSkillPrompt() {
  try {
    const data = await api.aiConfig();
    const remote = (data.scenes || []).find((s: any) => s.code === skillScene.value)?.systemPrompt || '';
    const local = skillPrompt.value || '';
    const s = scenes.value.find((x) => x.code === skillScene.value);
    if (s) s.systemPrompt = remote;
    ElMessage.success(remote === local ? `已是最新版（${remote.length} 字）` : `已载入最新版：${remote.length} 字（原 ${local.length} 字）`);
  } catch (e: any) { ElMessage.error(e.message || '刷新失败'); }
}

/** 复制 AI 实际使用的那份提示词：库里有就用库里的，留空则复制内置默认模板。 */
async function copySkillPrompt() {
  try {
    const data = await api.aiConfig();
    let text = (data.scenes || []).find((s: any) => s.code === skillScene.value)?.systemPrompt || '';
    let from = '后台已保存';
    if (!text) {
      const def = await api.defaultSkill(skillScene.value);
      text = def?.systemPrompt || '';
      from = '内置默认（后台留空）';
    }
    if (!text) return ElMessage.warning('该场景暂无提示词可复制');
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { /* 非安全上下文时降级 */ }
    if (!ok) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      ok = document.execCommand('copy'); document.body.removeChild(ta);
    }
    ElMessage[ok ? 'success' : 'warning'](ok
      ? `已复制当前生效提示词（${text.length} 字，来源：${from}）`
      : `自动复制被浏览器拦截，请点「刷新提示词」后手动全选文本框复制（${text.length} 字）`);
  } catch (e: any) { ElMessage.error(e.message || '复制失败，请先点「刷新提示词」再手动复制'); }
}

/**
 * 保存前比对：对账对话里追加的规则会直接改库里的 systemPrompt，
 * 而本页可能一直开着、文本框还是旧内容。不确认就保存会把新规则覆盖掉。
 * 返回 false 表示已载入最新版并取消本次保存。
 */
async function ensurePromptFresh(): Promise<boolean> {
  try {
    const data = await api.aiConfig();
    const remote = (data.scenes || []).find((s: any) => s.code === skillScene.value)?.systemPrompt || '';
    const local = skillPrompt.value || '';
    if (remote === local) return true;
    try {
      await ElMessageBox.confirm(
        `库里的提示词已与当前文本框不同（库里 ${remote.length} 字 / 框里 ${local.length} 字），通常是在对账 AI 对话里追加过规则。直接保存会用框里的旧内容覆盖掉新规则。`,
        '提示词已在别处更新',
        { confirmButtonText: '载入最新版（不保存）', cancelButtonText: '仍用框里的内容覆盖', type: 'warning', distinguishCancelAndClose: true },
      );
      const s = scenes.value.find((x) => x.code === skillScene.value);
      if (s) s.systemPrompt = remote;
      return false;
    } catch (e: any) {
      return e !== 'close'; // 点「仍用框里的内容覆盖」→ 继续保存；直接关弹窗 → 取消保存
    }
  } catch { return true; } // 拉不到最新配置时不阻塞保存
}

async function saveSkill() {
  const s = scenes.value.find((x) => x.code === skillScene.value);
  if (!s) return;
  if (!await ensurePromptFresh()) return;
  try { await api.updateAiScene(s.code, { systemPrompt: s.systemPrompt || '' }); ElMessage.success(`${s.name} 提示词已保存`); }
  catch (e: any) { ElMessage.error(e.message || '保存失败'); }
}

/** 一键套用官方 Skill 模板：填入默认提示词（仅对账核对），仍需点保存生效。 */
async function applyDefaultSkill() {
  try {
    const data = await api.defaultSkill(skillScene.value);
    if (!data?.systemPrompt) { ElMessage.warning('该场景暂无 Skill 模板，请手动填写提示词'); return; }
    const cur = skillPrompt.value || '';
    if (cur && cur.length > (data.systemPrompt.length || 1) * 1.5) {
      try {
        await ElMessageBox.confirm(
          `当前提示词 ${cur.length} 字，默认模板只有 ${data.systemPrompt.length} 字。套用并保存会丢掉现有全部规则（含对账对话里追加过的规则），确定继续吗？`,
          '会用短模板覆盖长提示词', { type: 'warning' },
        );
      } catch { return; }
    }
    skillPrompt.value = data.systemPrompt;
    ElMessage.success('已填入默认模板，确认内容后点「保存提示词」生效');
  } catch (e: any) { ElMessage.error(e.message || '加载默认模板失败'); }
}

async function load() {
  try {
    const data = await api.aiConfig();
    if (data.global) Object.assign(global.value, data.global);
    if (data.personal) Object.assign(personal.value, data.personal);
    effectiveKey.value = data.effectiveKey || null;
    scenes.value = data.scenes || [];
    canEditGlobal.value = !!data.canEditGlobal;
  } catch (e: any) { ElMessage.error(e.message || '加载配置失败'); }
}
/**
 * 进页面时静默拉一次「当前接入商」的可用模型，让全局模型与场景模型绑定的下拉
 * 直接有选项（Aiporto 走 /v1/models），不用先手动点「拉取可用模型」。
 * 失败不打扰用户：手动点按钮仍会给出完整错误提示。
 */
async function autoLoadModels() {
  try {
    const data: any = await api.aiModels({ which: 'global' });
    const list = Array.isArray(data?.models) ? data.models : [];
    if (!list.length) return;
    availableModels.value = list;
    modelMsg.value = `✅ 已从${isAiporto.value ? ' Aiporto 网关' : '当前接入商'}获取 ${list.length} 个可用模型：${list.slice(0, 8).join('、')}${list.length > 8 ? ' …' : ''}。「当前模型」与各场景都可以直接下拉选择，也可手动输入。`;
    modelMsgType.value = 'ok';
  } catch { /* 静默：Key 未配置/网关不通时，手动点「拉取可用模型」会给出原因 */ }
}
onMounted(async () => { await load(); autoLoadModels(); });

function useProvider(p: any) {
  const switched = global.value.provider !== p.id;
  global.value.provider = p.id;
  global.value.baseUrl = p.base;
  global.value.model = p.model || '';
  availableModels.value = [];
  // 已有 Key 且换了厂家：旧 Key 不适用于新地址，必须重填，否则会 401
  keyStale.value = switched && !!global.value.hasKey;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (keyStale.value) {
    ElMessage({ message: `已切换到 ${p.name}，上方保存的 Key 属于上一家供应商，请在「全局 API Key」填入 ${p.name} 的 Key 再保存（留空会沿用旧 Key 导致 401）`, type: 'warning', duration: 10000 });
  } else if (p.id === 'aiporto') {
    ElMessage({ message: 'Aiporto：注册购买套餐（自动开通 Key）→ API Key 页领取 Key → 填入上方保存 → 模型配置页复制模型名或点「拉取可用模型」选择即可对接', duration: 6000 });
  } else {
    ElMessage.success(`已选用 ${p.name}，记得填 Key 并保存`);
  }
}
/** 用已保存的 Key 向网关查询可用模型名（Aiporto 的模型名通常与厂商官方名相同）。 */
async function loadModels() {
  modelsLoading.value = true;
  modelMsg.value = '正在从 Aiporto 网关拉取可用模型…'; modelMsgType.value = '';
  try {
    if (global.value.apiKey) await saveAll();
    const data: any = await api.aiModels({ which: 'global', baseUrl: global.value.baseUrl, apiKey: global.value.apiKey || undefined });
    availableModels.value = Array.isArray(data?.models) ? data.models : [];
    if (availableModels.value.length) {
      modelMsg.value = `✅ 已获取 ${availableModels.value.length} 个可用模型：${availableModels.value.slice(0, 8).join('、')}${availableModels.value.length > 8 ? ' …' : ''}。选一个后点「保存配置」。详情也可看「可用模型」页。`;
      modelMsgType.value = 'ok';
    } else {
      modelMsg.value = `⚠️ ${data?.hint || '网关未返回可用模型'}。也可直接到「模型配置」页一键复制模型名粘贴。`;
      modelMsgType.value = 'warn';
    }
  } catch (e: any) {
    modelMsg.value = `❌ ${e?.message || '拉取模型列表失败'}。请检查 Key 是否正确、套餐是否生效；或到「模型配置」页一键复制模型名。`;
    modelMsgType.value = 'err';
  }
  finally { modelsLoading.value = false; }
}
async function saveAll() {
  if (!canEditGlobal.value) return ElMessage.warning('仅总管理员可修改全局配置');
  saving.value = true;
  try {
    await api.saveAiGlobal({ provider: global.value.provider, baseUrl: global.value.baseUrl, model: global.value.model, temperature: global.value.temperature, apiKey: global.value.apiKey });
    global.value.apiKey = '';
    keyStale.value = false;
    ElMessage.success('全局配置已保存');
    await load();
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function savePersonal() {
  try {
    const submitted = personal.value.apiKey?.trim();
    await api.saveAiPersonal({ apiKey: personal.value.apiKey });
    personal.value.apiKey = '';
    ElMessage.success(submitted ? '个人 Key 已更新' : '个人 Key 已清空，现改用全局 Key');
    await load();
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
}
/** 清空个人 Key，让全局配置生效（个人 Key 优先级更高，旧的失效 Key 会顶住全局）。 */
async function clearPersonal() {
  try {
    await api.saveAiPersonal({ apiKey: '' });
    personal.value.apiKey = '';
    ElMessage.success('个人 Key 已清空，AI 助手现在走全局 Key');
    await load();
  } catch (e: any) { ElMessage.error(e.message || '清空失败'); }
}
async function saveScene(s: any) {
  // 只提交模型/温度/状态，不回传 systemPrompt：否则改一次模型绑定就会把页面上的旧提示词写回库，
  // 把对账对话里追加的规则冲掉（后端 body.systemPrompt 缺省时保持库里原值）。
  try {
    await api.updateAiScene(s.code, { model: s.model, temperature: s.temperature, enabled: s.enabled });
    ElMessage.success(`${s.name} 已保存`);
    try {
      const data = await api.aiConfig();
      const remote = (data.scenes || []).find((x: any) => x.code === skillScene.value)?.systemPrompt || '';
      const cur = scenes.value.find((x) => x.code === skillScene.value);
      if (cur) cur.systemPrompt = remote;
    } catch { /* 同步失败不影响本次保存 */ }
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
}
async function test(which: 'global' | 'personal') {
  if (which === 'global' && isAiporto.value && !global.value.model?.trim()) {
    ElMessage.warning('请先点「拉取可用模型」选择 Aiporto 模型名并保存配置');
    return;
  }
  if (which === 'global') testing.value = true; else testingPersonal.value = true;
  try {
    // 若本次输入了新 Key，先保存再测试
    if (which === 'global' && global.value.apiKey) await saveAll();
    if (which === 'personal' && personal.value.apiKey) await savePersonal();
    const data = await api.testAi(which);
    const suffix = data?.hint ? ` · ${data.hint}` : '';
    ElMessage.success({ message: `连接成功 · ${data.provider || ''} ${data.model || ''}${suffix}`, duration: data?.hint ? 8000 : 3000 });
  } catch (e: any) { ElMessage.error(e.message || '连接失败'); }
  finally { testing.value = false; testingPersonal.value = false; }
}
</script>
<style scoped>
.aiporto-guide { background:#F0FAF8; border:1px solid #BFE8E1; border-radius:10px; padding:12px 14px; margin-bottom:12px; }
.ag-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; font-size:13px; color:var(--ink); }
.ag-head span { font-size:12px; color:var(--ink2); }
.ag-links { display:flex; flex-wrap:wrap; gap:8px; margin:10px 0; }
.ag-links a, .provider-link { color:#0B8E78; font-size:12px; text-decoration:none; border:1px solid #BFE8E1; background:#fff; border-radius:6px; padding:4px 9px; }
.ag-links a:hover, .provider-link:hover { color:#fff; background:#0B8E78; }
.effective-key { background:#F0FAF8; border:1px solid #BFE8E1; border-radius:8px; padding:10px 12px; margin-bottom:12px; font-size:12px; color:var(--ink2); display:flex; flex-direction:column; gap:4px; }
.effective-key b { color:var(--ink); font-size:12px; }
.effective-key code { font-family:monospace; color:#0E8F79; }
.effective-key.warn { background:#FFF6E8; border-color:#F0D8A8; }
.effective-key.warn b { color:#A86400; }
.effective-key.warn code { color:#A86400; }
.ag-model { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:12px; color:var(--ink2); }
.ag-tip { margin-top:10px; padding:8px 10px; border-radius:6px; font-size:12px; line-height:1.7; background:#F4F7F6; color:var(--ink2); }
.ag-tip.ok { background:#EBF7F1; color:#0B7A55; }
.ag-tip.warn { background:#FFF7E6; color:#A86A00; }
.ag-tip.err { background:#FEF0F0; color:#B42318; }
</style>
