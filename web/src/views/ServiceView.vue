<template>
  <div>
    <div class="page-head">
      <div>
        <div class="page-title">AI 客服接待管理</div>
        <div class="page-desc">飞书直读 · FAQ 知识库 / AI回复记录 / 预约表 · 表格、字段与权限由管理员在后台绑定</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <el-tag v-if="offline" type="warning" size="small">离线快照</el-tag>
        <el-button size="small" @click="colDialog = true">列设置</el-button>
        <el-button size="small" type="primary" :loading="loading" @click="reload">刷新</el-button>
      </div>
    </div>
    <div class="mini-note" style="margin-bottom:12px">四个页签与看板直接读飞书，数字全部由系统算；<b>编辑 / 新增按角色授权位开放</b>（超管默认拥有，其它角色由超管在权限矩阵勾 E 位），具体能改哪些字段由管理员在「系统设置 → 门店表格绑定 → AI 客服接待 · 列顺序与可选列」勾「可编辑」决定。字段显示可用「列设置」勾选，勾选结果只存在本机。</div>

    <div class="grid g4">
      <div v-for="k in kpiCards" :key="k.lb" class="card kpi"><div class="top"><span class="lb">{{ k.lb }}</span><span class="ic">🤖</span></div><div class="val num">{{ k.v }}</div><div class="ft"><span class="chip flat">{{ k.ch }}</span>当前统计</div></div>
    </div>

    <div style="margin-top:16px">
      <el-tabs v-model="tab">
        <el-tab-pane label="待人工接待" name="queue" />
        <el-tab-pane label="知识库 FAQ" name="kb" />
        <el-tab-pane label="AI 回复记录" name="replies" />
        <el-tab-pane label="成交记录" name="deals" />
        <el-tab-pane label="飞书推送配置" name="push" />
      </el-tabs>

      <template v-if="tab === 'push'">
        <div class="card" style="margin-top:14px">
          <div class="card-h">
            <h3>飞书推送配置</h3>
            <div style="display:flex;gap:8px;align-items:center">
              <el-tag size="small" :type="pushCfg.mode === 'A' ? 'primary' : 'success'">模式 {{ pushCfg.mode === 'A' ? 'A · 表驱动' : 'B · 群卡片' }}</el-tag>
              <el-button v-if="chatOpenUrl" size="small" @click="openChat">在飞书打开群 ↗</el-button>
            </div>
          </div>
          <div class="card-b">
            <div class="mini-note" style="margin-bottom:10px">飞书不提供把真实群聊窗口嵌进第三方页面的能力，<b>加群链接也不是读群凭证</b>。模式 B 用<b>应用机器人 + 群 chat_id</b> 读取群里<b>机器人发的交互卡片</b>：本系统模板卡片会解析出待接待条目，其它机器人卡片显示标题与内容摘要；统一在<b>仿群聊的卡片窗口</b>里展示（上下滚动、滚到底自动加载、点开看完整内容与原始 JSON）。点右上角「在飞书打开群」一键跳回真实群。模式 A 由系统生成同款卡片经群机器人 Webhook 发送。保存 / 发送需「客服 · 飞书推送配置」E 位，查看需 V 位。</div>
            <el-form label-position="top" style="max-width:640px">
              <el-form-item label="推送模式">
                <el-radio-group v-model="pushForm.mode" :disabled="!canPushEdit">
                  <el-radio-button value="A">模式 A · 表驱动 + Webhook</el-radio-button>
                  <el-radio-button value="B">模式 B · 群卡片窗口（只读）</el-radio-button>
                </el-radio-group>
              </el-form-item>
              <template v-if="pushForm.mode === 'A'">
                <el-form-item label="群机器人 Webhook 地址">
                  <el-input v-model="pushForm.webhookUrl" :disabled="!canPushEdit" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…" />
                </el-form-item>
                <el-form-item :label="`加签密钥（${pushCfg.hasSecret ? '已设置，留空沿用' : '未设置，可选'}）`">
                  <el-input v-model="pushForm.webhookSecret" :disabled="!canPushEdit" type="password" show-password placeholder="群机器人「加签」里的密钥；没开加签留空" />
                  <div v-if="pushCfg.hasSecret && canPushEdit" class="mini-note" style="margin-top:4px">
                    <el-checkbox v-model="pushForm.clearSecret" size="small">清空已保存的加签密钥</el-checkbox>
                  </div>
                </el-form-item>
                <el-form-item label="卡片最多展示条数（1~10）">
                  <el-input-number v-model="pushForm.maxItems" :min="1" :max="10" :disabled="!canPushEdit" size="small" />
                </el-form-item>
              </template>
              <template v-else>
                <el-form-item label="客服接待群（应用机器人已在的群）">
                  <div style="display:flex;gap:8px;width:100%">
                    <el-select v-model="pushForm.chatId" filterable clearable :disabled="!canPushEdit" style="flex:1"
                      placeholder="从机器人所在的群里选，选中自动填 chat_id" @change="onChatSelect">
                      <el-option v-for="c in pushChats" :key="c.chatId" :label="c.name" :value="c.chatId">
                        <span>{{ c.name }}</span>
                        <span style="float:right;color:var(--ink3);font-size:11px">{{ c.chatId }}</span>
                      </el-option>
                    </el-select>
                    <el-button size="small" :loading="pushChatsLoading" @click="loadPushChats(true)">拉取群列表</el-button>
                  </div>
                  <div class="mini-note" style="margin-top:4px">下拉来自应用机器人<b>已经在的群</b>（飞书没有把加群链接换成 chat_id 的接口）。没列出时：先在飞书群里把应用机器人加为成员，并给应用开通 <code>im:chat:readonly</code> / <code>im:message.group_msg</code>（敏感）/ <code>im:message:readonly</code> 后发布版本。</div>
                  <div v-if="pushChatsError" class="mini-note" style="color:#B4472E;margin-top:4px">{{ pushChatsError }}</div>
                </el-form-item>
                <el-form-item label="chat_id（手填兜底）">
                  <el-input v-model="pushForm.chatId" :disabled="!canPushEdit" placeholder="oc_…" />
                </el-form-item>
                <el-form-item label="群链接（点「在飞书打开群」时跳转）">
                  <el-input v-model="pushForm.chatLink" :disabled="!canPushEdit" placeholder="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=…" />
                  <div class="mini-note" style="margin-top:4px">已预填你提供的加群链接。它<b>只用于跳转打开飞书群</b>，不能用来读群消息；读群靠上面的 chat_id + 应用机器人权限。只接受 applink.feishu.cn / open.feishu.cn 域名。</div>
                </el-form-item>
              </template>
              <div v-if="canPushEdit">
                <el-button size="small" type="primary" :loading="pushSaving" @click="savePush">保存配置</el-button>
              </div>
              <div v-else class="mini-note" style="margin-top:4px">当前账号没有「客服 · 飞书推送配置」的 E 位，只能查看配置与预览；需要修改请让管理员在权限矩阵授权。</div>
            </el-form>
            <div v-if="pushError" class="mini-note" style="color:#B4472E;margin-top:8px">{{ pushError }}</div>
          </div>
        </div>

        <div class="card" style="margin-top:14px">
          <div class="card-h">
            <h3>群卡片窗口 · {{ pushGroup.chatName || '飞书客服接待群' }}</h3>
            <div style="display:flex;gap:8px;align-items:center">
              <el-tag size="small" type="info">{{ pushPreviewMode === 'A' ? '本地预览卡片' : '群内机器人卡片' }}</el-tag>
              <span class="mini-note" style="margin:0">已加载 {{ pushMessages.length }} 张</span>
              <el-button size="small" :loading="pushLoading" @click="loadPreview(true)">刷新预览</el-button>
              <el-button v-if="canPushEdit && pushCfg.mode === 'A'" size="small" type="primary" :loading="pushSending" @click="sendPush">发送卡片到群</el-button>
            </div>
          </div>
          <div class="chat-window" @scroll="onChatScroll">
            <div class="chat-tip">按时间倒序 · 往下滚动自动加载更早卡片 · 点开卡片看全部条目</div>
            <div v-for="(m, mi) in pushMessages" :key="m.messageId + '-' + mi" class="chat-row">
              <div class="chat-avatar" :class="{ local: m.local }">{{ m.local ? '台' : '机' }}</div>
              <div class="chat-main">
                <div class="chat-meta">
                  <b>{{ m.sender }}</b><span>{{ m.time || '—' }}</span>
                  <el-tag v-if="m.local" size="small" type="info">本地预览 · 未发送</el-tag>
                </div>
                <div class="chat-card" :class="['tpl-' + m.template, { foreign: m.foreign }]" @click="openCard(m)">
                  <div class="cc-head">
                    <span class="cc-title">{{ m.title }}</span>
                    <span v-if="m.foreign" class="cc-count">群内卡片</span>
                    <span v-else class="cc-count">{{ m.items.length }} 条</span>
                  </div>
                  <template v-if="m.items.length">
                    <div v-for="(it, i) in m.items.slice(0, 3)" :key="i" class="cc-line">
                      <b>{{ i + 1 }}. {{ it.customer || '未知客户' }}</b>
                      <span class="cc-time">{{ it.time || '—' }}</span>
                      <em class="cc-status">{{ it.status || '—' }}</em>
                    </div>
                    <div class="cc-summary">摘要：{{ firstSummary(m) }}</div>
                    <div v-if="m.items.length > 3" class="cc-more">还有 {{ m.items.length - 3 }} 条 · 点击查看全部</div>
                  </template>
                  <div v-else-if="m.foreign" class="cc-summary">{{ m.previewText || '卡片内容请点击查看' }}</div>
                  <div v-else class="cc-empty">当前没有待人工接待的记录。</div>
                  <div class="cc-foot">{{ m.foreign ? '群内机器人卡片' : '鵲太醫 AI 运营工作台' }} · 点击查看完整卡片 ↗</div>
                </div>
              </div>
            </div>
            <div v-if="!pushMessages.length && !pushLoading" class="chat-empty">{{ pushError ? '预览读取失败，请检查上面的配置' : '群里暂时没有本系统推送的卡片' }}</div>
            <div v-if="pushLoading" class="chat-empty">读取中…</div>
            <div v-if="pushHasMore" class="chat-more">
              <el-button size="small" :loading="pushLoading" @click="loadPreview(false)">加载更早卡片</el-button>
            </div>
          </div>
        </div>

        <el-drawer v-model="cardDrawer" :title="activeCard?.title || '卡片详情'" size="440px">
          <div v-if="activeCard" class="drawer-body">
            <div class="mini-note" style="margin-bottom:12px">
              发送者：{{ activeCard.sender }} · {{ activeCard.time || '—' }}<br />
              消息 ID：<code>{{ activeCard.messageId }}</code>{{ activeCard.local ? ' · 本地预览（尚未发到飞书群）' : '' }}
            </div>
            <div v-for="(it, i) in activeCard.items" :key="i" class="detail-item">
              <div class="di-head"><b>{{ i + 1 }}. {{ it.customer || '未知客户' }}</b><span>{{ it.time || '—' }}</span></div>
              <div class="di-row"><span>摘要</span>{{ it.summary || '—' }}</div>
              <div class="di-row"><span>状态</span>{{ it.status || '—' }}</div>
              <div class="di-row"><span>来源</span>{{ it.source || '—' }}</div>
            </div>
            <div v-if="activeCard.foreign" class="detail-item">
              <div class="di-head"><b>群内机器人卡片</b><span>非本系统模板</span></div>
              <div class="di-row"><span>内容</span>{{ activeCard.previewText || '（无可提取文本，请看下方原始 JSON）' }}</div>
            </div>
            <div v-else-if="!activeCard.items.length" class="mini-note">这张卡片没有待接待条目。</div>
            <el-collapse style="margin-top:14px">
              <el-collapse-item title="查看卡片原始数据（JSON）" name="raw">
                <pre class="raw-json">{{ JSON.stringify(activeCard.card, null, 2) }}</pre>
              </el-collapse-item>
            </el-collapse>
            <div style="margin-top:14px;display:flex;gap:8px">
              <el-button v-if="chatOpenUrl" size="small" @click="openChat">在飞书打开群 ↗</el-button>
              <el-button size="small" @click="cardDrawer = false">关闭</el-button>
            </div>
          </div>
        </el-drawer>
      </template>

      <template v-else>
        <div v-if="tab === 'deals'" class="card" style="margin-top:14px;padding:12px 16px">
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <span style="font-size:13px;color:var(--ink2)">展示区间</span>
            <el-radio-group v-model="period" size="small" @change="onPeriodChange">
              <el-radio-button value="this">本月</el-radio-button>
              <el-radio-button value="last">上月</el-radio-button>
              <el-radio-button value="next">下月</el-radio-button>
              <el-radio-button value="custom">指定时间段</el-radio-button>
            </el-radio-group>
            <template v-if="period === 'custom'">
              <el-date-picker v-model="customFrom" type="date" value-format="YYYY-MM-DD" placeholder="开始日期" size="small" style="width:150px" />
              <span>—</span>
              <el-date-picker v-model="customTo" type="date" value-format="YYYY-MM-DD" placeholder="结束日期" size="small" style="width:150px" />
              <el-button size="small" type="primary" @click="reload">应用</el-button>
            </template>
            <span v-if="range" style="font-size:12px;color:var(--ink3)">{{ range.start }} ~ {{ range.end }}</span>
          </div>
        </div>

        <div class="card" style="margin-top:14px">
          <div class="card-h"><h3>{{ titleOf[tab] }}</h3><div style="display:flex;gap:8px;align-items:center"><span class="mini-note" style="margin:0">共 {{ total }} 条 · 已加载 {{ rows.length }} 条</span><el-button v-if="canEdit && canCreate" size="small" type="primary" @click="openCreate">新增预约</el-button><el-button size="small" @click="colDialog = true">列设置</el-button></div></div>
          <div v-if="errorMsg" class="mini-note" style="color:#B4472E;margin:12px 16px">{{ errorMsg }}</div>
          <div class="card-b" style="padding:0;overflow-x:auto">
            <table class="sv-table"><thead><tr><th v-for="c in selectedCols" :key="c">{{ c }}</th><th v-if="canEdit">操作</th></tr></thead><tbody>
              <tr v-for="r in rows" :key="r.id">
                <td v-for="c in selectedCols" :key="c">
                  <a v-if="isLink(c) && cellOf(r, c) && safeUrl(cellOf(r, c))" :href="safeUrl(cellOf(r, c))" target="_blank" rel="noopener noreferrer" class="sv-link">{{ cellOf(r, c) }} ↗</a>
                  <div v-else class="wrap-text" :title="cellOf(r, c) || ''">{{ displayOf(r, c) }}</div>
                </td>
                <td v-if="canEdit"><el-button size="small" text type="primary" @click="openEdit(r)">编辑</el-button></td>
              </tr>
            </tbody></table>
            <div v-if="!rows.length && !loading" style="padding:24px;text-align:center;color:var(--ink2)">{{ errorMsg ? '数据读取失败' : '本区间暂无记录' }}</div>
            <div v-if="loading && !rows.length" style="padding:24px;text-align:center;color:var(--ink2)">读取飞书数据中…</div>
          </div>
          <div style="padding:12px 16px;border-top:1px solid var(--line2);display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--ink2)">
            <span>按业务日期倒序 · 每次加载 20 条</span>
            <el-button v-if="hasMore" size="small" :loading="loading" @click="loadMore">查看更多（剩余 {{ total - rows.length }} 条）</el-button>
            <span v-else-if="rows.length">已全部加载</span>
          </div>
        </div>
      </template>
    </div>

    <el-dialog v-model="editDialog" :title="editingId ? '编辑记录' : '新增预约'" width="560px">
      <div class="mini-note" style="margin-bottom:10px">可编辑字段：<b>{{ editable.join('、') || '（无）' }}</b>。这些字段由管理员在「系统设置 → 门店表格绑定 → AI 客服接待 · 列顺序与可选列」勾「可编辑」决定。留空 = 清空该列，0 是有效值；单选 / 多选只能从飞书已有选项里选。飞书系统列（自动编号 / 附件 / 人员 / 公式等）不可编辑。</div>
      <el-form label-position="top">
        <el-form-item v-for="c in editable" :key="c" :label="`${c} · ${typeLabel(typeOf(c))}`">
          <el-date-picker v-if="typeOf(c) === 5" v-model="editForm[c]" type="date" value-format="YYYY-MM-DD" style="width:100%" placeholder="选择日期" />
          <el-switch v-else-if="typeOf(c) === 7" v-model="editForm[c]" />
          <el-select v-else-if="typeOf(c) === 4" v-model="editForm[c]" multiple filterable clearable collapse-tags collapse-tags-tooltip
            :allow-create="!hasFeishuOptions(c)" default-first-option style="width:100%"
            :placeholder="hasFeishuOptions(c) ? '从飞书选项中选择（可多选）' : '未取到飞书选项，输入后回车添加'">
            <el-option v-for="o in optionsOf(c)" :key="o" :label="o" :value="o" />
          </el-select>
          <el-select v-else-if="typeOf(c) === 3" v-model="editForm[c]" filterable clearable
            :allow-create="!hasFeishuOptions(c)" default-first-option style="width:100%"
            :placeholder="hasFeishuOptions(c) ? '从飞书选项中选择' : '未取到飞书选项，请填与飞书一致的选项文字'">
            <el-option v-for="o in optionsOf(c)" :key="o" :label="o" :value="o" />
          </el-select>
          <el-input v-else-if="isLongField(c)" v-model="editForm[c]" type="textarea" :rows="3" placeholder="留空清空" />
          <el-input v-else v-model="editForm[c]" :inputmode="typeOf(c) === 2 ? 'decimal' : 'text'" :placeholder="typeOf(c) === 2 ? '填数字，留空清空' : '留空清空'" />
        </el-form-item>
      </el-form>
      <template #footer><el-button size="small" @click="editDialog = false">取消</el-button><el-button size="small" type="primary" :loading="saving" @click="submitEdit">保存到飞书</el-button></template>
    </el-dialog>

    <el-dialog v-model="colDialog" title="列设置" width="460px">
      <div class="mini-note" style="margin-bottom:10px">可选列由管理员在「系统设置 → 门店表格绑定」配置；这里只控制本人在本机显示哪些列，最多 12 列。</div>
      <div v-for="c in columnPool" :key="c" style="display:flex;align-items:center;justify-content:space-between;padding:5px 0;border-bottom:1px solid var(--line2)">
        <span style="font-size:13px">{{ c }}</span>
        <el-checkbox :model-value="selectedCols.includes(c)" @change="(v: any) => toggleCol(c, !!v)" />
      </div>
      <div v-if="!columnPool.length" class="mini-note">暂无可选列：请管理员先在后台绑定表并配置列。</div>
      <template #footer><el-button size="small" @click="resetCols">恢复默认</el-button><el-button size="small" type="primary" @click="colDialog = false">完成</el-button></template>
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { ElMessage } from 'element-plus';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { formatYuan } from '../composables';

