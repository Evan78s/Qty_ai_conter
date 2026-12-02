<template>
  <div class="assistant-page">
    <div class="page-head">
      <div>
        <div class="page-title">AI 助手</div>
        <div class="page-desc">每个账号独立保存对话 · 新建会话、随时回看历史 · 数据存服务器，多端一致</div>
      </div>
      <el-button type="primary" @click="newConversation">
        <el-icon><Plus /></el-icon>新建会话
      </el-button>
    </div>

    <div class="assistant-wrap">
      <!-- 左侧：会话列表 -->
      <aside class="conv-panel">
        <div class="conv-panel-head">历史会话（{{ conversations.length }}）</div>
        <div class="conv-list">
          <div v-if="!conversations.length" class="conv-empty">还没有会话<br />点「新建会话」开始</div>
          <div
            v-for="c in conversations"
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
            <div class="chat-panel-sub">接入系统全局默认模型 · 密钥由后端代理，不暴露到浏览器</div>
          </div>
          <span v-if="currentModel" class="model-tag">{{ currentModel }}</span>
        </div>

        <div ref="bodyRef" class="chat-body">
          <div v-if="!messages.length && !sending" class="chat-empty">
            <div class="empty-icon">✦</div>
            <div class="empty-title">有什么可以帮你？</div>
            <div class="empty-desc">写文案、想选题、改回复，直接问就行。</div>
            <div class="quick-list">
              <button v-for="q in quickPrompts" :key="q" class="quick" @click="input = q">{{ q }}</button>
            </div>
          </div>

          <div v-for="m in messages" :key="m.id || m.createdAt" class="msg" :class="m.role">
            <div class="avatar">{{ m.role === 'user' ? '我' : m.role === 'error' ? '!' : 'AI' }}</div>
            <div class="bubble">
              <div class="role">{{ m.role === 'user' ? '你' : m.role === 'error' ? '提示' : 'AI 助手' }}</div>
              <div class="content">{{ m.content }}</div>
            </div>
          </div>
          <div v-if="sending" class="msg assistant">
            <div class="avatar">AI</div>
            <div class="bubble"><div class="typing">正在思考…</div></div>
          </div>
        </div>

        <div class="chat-input">
          <el-input
            v-model="input"
            type="textarea"
            :rows="2"
            :disabled="sending"
            resize="none"
            placeholder="输入你的问题，Enter 发送，Shift + Enter 换行"
            @keydown.enter.exact.prevent="send"
          />
          <div class="input-actions">
            <span class="tip">对话自动保存到你的账号</span>
            <el-button size="small" type="primary" :loading="sending" :disabled="!input.trim()" @click="send">发送</el-button>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Plus } from '@element-plus/icons-vue';
import { api } from '../api';

interface Conv { id: string; title: string; model: string; createdAt: number; updatedAt: number }
interface Msg { id?: string; role: 'user' | 'assistant' | 'error'; content: string; model?: string; createdAt?: number }

const SYSTEM = '你是养生馆连锁品牌的运营助手，输出专业、简洁、可直接使用的中文内容。';
const quickPrompts = ['帮我写一条小红书种草笔记', '给我 5 个本周选题', '给这条评论写 3 条回复'];

const conversations = ref<Conv[]>([]);
const currentId = ref('');
const messages = ref<Msg[]>([]);
const input = ref('');
const sending = ref(false);
const bodyRef = ref<HTMLElement | null>(null);

const currentTitle = computed(() => conversations.value.find((c) => c.id === currentId.value)?.title || '');
const currentModel = computed(() => messages.value.slice().reverse().find((m) => m.model)?.model || '');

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

async function loadConversations() {
  try {
    const data = await api.aiConversations();
    conversations.value = Array.isArray(data) ? data : [];
  } catch (e: any) { ElMessage.error(e?.message || '加载会话失败'); }
}

async function newConversation() {
  currentId.value = '';
  messages.value = [];
  scrollBottom();
}

