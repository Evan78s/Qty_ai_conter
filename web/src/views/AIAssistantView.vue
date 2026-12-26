<template>
  <div class="assistant-page">
    <div class="page-head">
      <div>
        <div class="page-title">AI 助手</div>
        <div class="page-desc">每个账号独立保存对话 · 连续对话带最近约 10 轮上下文 · 数据存服务器，多端一致 · 保留最近 15 天，过期自动清除</div>
      </div>
      <div class="head-actions">
        <el-button v-if="currentId && messages.length" @click="copyAll">
          <el-icon><DocumentCopy /></el-icon>复制全文
        </el-button>
        <el-button v-if="currentId && messages.length" @click="exportConversation">
          <el-icon><Download /></el-icon>导出对话
        </el-button>
        <el-button type="primary" @click="newConversation">
          <el-icon><Plus /></el-icon>新建会话
        </el-button>
      </div>
    </div>

    <div class="assistant-wrap">
      <!-- 左侧：会话列表 -->
      <aside class="conv-panel">
        <div class="conv-panel-head">
          <div class="conv-head-title">历史会话（{{ conversations.length }}）</div>
          <el-input v-model="search" size="small" clearable placeholder="搜索会话标题" class="conv-search" />
        </div>
        <div class="conv-list">
          <div v-if="!conversations.length" class="conv-empty">还没有会话<br />点「新建会话」开始</div>
          <div v-else-if="!filteredConversations.length" class="conv-empty">没有匹配的会话</div>
          <div
            v-for="c in filteredConversations"
            :key="c.id"
            class="conv-item"
            :class="{ active: c.id === currentId }"
            @click="openConversation(c.id)"
          >
            <div class="conv-item-main">
              <div class="conv-title">{{ c.title }}</div>
              <div class="conv-meta">{{ formatTime(c.updatedAt) }}</div>
            </div>
            <div class="conv-actions" @click.stop>
              <button class="icon-btn" title="重命名" @click="renameConversation(c)">✎</button>
              <button class="icon-btn danger" title="删除" @click="removeConversation(c)">×</button>
            </div>
          </div>
        </div>
      </aside>

      <!-- 右侧：对话区 -->
      <section class="chat-panel">
        <div class="chat-panel-head">
          <div>
            <div class="chat-panel-title">{{ currentTitle || '新的对话' }}</div>
            <div class="chat-panel-sub">可上传图片让 AI 解读 · 密钥由后端代理，不暴露到浏览器</div>
          </div>
          <span v-if="currentModel" class="model-tag">{{ currentModel }}</span>
        </div>

        <div
          ref="bodyRef"
          class="chat-body"
          :class="{ dragging: dragging }"
          @dragenter.prevent="onDragEnter"
          @dragover.prevent="onDragOver"
          @dragleave.prevent="onDragLeave"
          @drop.prevent="onDrop"
        >
          <div v-if="!messages.length && !sending" class="chat-empty">
            <div class="empty-icon">✦</div>
            <div class="empty-title">有什么可以帮你？</div>
            <div class="empty-desc">写文案、想选题、改回复直接问；也能上传或拖入图片让 AI 解读。（需支持视觉的模型）</div>
            <div class="empty-desc" style="margin-top:6px">🤖 已开启自动技能路由：安装完 Skill 后，系统会按你发的内容自动选用对应技能，回复上会标出「✨ 技能名」；无关闲聊仍用通用助手回答。</div>
            <div class="empty-desc" style="margin-top:6px">🛠 可以直接用一句话让助手改自己的 Skill：如「装一个叫节气海报文案的 Skill，用来…」「把小红书图文生成里的 300~500 字改成 500~800 字」「停用飞书报告助手」。可连续安装多个，改完立即生效。</div>
            <div class="quick-list">
              <button v-for="q in quickPrompts" :key="q" class="quick" @click="input = q">{{ q }}</button>
            </div>
          </div>

          <div v-for="m in messages" :key="m.id || m.createdAt" class="msg" :class="m.role">
            <div class="avatar">{{ m.role === 'user' ? '我' : m.role === 'error' ? '!' : 'AI' }}</div>
            <div class="bubble">
              <div class="msg-head">
                <span class="role">{{ m.role === 'user' ? '你' : m.role === 'error' ? '提示' : 'AI 助手' }}<span v-if="m.skill" class="msg-skill" :title="'本次自动选用的 Skill（'+m.skill+'）'">✨ {{ m.skill }}</span><span v-if="m.kb" class="msg-skill" title="本次回答参考了管理员统一绑定的飞书知识库">📚 {{ m.kb }}</span></span>
                <button class="copy-one" title="复制这条" @click="copyText(m.content)">复制</button>
              </div>
              <div v-if="m.images && m.images.length" class="msg-images">
                <el-image v-for="(img, ii) in m.images" :key="ii" :src="img" :preview-src-list="m.images" fit="cover" class="msg-img" />
              </div>
              <AiMedia :media="m.media" />
              <div v-if="m.content" class="content">{{ m.content }}</div>
            </div>
          </div>
          <div v-if="sending" class="msg assistant">
            <div class="avatar">AI</div>
            <div class="bubble"><div class="typing">正在思考…</div></div>
          </div>
          <div v-if="dragging" class="drop-mask">松开即可上传图片</div>
        </div>

        <div v-if="pendingImages.length" class="img-preview">
          <div v-for="(im, idx) in pendingImages" :key="idx" class="img-thumb">
            <img :src="im.url" :alt="im.name" />
            <span class="img-remove" title="移除" @click="removeImage(idx)">×</span>
          </div>
          <span class="img-note">{{ pendingImages.length }} 张图片待发送（最多 9 张）</span>
        </div>

        <div class="chat-input" :class="{ dragging: dragging }" @dragenter.prevent="onDragEnter" @dragover.prevent="onDragOver" @dragleave.prevent="onDragLeave" @drop.prevent="onDrop">
          <el-input
            v-model="input"
            type="textarea"
            :rows="2"
            :disabled="sending"
            resize="none"
            placeholder="输入问题，或拖入图片让 AI 解读（Enter 发送，Shift + Enter 换行）"
            @keydown.enter.exact.prevent="send"
          />
          <div class="input-actions">
            <input ref="fileInput" type="file" multiple accept="image/*" style="display:none" @change="onFiles" />
            <el-button size="small" :disabled="sending" @click="fileInput?.click()">上传图片</el-button>
            <span class="tip" title="AI 助手会带着本会话最近约 10 轮历史回答；更早内容会压缩成要点。同一会话内锁定首次自动选中的技能，角色与输出格式不会每轮换。">🧠 上下文 {{ historyRounds }} 轮<span v-if="convSkill"> · 技能 {{ convSkill }}</span></span>
            <el-switch v-model="useKb" size="small" inline-prompt active-text="知识库" inactive-text="不查库"
              title="开启后按本轮提示检索管理员统一绑定的飞书知识库，并只把命中内容作为参考" />
            <el-button size="small" type="primary" :loading="sending" :disabled="!input.trim() && !pendingImages.length" @click="send">发送</el-button>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Plus, DocumentCopy, Download } from '@element-plus/icons-vue';