const app = useAppStore();
const tab = ref('queue');
/** 页签 → 后端视图；queue 与 replies 共用同一张飞书表。 */
const VIEW_OF: Record<string, string> = { queue: 'queue', kb: 'kb', replies: 'replies', deals: 'appointments' };
/** 页签 → 后端静态写入路由；权限位由服务端下发 editModule，前端只按 app.can() 决定显隐。 */
const WRITE_KIND: Record<string, 'status' | 'kbflag' | 'kb' | 'appointment'> = { queue: 'status', kb: 'kb', replies: 'kbflag', deals: 'appointment' };
const titleOf: Record<string, string> = { queue: '待人工接待队列', kb: 'FAQ 知识库', replies: 'AI 回复记录', deals: '成交记录（预约表）' };
const storeId = computed(() => app.currentStore && app.currentStore !== 'all' ? app.currentStore : 'all');

const rows = ref<any[]>([]);
const total = ref(0); const cursor = ref(0); const hasMore = ref(false);
const columns = ref<{ name: string; type: number; options: string[] }[]>([]);
const config = ref<{ order: string[]; visible: string[]; link: string[] }>({ order: [], visible: [], link: [] });
const semantic = ref<any>({});
const range = ref<{ start: string; end: string; label: string } | null>(null);
const loading = ref(false); const errorMsg = ref(''); const offline = ref(false);
const editModule = ref(''); const editable = ref<string[]>([]); const canCreate = ref(false);
const canEdit = computed(() => !!editModule.value && !!editable.value.length && app.can(editModule.value, 2));
const kpis = ref<any>({ pendingCount: 0, dealTotal: 0, repliesCount: 0, kbCount: 0, monthLabel: '', offline: false });