async function openConversation(id: string) {
  if (id === currentId.value) return;
  currentId.value = id;
  messages.value = [];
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

async function removeConversation(c: Conv) {
  try {
    await ElMessageBox.confirm(`删除会话「${c.title}」及其全部对话？删除后无法恢复。`, '删除会话', { type: 'warning' });
  } catch { return; }
  try {
    await api.aiConversationDelete(c.id);
    conversations.value = conversations.value.filter((x) => x.id !== c.id);
    if (currentId.value === c.id) { currentId.value = ''; messages.value = []; }
    ElMessage.success('已删除');
  } catch (e: any) { ElMessage.error(e?.message || '删除失败'); }
}

async function send() {
  const text = input.value.trim();
  if (!text || sending.value) return;
  input.value = '';

  // 没有当前会话时，用首条用户消息建会话并自动命名。
  if (!currentId.value) {
    try {
      const title = text.replace(/\s+/g, ' ').slice(0, 18) || '新对话';
      const created = await api.aiConversationCreate({ title, firstMessage: text });
      currentId.value = created.id;
      messages.value = [{ role: 'user', content: text }];
      await loadConversations();
      await openConversation(currentId.value);
    } catch (e: any) {
      input.value = text;
      ElMessage.error(e?.message || '新建会话失败');
      return;
    }
  } else {
    messages.value.push({ role: 'user', content: text });
  }

  const convId = currentId.value;
  sending.value = true;
  scrollBottom();
  const history = messages.value
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

  let reply: Msg;
  try {
    const data = await api.aiChat({ messages: history, system: SYSTEM, preferGlobal: true });
    reply = { role: 'assistant', content: data?.content || '（模型未返回内容）', model: data?.model || '' };
  } catch (e: any) {
    reply = { role: 'error', content: `⚠️ ${e?.message || '请求失败'}` };
  }
  messages.value.push(reply);
  scrollBottom();

  // 落库：把模型回复（含错误提示）追加到当前会话。
  try {
    await api.aiMessagesAppend(convId, [{
      role: reply.role === 'error' ? 'error' : 'assistant',
      content: reply.content,
      model: reply.model || '',
    }]);
    await loadConversations();
  } catch (e: any) { ElMessage.warning(e?.message || '回复已显示，但保存失败'); }
  finally { sending.value = false; scrollBottom(); }
}

onMounted(loadConversations);
</script>

<style scoped>
.assistant-page { display: flex; flex-direction: column; height: calc(100vh - 40px); }
.page-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 14px; }
.page-title { font-size: 20px; font-weight: 700; color: var(--ink); }
.page-desc { font-size: 12px; color: var(--ink2); margin-top: 4px; }
.assistant-wrap { display: flex; gap: 14px; flex: 1; min-height: 0; }

.conv-panel { width: 250px; flex: 0 0 250px; border: 1px solid var(--line2); border-radius: 10px; background: #fff; display: flex; flex-direction: column; overflow: hidden; }
.conv-panel-head { padding: 13px 14px; font-size: 13px; font-weight: 700; color: var(--ink); border-bottom: 1px solid var(--line2); }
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
.msg.error .bubble { background: #fdf0ee; border-color: #f0c8c2; }
.role { font-size: 11px; color: var(--ink2); margin-bottom: 4px; }
.content { font-size: 13px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; color: var(--ink); }
.typing { font-size: 13px; color: var(--ink2); }
.chat-input { border-top: 1px solid var(--line2); padding: 12px 16px; }
.input-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 8px; }
.tip { margin-right: auto; font-size: 11px; color: var(--ink2); }

@media (max-width: 800px) {
  .assistant-page { height: auto; }
  .assistant-wrap { flex-direction: column; }
  .conv-panel { width: 100%; flex: 0 0 auto; max-height: 180px; }
  .chat-body { height: 50vh; }
}
</style>