import { api } from '../api';
import { useAppStore } from '../stores/app';
// v2.8.82：会话保留 15 天，与后端 AI_CONV_RETENTION_DAYS 一致
import AiMedia from '../components/AiMedia.vue';
import { looksLikeSkillCommand } from '../utils/skill-command';

interface Conv { id: string; title: string; model: string; createdAt: number; updatedAt: number }
interface Msg { id?: string; role: 'user' | 'assistant' | 'error'; content: string; model?: string; createdAt?: number; images?: string[]; skill?: string; kb?: string; media?: any[] }
interface PendingImage { url: string; name: string }

const app = useAppStore();
const SYSTEM = '你是养生馆连锁品牌的运营助手，输出专业、简洁、可直接使用的中文内容。';
const quickPrompts = ['帮我写一条小红书种草笔记', '给我 5 个本周选题', '给这条评论写 3 条回复'];

const conversations = ref<Conv[]>([]);
const currentId = ref('');
const messages = ref<Msg[]>([]);
const input = ref('');
const search = ref('');
const sending = ref(false);
/** 是否按本轮提示检索调用管理员统一绑定的飞书知识库（默认开，用户可临时关掉）。 */
const useKb = ref(true);
const bodyRef = ref<HTMLElement | null>(null);
// 图片：待发送的 dataURL + 拖放高亮（与对账 Agent 一致）
const pendingImages = ref<PendingImage[]>([]);
const fileInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
const dragDepth = ref(0);