const period = ref('this'); const customFrom = ref(''); const customTo = ref('');
const colDialog = ref(false); const selectedCols = ref<string[]>([]);
const editDialog = ref(false); const editingId = ref(''); const editForm = ref<Record<string, any>>({}); const saving = ref(false);
const columnPool = computed(() => config.value.order);
const prefKey = computed(() => `service:${tab.value}:cols`);

const kpiCards = computed(() => [
  { lb: '待人工接待', v: String(kpis.value.pendingCount), ch: '实时' },
  { lb: '成交总额', v: '¥' + formatYuan(kpis.value.dealTotal), ch: kpis.value.monthLabel || '当月' },
  { lb: '回复记录', v: String(kpis.value.repliesCount), ch: '条' },
  { lb: '知识条目', v: String(kpis.value.kbCount), ch: '条' },
]);

function cellOf(r: any, c: string): string {
  const f = (r?.payload?.fields || []).find((x: any) => String(x.label).trim() === c);
  return f ? String(f.value ?? '') : '';
}
function displayOf(r: any, c: string): string {
  const v = cellOf(r, c);
  if (!v) return '—';
  if (c === semantic.value.amount && /^[\d,，.¥\s]+$/.test(v)) return '¥' + formatYuan(Number(v.replace(/[,，¥\s]/g, '')));
  return v;
}
function isLink(c: string): boolean { return config.value.link.includes(c) || c === semantic.value.chatUrl; }
function safeUrl(v: string): string {
  const s = String(v || '').trim();
  return /^https?:\/\//i.test(s) ? s : '';
}
function typeOf(c: string): number { return Number(columns.value.find((x) => x.name === c)?.type ?? 1); }
function typeLabel(t: number): string { return ({ 2: '数字', 3: '单选', 4: '多选', 5: '日期', 7: '复选' } as Record<number, string>)[t] || '文本'; }
function isLongField(c: string): boolean { return /流程|功效|介绍|描述|说明|备注|内容|答案|回复|description|effect|remark|content|answer/i.test(c); }
/** 单选 / 多选的候选项一律取飞书字段配置；当前值若已不在选项里也补进来，避免回填成空白。 */
function hasFeishuOptions(c: string): boolean { return (columns.value.find((x) => x.name === c)?.options || []).length > 0; }
function optionsOf(c: string): string[] {
  const list = [...(columns.value.find((x) => x.name === c)?.options || [])];
  const cur = editForm.value[c];
  const add = (v: any) => { const s = String(v ?? '').trim(); if (s && !list.includes(s)) list.push(s); };
  if (Array.isArray(cur)) cur.forEach(add); else add(cur);
  return list;
}
/** 数字按字符串交给后端规整；日期是 YYYY-MM-DD；多选交给 el-select 拿数组；复选框转布尔。 */
function initValue(v: string, t: number): any {
  if (t === 7) return v === '是' || v === 'true' || v === '1';
  if (t === 4) return v ? String(v).split(/[、,，]/).map((s) => s.trim()).filter(Boolean) : [];
  return v;
}
function openEdit(r: any) {
  editingId.value = String(r?.id || '');
  const f: Record<string, any> = {};
  for (const c of editable.value) f[c] = initValue(cellOf(r, c), typeOf(c));
  editForm.value = f; editDialog.value = true;
}
function openCreate() {
  editingId.value = '';
  const f: Record<string, any> = {};
  // 新增预约默认落在北京时间今天，否则不落在任何月区间、保存后会「看不见」
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  for (const c of editable.value) {
    const t = typeOf(c);
    f[c] = t === 5 ? today : (t === 7 ? false : (t === 4 ? [] : ''));
  }
  editForm.value = f; editDialog.value = true;
}
async function submitEdit() {
  if (!editable.value.length) return ElMessage.warning('当前视图没有可编辑字段：请管理员在后台绑定里勾「可编辑」');
  const fields: Record<string, any> = {};
  for (const c of editable.value) {
    const v = editForm.value[c];
    const t = typeOf(c);
    if (t === 4) fields[c] = Array.isArray(v) ? v : String(v ?? '').split(/[、,，]/).map((s) => s.trim()).filter(Boolean);
    else if (t === 7) fields[c] = !!v;
    else fields[c] = v ?? '';
  }
  saving.value = true;
  try {
    const d: any = await api.serviceWrite(WRITE_KIND[tab.value], {
      storeId: storeId.value, recordId: editingId.value || undefined, fields,
    });
    const bits = [`覆盖 ${Number(d?.updated || 0)} 列`];
    if (d?.cleared?.length) bits.push(`清空 ${d.cleared.length} 列`);
    if (d?.skipped?.length) bits.push(`跳过 ${d.skipped.length} 列`);
    ElMessage.success(`${editingId.value ? '已保存' : '已新增预约'}：${bits.join(' / ')}`);
    editDialog.value = false;
    reload(); // 保存后刷新当前视图与 KPI，queue 状态改了那行自然消失
  } catch (e: any) { ElMessage.error(e?.message || '保存失败'); }
  finally { saving.value = false; }
}
function savePref() { try { localStorage.setItem(prefKey.value, JSON.stringify(selectedCols.value)); } catch { /* 隐私模式忽略 */ } }
function applyDefaultCols() {
  let saved: string[] | null = null;
  try { const s = localStorage.getItem(prefKey.value); if (s) saved = JSON.parse(s); } catch { /* 忽略坏数据 */ }
  const pool = columnPool.value;
  if (Array.isArray(saved)) selectedCols.value = saved.filter((c) => pool.includes(c));
  else selectedCols.value = (config.value.visible.length ? config.value.visible : pool.slice(0, 9)).filter((c) => pool.includes(c));
}
function toggleCol(c: string, on: boolean) {
  if (on) {
    if (selectedCols.value.length >= 12) return ElMessage.warning('最多显示 12 列，请先取消一列');
    selectedCols.value = columnPool.value.filter((x) => selectedCols.value.includes(x) || x === c);
  } else selectedCols.value = selectedCols.value.filter((x) => x !== c);
  savePref();
}
function resetCols() {
  try { localStorage.removeItem(prefKey.value); } catch { /* 忽略 */ }
  applyDefaultCols();
}