const currentTitle = computed(() => conversations.value.find((c) => c.id === currentId.value)?.title || '');
const currentModel = computed(() => messages.value.slice().reverse().find((m) => m.model)?.model || '');
/** v2.8.86：本会话已进行的轮数（可见的上下文记忆状态）。 */
const historyRounds = computed(() => messages.value.filter((m) => m.role === 'user').length);
/** 会话内锁定的自动技能：首轮选定后回传给后端，避免每轮按最后一句重选导致角色跳变。 */
const convSkill = ref('');
const filteredConversations = computed(() => {
  const kw = search.value.trim().toLowerCase();
  return kw ? conversations.value.filter((c) => c.title.toLowerCase().includes(kw)) : conversations.value;
});

function scrollBottom() {
  nextTick(() => { if (bodyRef.value) bodyRef.value.scrollTop = bodyRef.value.scrollHeight; });
}
function formatTime(ms: number) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === now.toDateString()
    ? `今天 ${hm}`
    : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

// 记住「上次打开的会话」（只存会话 ID，消息正文仍读后端，按用户隔离不串号）
const lastConvKey = computed(() => `assistant:lastConv:${app.user?.id || 'anon'}`);

async function loadConversations() {
  try {
    const data = await api.aiConversations();
    conversations.value = Array.isArray(data) ? data : [];
  } catch (e: any) { ElMessage.error(e?.message || '加载会话失败'); }
}

async function newConversation() {
  currentId.value = '';
  localStorage.removeItem(lastConvKey.value);
  messages.value = [];
  convSkill.value = ''; // 新会话重新自动选技能
  scrollBottom();
}

async function openConversation(id: string) {
  if (!id || id === currentId.value) return;
  currentId.value = id;
  localStorage.setItem(lastConvKey.value, id);
  messages.value = [];
  convSkill.value = ''; // 历史会话不沿用旧锁定，下一轮重新路由一次后再锁定
  try {
    const data = await api.aiMessages(id);
    messages.value = Array.isArray(data) ? data : [];
    scrollBottom();
  } catch (e: any) { ElMessage.error(e?.message || '加载对话失败'); }
}

async function renameConversation(c: Conv) {
  let title: string;
  try {
    const res = await ElMessageBox.prompt('给会话起个名字', '重命名', {
      inputValue: c.title, confirmButtonText: '保存', cancelButtonText: '取消',
    });
    title = res.value.trim();
  } catch { return; }
  if (!title) return;
  try {
    await api.aiConversationRename(c.id, title);
    c.title = title;
    ElMessage.success('已重命名');
  } catch (e: any) { ElMessage.error(e?.message || '重命名失败'); }
}

/** 复制到剪贴板：优先 Clipboard API，非安全上下文回退到 textarea + execCommand。 */
async function copyText(text: string) {
  if (!text) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    ElMessage.success('已复制');
  } catch { ElMessage.warning('复制失败，请手动选择文本'); }
}

/** 复制整段对话为纯文本。 */
async function copyAll() {
  const text = messages.value.map((m) => {
    const who = m.role === 'user' ? '你' : m.role === 'error' ? '提示' : 'AI 助手';
    return `${who}：${m.content}`;
  }).join('\n\n');
  await copyText(text);
}