function periodParams() {
  const p: any = { storeId: storeId.value };
  if (period.value === 'custom') { if (customFrom.value) p.from = customFrom.value; if (customTo.value) p.to = customTo.value; }
  else p.month = period.value;
  return p;
}
async function loadView(reset = true) {
  if (tab.value === 'push') return;
  if (reset) { rows.value = []; cursor.value = 0; hasMore.value = false; errorMsg.value = ''; }
  loading.value = true;
  try {
    const d: any = await api.serviceView(VIEW_OF[tab.value], { ...periodParams(), cursor: cursor.value, limit: 20 });
    rows.value = reset ? (d?.rows || []) : [...rows.value, ...(d?.rows || [])];
    total.value = Number(d?.total || 0);
    hasMore.value = !!d?.hasMore;
    cursor.value = rows.value.length;
    columns.value = d?.columns || [];
    config.value = d?.config || { order: [], visible: [], link: [] };
    semantic.value = d?.fields || {};
    editModule.value = String(d?.editModule || '');
    editable.value = Array.isArray(d?.editable) ? d.editable : [];
    canCreate.value = !!d?.canCreate;
    range.value = d?.range || null;
    offline.value = !!d?.offline;
    applyDefaultCols();
  } catch (e: any) { errorMsg.value = e?.message || '读取飞书数据失败'; }
  finally { loading.value = false; }
}
async function loadMore() { if (!hasMore.value || loading.value) return; await loadView(false); }
async function loadKpis() {
  try { kpis.value = await api.serviceKpis(periodParams()); }
  catch { /* KPI 失败不影响页签 */ }
}
function reload() { loadView(true); loadKpis(); }
function onPeriodChange() { if (tab.value === 'deals') reload(); }

/* ---------- 飞书推送配置（阶段 3）：模式 A 表驱动 / 模式 B 群机器人卡片窗口 ---------- */
/** 用户提供的加群邀请链接：只用于「在飞书打开群」跳转，不是读群凭证（link_token 换不出 chat_id）。 */
const DEFAULT_CHAT_LINK = 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=1c3qde63-39df-4e15-88cd-be359417e20f';
const CHAT_LINK_RE = /^https:\/\/(applink\.feishu\.cn|open\.feishu\.cn)\//i;
const pushCfg = ref<any>({ mode: 'A', webhookUrl: '', hasSecret: false, chatId: '', chatName: '', chatLink: DEFAULT_CHAT_LINK, maxItems: 5 });
const pushForm = ref<any>({ mode: 'A', webhookUrl: '', webhookSecret: '', clearSecret: false, chatId: '', chatName: '', chatLink: DEFAULT_CHAT_LINK, maxItems: 5 });
const pushMessages = ref<any[]>([]); const pushHasMore = ref(false); const pushCursor = ref('');
const pushGroup = ref<any>({ chatId: '', chatName: '飞书客服接待群', chatLink: '', botName: '应用机器人' });
const pushChats = ref<any[]>([]); const pushChatsLoading = ref(false); const pushChatsError = ref('');
const pushLoading = ref(false); const pushSaving = ref(false); const pushSending = ref(false); const pushError = ref('');
const pushPreviewMode = ref<'A' | 'B'>('A');
const cardDrawer = ref(false); const activeCard = ref<any>(null);
const canPushEdit = computed(() => app.can('service_push', 2));
const chatOpenUrl = computed(() => {
  const s = String(pushForm.value.chatLink || pushCfg.value.chatLink || '').trim();
  return CHAT_LINK_RE.test(s) ? s : '';
});
let scrollLock = false;