/** 导出当前会话为 .txt 文件下载。 */
function exportConversation() {
  const title = currentTitle.value || 'AI助手对话';
  const lines = [
    `${title}`,
    `导出时间：${new Date().toLocaleString('zh-CN')}`,
    `模型：${currentModel.value || '系统全局默认模型'}`,
    '----------------------------------------',
    ...messages.value.flatMap((m) => {
      const who = m.role === 'user' ? '你' : m.role === 'error' ? '提示' : 'AI 助手';
      return [`【${who}】`, m.content, ''];
    }),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40)}_${new Date().toISOString().slice(0, 10)}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  ElMessage.success('已导出');
}

async function removeConversation(c: Conv) {
  try {
    await ElMessageBox.confirm(`删除会话「${c.title}」及其全部对话？删除后无法恢复。`, '删除会话', { type: 'warning' });
  } catch { return; }
  try {
    await api.aiConversationDelete(c.id);
    conversations.value = conversations.value.filter((x) => x.id !== c.id);
    if (currentId.value === c.id) { currentId.value = ''; messages.value = []; localStorage.removeItem(lastConvKey.value); }
    ElMessage.success('已删除');
  } catch (e: any) { ElMessage.error(e?.message || '删除失败'); }
}

/* ---------- 图片：多选 / 拖拽 / 压缩为 dataURL ---------- */
function compressImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        const maxSide = 1280; // 长边压到 1280，兼顾识别清晰度与请求体大小
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('浏览器不支持图片处理')); return; }
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}
async function addFiles(files: FileList | File[]) {
  let count = 0;
  for (const f of Array.from(files || [])) {
    if (!f.type.startsWith('image/')) { ElMessage.warning(`${f.name}：仅支持图片`); continue; }
    if (pendingImages.value.length >= 9) { ElMessage.warning('最多上传 9 张图片'); break; }
    try {
      pendingImages.value.push({ url: await compressImage(f), name: f.name });
      count++;
    } catch (e: any) { ElMessage.warning(`${f.name}：${e?.message || '读取失败'}`); }
  }
  if (count) ElMessage.success(`已附加 ${count} 张图片，可继续输入说明后发送`);
}
async function onFiles(e: Event) {
  await addFiles((e.target as HTMLInputElement).files || []);
  (e.target as HTMLInputElement).value = '';
}
function removeImage(idx: number) { pendingImages.value.splice(idx, 1); }
function onDragEnter() { dragDepth.value++; dragging.value = true; }
function onDragOver() { dragging.value = true; }
function onDragLeave() { dragDepth.value = Math.max(0, dragDepth.value - 1); if (!dragDepth.value) dragging.value = false; }
async function onDrop(e: DragEvent) {
  dragDepth.value = 0; dragging.value = false;
  await addFiles(e.dataTransfer?.files || []);
}