function fillPushConfig(c: any) {
  pushCfg.value = {
    mode: c?.mode === 'B' ? 'B' : 'A', webhookUrl: c?.webhookUrl || '',
    hasSecret: !!c?.hasSecret, chatId: c?.chatId || '', chatName: c?.chatName || '',
    chatLink: c?.chatLink || DEFAULT_CHAT_LINK, maxItems: Number(c?.maxItems) || 5,
  };
  pushForm.value = {
    mode: pushCfg.value.mode, webhookUrl: pushCfg.value.webhookUrl, webhookSecret: '',
    clearSecret: false, chatId: pushCfg.value.chatId, chatName: pushCfg.value.chatName,
    chatLink: pushCfg.value.chatLink, maxItems: pushCfg.value.maxItems,
  };
}
async function loadPushConfig() {
  pushError.value = '';
  try {
    const d: any = await api.servicePushConfig();
    fillPushConfig(d?.config || {});
  } catch (e: any) { pushError.value = e?.message || '读取推送配置失败'; }
}
/** 应用机器人所在群：下拉选群自动填 chat_id / 群名，不用手抄。 */
async function loadPushChats(force = false) {
  if (pushChatsLoading.value || (pushChats.value.length && !force)) return;
  pushChatsLoading.value = true; pushChatsError.value = '';
  try {
    const d: any = await api.servicePushChats();
    pushChats.value = Array.isArray(d?.chats) ? d.chats : [];
    if (d?.botName) pushGroup.value.botName = d.botName;
    if (d?.ok === false) pushChatsError.value = d?.error || '读取群列表失败';
    else if (!pushChats.value.length) pushChatsError.value = '机器人还没有加入任何群：请先在飞书群里把应用机器人加为成员，并确认 im:chat:readonly 权限已开通并发布版本。';
  } catch (e: any) { pushChatsError.value = e?.message || '读取群列表失败'; }
  finally { pushChatsLoading.value = false; }
}
function onChatSelect(id: string) {
  const hit = pushChats.value.find((c) => c.chatId === id);
  if (!hit) return;
  pushForm.value.chatName = hit.name;
  // 群列表自带的分享链接只在用户没填群链接时补上，避免覆盖用户提供的加群链接
  if (!pushForm.value.chatLink && hit.shareLink && CHAT_LINK_RE.test(hit.shareLink)) pushForm.value.chatLink = hit.shareLink;
}
function openChat() {
  if (chatOpenUrl.value) window.open(chatOpenUrl.value, '_blank', 'noopener,noreferrer');
}
function openCard(m: any) { activeCard.value = m; cardDrawer.value = true; }
function firstSummary(m: any): string { return m?.items?.[0]?.summary || '—'; }
/** 滚到底自动加载更早的卡片（模仿群聊里往上翻消息的手感）。 */
function onChatScroll(e: Event) {
  const el = e.target as HTMLElement;
  if (!el || !pushHasMore.value || pushLoading.value || scrollLock) return;
  if (el.scrollTop + el.clientHeight < el.scrollHeight - 48) return;
  scrollLock = true;
  loadPreview(false).finally(() => { setTimeout(() => { scrollLock = false; }, 300); });
}
async function savePush() {
  pushSaving.value = true; pushError.value = '';
  try {
    const d: any = await api.servicePushSave({
      mode: pushForm.value.mode, webhookUrl: pushForm.value.webhookUrl, webhookSecret: pushForm.value.webhookSecret,
      clearSecret: !!pushForm.value.clearSecret, chatId: pushForm.value.chatId,
      chatName: pushForm.value.chatName, chatLink: pushForm.value.chatLink, maxItems: pushForm.value.maxItems,
    });
    fillPushConfig(d?.config || {});
    ElMessage.success('推送配置已保存');
    loadPreview(true);
  } catch (e: any) { pushError.value = e?.message || '保存失败'; ElMessage.error(pushError.value); }
  finally { pushSaving.value = false; }
}
async function loadPreview(reset = true) {
  if (reset) { pushMessages.value = []; pushCursor.value = ''; pushHasMore.value = false; pushError.value = ''; }
  pushLoading.value = true;
  try {
    const d: any = await api.servicePushPreview({
      storeId: storeId.value, mode: pushForm.value.mode, cursor: pushCursor.value || undefined, limit: 20,
    });
    pushPreviewMode.value = d?.mode === 'B' ? 'B' : 'A';
    // 兼容旧版只回 items 的响应：包成一张卡片，不至于页面空白
    const list: any[] = Array.isArray(d?.messages) ? d.messages
      : (Array.isArray(d?.items) && d.items.length ? [{
          messageId: 'legacy', title: 'AI 客服待接待提醒', template: 'blue', time: '',
          sender: '应用机器人', senderType: 'app', items: d.items, card: null,
        }] : []);
    pushMessages.value = reset ? list : [...pushMessages.value, ...list];
    pushHasMore.value = !!d?.hasMore;
    pushCursor.value = String(d?.nextCursor || '');
    if (d?.group) pushGroup.value = d.group;
  } catch (e: any) {
    pushError.value = e?.message || '预览读取失败';
    if (reset) { pushMessages.value = []; pushHasMore.value = false; }
  } finally { pushLoading.value = false; }
}
async function sendPush() {
  pushSending.value = true; pushError.value = '';
  try {
    const d: any = await api.servicePushSend({ storeId: storeId.value, mode: 'A' });
    ElMessage.success(`已推送卡片到飞书群（${Number(d?.sent || 0)} 条待接待）；切到模式 B 可在卡片窗口里看到它`);
    loadPreview(true);
  } catch (e: any) { pushError.value = e?.message || '发送失败'; ElMessage.error(pushError.value); }
  finally { pushSending.value = false; }
}
watch(() => pushForm.value.mode, (m, old) => { if (old && tab.value === 'push') loadPreview(true); });