// 整段输入就是一个本机图片路径时拦下来：AI 读不到本地文件，避免白花钱
function looksLikeImagePath(s: string): boolean {
  const t = (s || '').trim();
  return /^([a-zA-Z]:\\|\/).*\.(jpe?g|png|gif|webp|bmp|heic|tiff?)$/i.test(t);
}
/** 粗筛 Skill 管理指令：命中才多一次解析调用，普通创作/问答不受影响。后端仍会二次确认（op=none 即按普通对话）。 */
async function send() {
  const text = input.value.trim();
  const images = pendingImages.value.map((x) => x.url);
  if ((!text && !images.length) || sending.value) return;
  if (looksLikeImagePath(text) && !images.length) {
    ElMessage.warning('这是一张图片的本机路径，AI 读不到本地文件。请点「上传图片」按钮选图，或把图片直接拖进对话框');
    return;
  }
  input.value = '';

  const userText = text || '[图片] 请识别图中的内容';
  // 没有当前会话时，用首条用户消息建会话并自动命名。
  if (!currentId.value) {
    try {
      const title = userText.replace(/\s+/g, ' ').slice(0, 18) || '新对话';
      const created = await api.aiConversationCreate({ title, firstMessage: userText });
      currentId.value = created.id;
      localStorage.setItem(lastConvKey.value, created.id);
      messages.value = [{ role: 'user', content: userText, images: images.length ? [...images] : undefined }];
      await loadConversations();
    } catch (e: any) {
      input.value = text;
      ElMessage.error(e?.message || '新建会话失败');
      return;
    }
  } else {
    messages.value.push({ role: 'user', content: userText, images: images.length ? [...images] : undefined });
  }

  const convId = currentId.value;
  sending.value = true;
  scrollBottom();
  const history = messages.value
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

  let reply: Msg | null = null;
  // 对话式 Skill 指令（v2.8.85 严格档）：必须明确说「写进 / 更新到 skill / 技能 / 提示词」。
  // AI 助手页是写文案、问问题用的，普通创作请求一律走下面的正常对话，绝不拦下来写进提示词。
  if (looksLikeSkillCommand(userText, 'assistant') && !images.length) {
    let cmd: any = null;
    let cmdErr = '';
    try { cmd = await api.agentSkillCommand({ text: userText, scene: 'assistant' }); }
    catch (e: any) { cmdErr = e?.message || 'Skill 指令处理失败'; }
    if (cmd?.handled) reply = { role: 'assistant', content: `🛠 ${cmd.message}`, skill: cmd?.skill?.name || '' };
    else reply = { role: 'error', content: `⚠️ 这条指令没有写入 Skill 提示词（${cmdErr || String(cmd?.reason || '未被识别为有效的规则更新')}）：AI 只会在本轮会话里照做，后台「AI 模型与密钥 → Agent Skill 提示词」不会变。请换更明确的说法，例如「把……规则追加到助手 skill 里」。` };
  }
  if (!reply) {
    try {
      // 后端默认个人 Key 优先（没配才回退全局），不传 preferGlobal 才会走个人 Key
      // 传 scene=assistant：让「AI 模型与密钥 → 场景模型绑定」里给 AI 助手单独指定的模型生效
      const data = await api.aiChat({ messages: history, system: SYSTEM, images, scene: 'assistant', useKnowledge: useKb.value, skillName: convSkill.value });
      const media = Array.isArray(data?.media) ? data.media : [];
      const k = data?.knowledge || {};
      // 锁定本会话首轮自动选中的技能；之后每轮沿用，不因追问「再改一下」而换角色设定。
      const usedSkill = String(data?.skill?.name || '');
      if (usedSkill) convSkill.value = usedSkill;
      reply = { role: 'assistant', content: data?.content || (media.length ? '' : '（模型未返回内容）'), model: data?.model || '', skill: data?.skill?.name || '',
        kb: k.matched ? `知识库命中 ${k.matched} 条` : (k.tables?.length ? `知识库 ${k.tables.length} 表 · 未命中` : ''), media };
      pendingImages.value = []; // 发送成功才清图，失败时保留方便重试
    } catch (e: any) {
      reply = { role: 'error', content: `⚠️ ${e?.message || '请求失败'}` };
    }
  } else { pendingImages.value = []; }
  messages.value.push(reply);
  scrollBottom();

  // 落库：把模型回复（含错误提示）追加到当前会话。
  try {
    await api.aiMessagesAppend(convId, [{
      role: reply.role === 'error' ? 'error' : 'assistant',
      content: reply.content,
      model: reply.model || '',
      media: reply.media || [],
    }]);
    await loadConversations();
  } catch (e: any) { ElMessage.warning(e?.message || '回复已显示，但保存失败'); }
  finally { sending.value = false; scrollBottom(); }
}

onMounted(async () => {
  await loadConversations();
  // v2.8.82 起：15 天内重新进页面恢复刚才那条会话与历史对话（不再隔天就空白）；
  // 15 天前的会话由后端自动清除，列表里也不会再有。
  const last = localStorage.getItem(lastConvKey.value);
  const lastConv = last ? conversations.value.find((c) => c.id === last) : null;
  // 与后端保留策略一致：按 updatedAt（最后一条消息时间）算 15 天，不用 createdAt。
  if (lastConv && Date.now() - (lastConv.updatedAt || lastConv.createdAt || 0) < 15 * 24 * 3600 * 1000) await openConversation(lastConv.id);
  else await newConversation();
});
</script>

<style scoped>
/* 填满内容区（父级 .content 已是内部滚动的固定视口高），不再自己算 100vh，避免画框超出窗口 */
.assistant-page { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.page-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 14px; }
.page-title { font-size: 20px; font-weight: 700; color: var(--ink); }
.page-desc { font-size: 12px; color: var(--ink2); margin-top: 4px; }
.head-actions { display: flex; gap: 8px; flex-shrink: 0; }
.assistant-wrap { display: flex; gap: 14px; flex: 1; min-height: 0; }

.conv-panel { width: 250px; flex: 0 0 250px; border: 1px solid var(--line2); border-radius: 10px; background: #fff; display: flex; flex-direction: column; overflow: hidden; }
.conv-panel-head { padding: 10px 12px; border-bottom: 1px solid var(--line2); }
.conv-head-title { font-size: 13px; font-weight: 700; color: var(--ink); margin-bottom: 8px; }
.conv-search { width: 100%; }
.conv-list { flex: 1; overflow-y: auto; padding: 6px; }
.conv-empty { text-align: center; color: var(--ink2); font-size: 12px; line-height: 1.8; padding: 30px 10px; }
.conv-item { display: flex; align-items: center; gap: 6px; padding: 9px 10px; border-radius: 8px; cursor: pointer; margin-bottom: 2px; }
.conv-item:hover { background: var(--green-l); }
.conv-item.active { background: var(--green-l); outline: 1px solid var(--green-d); }
.conv-item-main { flex: 1; min-width: 0; }
.conv-title { font-size: 13px; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.conv-meta { font-size: 11px; color: var(--ink2); margin-top: 3px; }
.conv-actions { display: flex; gap: 2px; opacity: 0; }
.conv-item:hover .conv-actions, .conv-item.active .conv-actions { opacity: 1; }
.icon-btn { border: none; background: transparent; color: var(--ink2); font-size: 15px; cursor: pointer; padding: 2px 5px; border-radius: 5px; }
.icon-btn:hover { background: #fff; color: var(--green-d); }
.icon-btn.danger:hover { color: #c0392b; }

.chat-panel { flex: 1; min-width: 0; border: 1px solid var(--line2); border-radius: 10px; background: #fff; display: flex; flex-direction: column; overflow: hidden; }
.chat-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 13px 16px; border-bottom: 1px solid var(--line2); }
.chat-panel-title { font-size: 15px; font-weight: 700; color: var(--ink); }
.chat-panel-sub { font-size: 11px; color: var(--ink2); margin-top: 3px; }
.model-tag { font-size: 11px; padding: 4px 10px; border-radius: 20px; color: var(--green-d); background: var(--green-l); white-space: nowrap; }
.chat-body { flex: 1; overflow-y: auto; padding: 14px 18px; }
.chat-empty { text-align: center; padding: 60px 12px; color: var(--ink2); }
.empty-icon { font-size: 40px; color: var(--green-d); }
.empty-title { font-size: 16px; font-weight: 700; color: var(--ink); margin-top: 8px; }
.empty-desc { font-size: 13px; margin-top: 4px; }
.quick-list { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 22px; }
.quick { border: 1px solid var(--line2); background: transparent; color: var(--ink2); border-radius: 18px; padding: 7px 13px; font-size: 12px; cursor: pointer; }
.quick:hover { border-color: var(--green-d); color: var(--green-d); }
.msg { display: flex; gap: 10px; margin: 12px 0; align-items: flex-start; }
.msg.user { flex-direction: row-reverse; }
.avatar { width: 30px; height: 30px; flex: 0 0 30px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; color: #fff; background: var(--green-d); }
.msg.user .avatar { background: #8a94a6; }
.msg.error .avatar { background: #c0392b; }
.bubble { max-width: 78%; background: var(--green-l); border: 1px solid var(--line2); border-radius: 10px; padding: 9px 12px; }
.msg.user .bubble { background: #f2f4f7; }
.msg-images { display: flex; gap: 6px; flex-wrap: wrap; margin: 4px 0 8px; }
.msg-img { width: 88px; height: 88px; border-radius: 6px; border: 1px solid var(--line2); cursor: zoom-in; }
.msg.error .bubble { background: #fdf0ee; border-color: #f0c8c2; }
.msg-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
.role { font-size: 11px; color: var(--ink2); }
.msg-skill { display:inline-block; margin-left:8px; padding:1px 6px; border-radius:4px; background:var(--green-l); color:var(--green-d); font-size:10.5px; font-weight:600; }
.copy-one { border: none; background: transparent; color: var(--ink2); font-size: 11px; cursor: pointer; padding: 1px 4px; border-radius: 4px; opacity: 0; }
.msg:hover .copy-one { opacity: 1; }
.copy-one:hover { background: #fff; color: var(--green-d); }
.content { font-size: 13px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; color: var(--ink); }
.typing { font-size: 13px; color: var(--ink2); }
.chat-input { border-top: 1px solid var(--line2); padding: 12px 16px; }
.input-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.tip { margin-right: auto; font-size: 11px; color: var(--ink2); }
/* 图片：拖拽提示 / 缩略图预览 */
.chat-body.dragging { outline: 2px dashed var(--green-d); outline-offset: -4px; background: var(--green-l); }
.chat-input.dragging { outline: 2px dashed var(--green-d); outline-offset: -4px; background: var(--green-l); }
.drop-mask { position: sticky; bottom: 0; text-align: center; font-size: 13px; color: var(--green-d); font-weight: 700; background: var(--green-l); border: 1px dashed var(--green-d); border-radius: 8px; padding: 10px; margin-top: 8px; pointer-events: none; }
.img-preview { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 16px 0; }
.img-thumb { position: relative; width: 52px; height: 52px; border-radius: 6px; border: 1px solid var(--line2); }
.img-thumb img { width: 100%; height: 100%; object-fit: cover; border-radius: 6px; display: block; }
.img-remove { position: absolute; top: -6px; right: -6px; width: 18px; height: 18px; line-height: 16px; text-align: center; border-radius: 50%; background: #c45656; color: #fff; font-size: 13px; cursor: pointer; }
.img-note { font-size: 11px; color: var(--ink2); }

/* iPad：收窄会话列表，保持左右分栏 */
@media (max-width: 1024px) {
  .conv-panel { width: 210px; flex-basis: 210px; }
}
/* 手机：上下布局，会话列表折叠成横条，对话区占满剩余高度 */
@media (max-width: 768px) {
  .page-head { align-items: flex-start; flex-direction: column; gap: 10px; }
  .head-actions { flex-wrap: wrap; }
  .assistant-wrap { flex-direction: column; gap: 10px; }
  .conv-panel { width: 100%; flex: 0 0 auto; max-height: 132px; }
  .conv-panel-head { padding: 8px 10px; }
  .conv-head-title { margin-bottom: 5px; }
  .conv-list { display: flex; gap: 6px; overflow-x: auto; overflow-y: hidden; padding: 6px; }
  .conv-item { flex: 0 0 auto; min-width: 130px; max-width: 180px; }
  .conv-empty { width: 100%; padding: 18px 10px; }
  .chat-panel { flex: 1; min-height: 0; }
  .chat-body { height: auto; flex: 1; }
  .bubble { max-width: 86%; }
  .chat-input { padding: 10px 12px; }
  .copy-one, .conv-actions { opacity: 1; }
}
</style>