watch(tab, () => {
  if (tab.value === 'push') { loadPushConfig(); loadPushChats(); loadPreview(true); return; }
  // 切页签先清掉上一页签的编辑权限与字段，避免按钮短暂串台
  editModule.value = ''; editable.value = []; canCreate.value = false;
  applyDefaultCols(); loadView(true);
});
watch(() => app.currentStore, () => { if (tab.value === 'push') loadPreview(true); else reload(); });
onMounted(reload);
</script>
<style scoped>
.sv-table { width:100%; border-collapse:collapse; font-size:13px; }
.sv-table th { text-align:left; padding:11px 12px; background:#FAFBF9; white-space:nowrap; }
.sv-table td { padding:10px 12px; border-bottom:1px solid var(--line2); vertical-align:top; }
.sv-table .wrap-text { max-width:clamp(140px,18vw,240px); display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:4; overflow:hidden; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; }
.sv-link { display:inline-block; max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--green); text-decoration:underline; }

/* 仿飞书群聊的卡片窗口：一条消息 = 一张卡片，可上下滚、点开看详情 */
.chat-window { height:clamp(360px,56vh,600px); overflow-y:auto; padding:14px 18px 18px; background:#F4F6F8; border-top:1px solid var(--line2); }
.chat-tip { text-align:center; font-size:12px; color:var(--ink3); padding:2px 0 14px; }
.chat-row { display:flex; gap:10px; margin-bottom:18px; align-items:flex-start; }
.chat-avatar { flex:none; width:34px; height:34px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:13px; font-weight:600; color:#fff; background:linear-gradient(135deg,#3B7DE0,#2456B8); box-shadow:0 1px 3px rgba(0,0,0,.12); }
.chat-avatar.local { background:linear-gradient(135deg,#4FA88A,#2E7D63); }
.chat-main { min-width:0; max-width:min(560px,86%); }
.chat-meta { display:flex; gap:8px; align-items:center; font-size:12px; color:var(--ink3); margin:0 0 5px 2px; }
.chat-meta b { font-size:12px; color:var(--ink2); font-weight:600; }
.chat-card { background:#fff; border:1px solid #E4E8EE; border-radius:10px; overflow:hidden; box-shadow:0 2px 8px rgba(28,40,64,.06); cursor:pointer; transition:transform .15s ease, box-shadow .15s ease; }
.chat-card:hover { transform:translateY(-1px); box-shadow:0 6px 18px rgba(28,40,64,.12); }
.cc-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 14px; color:#fff; font-weight:600; font-size:14px; background:linear-gradient(90deg,#3370D0,#2C5FB4); }
.chat-card.tpl-green .cc-head { background:linear-gradient(90deg,#3E9E7E,#2E7D63); }
.chat-card.foreign .cc-head { background:linear-gradient(90deg,#7A8699,#5C687A); }
.cc-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cc-count { flex:none; font-size:12px; background:rgba(255,255,255,.22); padding:2px 9px; border-radius:10px; }
.cc-line { display:flex; gap:8px; align-items:center; padding:8px 14px; border-bottom:1px solid #F0F2F5; font-size:13px; }
.cc-line b { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.cc-time { flex:none; font-size:12px; color:var(--ink3); }
.cc-status { flex:none; font-style:normal; font-size:12px; color:#B4472E; background:#FDF1EC; padding:2px 8px; border-radius:10px; }
.cc-summary { padding:9px 14px; font-size:12px; color:var(--ink2); white-space:pre-wrap; word-break:break-word; }
.cc-more, .cc-empty { padding:8px 14px; font-size:12px; color:var(--ink3); }
.cc-foot { padding:9px 14px; font-size:11px; color:var(--ink3); border-top:1px solid #EEF1F4; background:#FAFBFC; }
.chat-empty { text-align:center; padding:30px 0; font-size:13px; color:var(--ink3); }
.chat-more { text-align:center; padding:8px 0 4px; }
.drawer-body { padding:0 4px 20px; }
.detail-item { border:1px solid var(--line2); border-radius:8px; padding:10px 12px; margin-bottom:10px; }
.di-head { display:flex; justify-content:space-between; gap:8px; font-size:13px; margin-bottom:6px; }
.di-head span { font-size:12px; color:var(--ink3); }
.di-row { display:flex; gap:10px; font-size:12px; color:var(--ink2); padding:3px 0; word-break:break-word; }
.di-row span { flex:none; width:36px; color:var(--ink3); }
.raw-json { max-height:280px; overflow:auto; background:#F6F8FA; border:1px solid var(--line2); border-radius:6px; padding:10px; font-size:11px; line-height:1.5; white-space:pre-wrap; word-break:break-all; }
</style>
