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

    <div v-if="tab !== 'push'" class="card" style="margin-bottom:14px;padding:12px 16px">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <span style="font-size:13px;color:var(--ink2)">看板统计区间</span>
        <el-radio-group v-model="period" size="small" @change="onPeriodChange">
          <el-radio-button value="this">本月</el-radio-button>
          <el-radio-button value="last">上月</el-radio-button>
          <el-radio-button value="custom">自定义日期</el-radio-button>
        </el-radio-group>
        <template v-if="period === 'custom'">
          <el-date-picker v-model="customFrom" type="date" value-format="YYYY-MM-DD" placeholder="开始日期" size="small" style="width:150px" />
          <span>—</span>
          <el-date-picker v-model="customTo" type="date" value-format="YYYY-MM-DD" placeholder="结束日期" size="small" style="width:150px" />
          <el-button size="small" type="primary" @click="applyPeriod">应用</el-button>
        </template>
        <span v-if="periodLabel" style="font-size:12px;color:var(--ink3)">{{ periodLabel }}</span>
        <span class="mini-note" style="margin:0">四个看板与「成交记录」按此区间汇总；其它页签仍读最新 {{ pageLimit }} 条</span>
      </div>
    </div>

    <div class="grid g4">
      <div v-for="k in kpiCards" :key="k.lb" class="card kpi"><div class="top"><span class="lb">{{ k.lb }}</span><span class="ic">🤖</span></div><div class="val num">{{ k.v }}</div><div class="ft"><span class="chip flat">{{ k.ch }}</span>{{ periodLabel || '当前统计' }}</div></div>
    </div>

    <div style="margin-top:16px">
      <el-tabs v-model="tab">
        <el-tab-pane label="待人工接待" name="queue" />
        <el-tab-pane label="知识库 FAQ" name="kb" />
        <el-tab-pane label="AI 回复记录" name="replies" />
        <el-tab-pane label="成交记录" name="deals" />
        <el-tab-pane v-if="app.isSuper || DEMO" label="飞书推送配置" name="push" />
      </el-tabs>

      <template v-if="tab === 'push'">
        <div class="card" style="margin-top:14px">
          <div class="card-h">
            <h3>飞书推送配置</h3>
            <div style="display:flex;gap:8px;align-items:center">
              <el-tag size="small" type="primary">模式 A · 表驱动 + Webhook</el-tag>
              <el-button v-if="chatOpenUrl" size="small" @click="openChat">在飞书打开群 ↗</el-button>
            </div>
          </div>
          <div class="card-b">
            <div class="mini-note" style="margin-bottom:10px">系统读取「待人工接待」队列（与页签同源），生成<b>飞书群卡片</b>，经<b>群机器人 Webhook</b> 推送到飞书群。本页含 Webhook 地址与加签密钥，<b>仅公司总管理员可见、可配置</b>，不按角色授权。群链接只用于「在飞书打开群」跳转，不是读群凭证。下方预览按<b>飞书群卡片的样子</b>展示；链接取自本页的「跳转链接列」，默认即飞书表里的「WA Chat URL」。<b>发到飞书群的真实卡片里，每条已登记链接的记录下方都带一个「WhatsApp联系」按钮</b>，客服在群里点一下就能直接联系客户（卡片上不印 URL 文本）；<b>点开卡片</b>还能看每条完整信息与可点击的 WA Chat URL。</div>
            <el-form label-position="top" style="max-width:640px">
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
              <el-form-item label="跳转链接列（点开卡片后每条的 WA Chat URL 取自这列）">
                <el-select v-model="pushForm.linkField" :disabled="!canPushEdit" clearable filterable style="width:100%" placeholder="不选则自动沿用「WA Chat URL」列">
                  <el-option v-for="f in pushLinkOptions" :key="f" :label="f" :value="f" />
                </el-select>
                <div class="mini-note" style="margin-top:4px">下拉来自「待人工接待」表的飞书真实字段，<b>由管理员按实际表格选择</b>；一般就选「WA Chat URL」。留空则自动沿用该列或后台勾的「链接」列。只有 http/https 才会生成<b>「WhatsApp联系」按钮与点开卡片后的详情链接</b>；没登记链接的记录不会生成按钮。本页仅公司总管理员可配置。</div>
              </el-form-item>
              <el-form-item label="群链接（可选，点「在飞书打开群」时跳转）">
                <el-input v-model="pushForm.chatLink" :disabled="!canPushEdit" placeholder="https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=…" />
                <div class="mini-note" style="margin-top:4px">已预填你提供的加群链接，<b>只用于跳转打开飞书群</b>；只接受 applink.feishu.cn / open.feishu.cn 官方域名。</div>
              </el-form-item>
              <div v-if="canPushEdit">
                <el-button size="small" type="primary" :loading="pushSaving" @click="savePush">保存配置</el-button>
              </div>
            </el-form>
            <div v-if="pushError" class="mini-note" style="color:#B4472E;margin-top:8px">{{ pushError }}</div>
          </div>
        </div>

        <div class="card" style="margin-top:14px">
          <div class="card-h">
            <h3>群卡片窗口 · {{ pushGroup.chatName || '飞书客服接待群' }}</h3>
            <div style="display:flex;gap:8px;align-items:center">
              <el-tag size="small" :type="pushJustSent ? 'success' : 'info'">{{ pushJustSent ? `已发送到飞书群 · ${sentTimeText}` : '本地预览卡片 · 未发送' }}</el-tag>
              <span v-if="pushLastSent && !pushJustSent" class="mini-note" style="margin:0">上次已发送：{{ sentTimeText }}</span>
              <span class="mini-note" style="margin:0">共 {{ pushTotal }} 条待人工接待 · 预览读取最新 {{ pushPreviewLimit }} 条 · 卡片最多 {{ pushCfg.maxItems }} 条 · {{ pushLinkField || 'WA Chat URL' }}（{{ pushLinkCount }} 条有链接 / {{ pushWaButtons }} 个「WhatsApp联系」按钮）</span>
              <el-button size="small" :loading="pushLoading" @click="loadPreview(true)">刷新预览</el-button>
              <el-button v-if="canPushEdit" size="small" type="primary" :loading="pushSending" @click="sendPush">发送卡片到群</el-button>
            </div>
          </div>
          <div class="chat-window">
            <div class="chat-tip">按飞书群卡片的样子展示 · 点「WhatsApp联系」直接联系客户，点开卡片看每条完整信息</div>
            <div v-for="(m, mi) in pushMessages" :key="m.messageId + '-' + mi" class="chat-row">
              <div class="chat-avatar" :class="{ local: m.local && !m.sent }">{{ m.sent ? '机' : (m.local ? '台' : '机') }}</div>
              <div class="chat-main">
                <div class="chat-meta">
                  <b>{{ m.sender }}</b><span>{{ m.time || '—' }}</span>
                  <el-tag v-if="m.sent" size="small" type="success">已发送到飞书群</el-tag>
                  <el-tag v-else-if="m.local" size="small" type="info">本地预览 · 未发送</el-tag>
                </div>
                <div class="chat-card" :class="['tpl-' + m.template]" @click="openCard(m)">
                  <div class="cc-head">
                    <span class="cc-title">{{ m.title }}</span>
                    <span class="cc-count">{{ m.items.length }} 条</span>
                  </div>
                  <template v-if="m.items.length">
                    <div v-for="(it, i) in m.items.slice(0, 3)" :key="i" class="cc-line">
                      <b>{{ i + 1 }}. {{ it.customer || '未知客户' }}</b>
                      <span class="cc-time">{{ it.time || '—' }}</span>
                      <em class="cc-status">{{ it.status || '—' }}</em>
                      <a v-if="it.url && safeUrl(it.url)" class="cc-wa" :href="safeUrl(it.url)" target="_blank" rel="noopener noreferrer" :title="it.url" @click.stop>WhatsApp联系</a>
                    </div>
                    <div class="cc-summary">摘要：{{ firstSummary(m) }}</div>
                    <div v-if="m.items.length > 3" class="cc-more">还有 {{ m.items.length - 3 }} 条 · 点击查看全部与「WhatsApp联系」按钮</div>
                  </template>
                  <div v-else class="cc-empty">当前没有待人工接待的记录。</div>
                  <div class="cc-foot">鵲太醫 AI 运营工作台 · 点「WhatsApp联系」联系客户 · 点击查看完整卡片 ↗</div>
                </div>
              </div>
            </div>
            <div v-if="!pushMessages.length && !pushLoading" class="chat-empty">{{ pushError ? '预览读取失败，请检查上面的配置' : '当前没有可预览的推送卡片' }}</div>
            <div v-if="pushLoading && !pushMessages.length" class="chat-empty">读取中…</div>
          </div>
        </div>

        <el-drawer v-model="cardDrawer" :title="activeCard?.title || '卡片详情'" size="460px">
          <div v-if="activeCard" class="drawer-body">
            <div class="mini-note" style="margin-bottom:12px">
              发送者：{{ activeCard.sender }} · {{ activeCard.time || '—' }}<br />
              跳转链接字段：<b>{{ pushLinkField || 'WA Chat URL' }}</b>{{ activeCard.sent ? ' · 已发送到飞书群' : (activeCard.local ? ' · 本地预览（尚未发到飞书群）' : '') }}<br />
              每条点「WhatsApp联系」按钮即跳到该条在飞书表里登记的对话链接；飞书群里的真实卡片同样带这个按钮。
            </div>
            <div v-for="(it, i) in activeCard.items" :key="i" class="detail-item">
              <div class="di-head"><b>{{ i + 1 }}. {{ it.customer || '未知客户' }}</b><span>{{ it.time || '—' }}</span></div>
              <div class="di-row"><span>摘要</span>{{ it.summary || '—' }}</div>
              <div class="di-row"><span>状态</span>{{ it.status || '—' }}</div>
              <div class="di-row"><span>来源</span>{{ it.source || '—' }}</div>
              <div class="di-row">
                <span class="di-url-label">{{ pushLinkField || 'WA Chat URL' }}</span>
                <a v-if="it.url && safeUrl(it.url)" :href="safeUrl(it.url)" target="_blank" rel="noopener noreferrer" class="wa-btn" :title="it.url">WhatsApp联系 ↗</a>
                <span v-else class="mini-note" style="margin:0">未登记链接</span>
              </div>
              <div v-if="it.url && safeUrl(it.url)" class="di-url" :title="it.url">{{ it.url }}</div>
            </div>
            <div v-if="!activeCard.items.length" class="mini-note">这张卡片没有待接待条目。</div>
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
        <div class="card" style="margin-top:14px">
          <div class="card-h"><h3>{{ titleOf[tab] }}</h3><div style="display:flex;gap:8px;align-items:center"><el-tag size="small" type="info">数据源：{{ sourceLabel || '飞书子表' }} · {{ (viewTables[tab] || '').slice(-6) || '读取中' }}</el-tag><span class="mini-note" style="margin:0">共 {{ total }} 条 · 已加载 {{ rows.length }} 条</span><el-button v-if="canEdit && canCreate" size="small" type="primary" @click="openCreate">新增预约</el-button><el-button size="small" @click="colDialog = true">列设置</el-button></div></div>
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
            <span>按业务日期倒序 · 每次默认读取最新 {{ pageLimit }} 条（管理员可在系统设置里改）</span>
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
import { api, DEMO } from '../api';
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
/** 每次读取的最新条数由管理员在「系统设置 → 客服读取条数」统一配置，后端下发，前端不写死。 */
const pageLimit = ref(20);
const columns = ref<{ name: string; type: number; options: string[] }[]>([]);
const config = ref<{ order: string[]; visible: string[]; link: string[] }>({ order: [], visible: [], link: [] });
const semantic = ref<any>({});
/** 数据源指纹：每个页签首次成功读取时记下飞书 tableId，后续响应不一致就丢弃并提示，绝不静默串表。 */
const viewTables = ref<Record<string, string>>({});
const sourceLabel = ref('');
const range = ref<{ start: string; end: string; label: string } | null>(null);
const loading = ref(false); const errorMsg = ref(''); const offline = ref(false);
const editModule = ref(''); const editable = ref<string[]>([]); const canCreate = ref(false);
const canEdit = computed(() => !!editModule.value && !!editable.value.length && app.can(editModule.value, 2));
const kpis = ref<any>({ pendingCount: 0, dealTotal: 0, repliesCount: 0, kbCount: 0, monthLabel: '', range: null, amountField: '', offline: false });

const period = ref('this'); const customFrom = ref(''); const customTo = ref('');
const colDialog = ref(false); const selectedCols = ref<string[]>([]);
const editDialog = ref(false); const editingId = ref(''); const editForm = ref<Record<string, any>>({}); const saving = ref(false);
const columnPool = computed(() => config.value.order);
const prefKey = computed(() => `service:${tab.value}:cols`);

/** 当前生效的统计区间（后端 kpis 返回 range；无日期限制时显示「不限」）。 */
const periodLabel = computed(() => {
  const r: any = kpis.value.range;
  if (!r) return '';
  const s = r.start === '0000-01-01' ? '不限' : r.start;
  const e = r.end === '9999-12-31' ? '不限' : r.end;
  return `${s} ~ ${e}`;
});
const kpiCards = computed(() => [
  { lb: '待人工接待', v: String(kpis.value.pendingCount), ch: '区间内' },
  { lb: '成交总额', v: '¥' + formatYuan(kpis.value.dealTotal), ch: kpis.value.amountField || '金额' },
  { lb: '回复记录', v: String(kpis.value.repliesCount), ch: '区间内' },
  { lb: '知识条目', v: String(kpis.value.kbCount), ch: '区间内' },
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
/** 后端已把写入值按列类型转成「显示值」；老版本后端没回 saved 时用表单值兜底。 */
function displayPatch(d: any, rawFields: Record<string, any>): Record<string, string> {
  const src = d?.saved && typeof d.saved === 'object' ? d.saved : rawFields;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (Array.isArray(v)) out[k] = v.map(String).join('、');
    else if (typeof v === 'boolean') out[k] = v ? 'true' : 'false';
    else out[k] = v === null || v === undefined ? '' : String(v);
  }
  return out;
}
/**
 * v2.8.68 乐观更新：保存成功后只改当前行的单元格（或移除 / 插入），
 * 不再 reload() 全量重拉飞书大表，编辑后立即就能看到结果。
 * 后端同时把变更补丁进内存缓存，随后的刷新与 KPI 校准都直接命中，不再等翻页。
 */
function applyLocalWrite(d: any, rawFields: Record<string, any>, wasCreate: boolean) {
  const patch = displayPatch(d, rawFields);
  const id = String(d?.recordId || editingId.value || '');
  if (wasCreate) {
    const fields = Object.entries(patch).map(([label, value]) => ({ label, value }));
    const dateCol = String(semantic.value.date || '');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(patch[dateCol] || '') ? patch[dateCol] : '';
    const row = {
      id: id || `local-${Date.now()}`, date, createdAt: Date.now(), source: 'feishu',
      payload: { fields, date },
    };
    rows.value = [row, ...rows.value];
    total.value += 1;
    cursor.value = rows.value.length;
    return;
  }
  const idx = rows.value.findIndex((r) => String(r.id) === id);
  if (idx < 0) return;
  const old = rows.value[idx];
  const fields = (old?.payload?.fields || []).map((f: any) => ({ ...f }));
  for (const [label, value] of Object.entries(patch)) {
    const i = fields.findIndex((f: any) => f.label === label);
    if (i >= 0) fields[i] = { label, value };
    else fields.push({ label, value });
  }
  let date = String(old?.date || '');
  const dateCol = String(semantic.value.date || '');
  if (dateCol && Object.prototype.hasOwnProperty.call(patch, dateCol)
    && /^\d{4}-\d{2}-\d{2}$/.test(patch[dateCol])) date = patch[dateCol];
  const next = { ...old, date, payload: { ...(old?.payload || {}), fields, date } };
  // 待人工接待：状态改了就不再属于队列，本行立即消失（与服务端口径一致）
  const statusCol = String(semantic.value.status || ''), want = String(semantic.value.pendingValue || '待人工处理');
  const leftQueue = tab.value === 'queue' && statusCol
    && Object.prototype.hasOwnProperty.call(patch, statusCol)
    && String(patch[statusCol]).trim() !== want.trim();
  // 成交记录：日期被改到当前区间外，本行也应消失
  const rr: any = range.value;
  const outOfRange = tab.value === 'deals' && rr && date && (date < rr.start || date > rr.end);
  if (leftQueue || outOfRange) {
    rows.value = rows.value.filter((_, i) => i !== idx);
    total.value = Math.max(0, total.value - 1);
    cursor.value = rows.value.length;
    if (leftQueue) kpis.value.pendingCount = Math.max(0, Number(kpis.value.pendingCount || 0) - 1);
  } else {
    rows.value = rows.value.map((r, i) => i === idx ? next : r);
  }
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
  const wasCreate = !editingId.value;
  saving.value = true;
  try {
    const d: any = await api.serviceWrite(WRITE_KIND[tab.value], {
      storeId: storeId.value, recordId: editingId.value || undefined, fields,
    });
    const bits = [`覆盖 ${Number(d?.updated || 0)} 列`];
    if (d?.cleared?.length) bits.push(`清空 ${d.cleared.length} 列`);
    if (d?.skipped?.length) bits.push(`跳过 ${d.skipped.length} 列`);
    ElMessage.success(`${wasCreate ? '已新增预约' : '已保存'}：${bits.join(' / ')} · 本页已立即更新`);
    applyLocalWrite(d, fields, wasCreate);
    editDialog.value = false;
    loadKpis(); // 静默校准四个看板，不阻塞界面、不清空当前表格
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
/** 取数序号：只有「最新一次、且仍属于当前页签/门店/期间」的响应才允许写回表格。 */
let viewSeq = 0;
async function loadView(reset = true) {
  if (tab.value === 'push') return;
  const reqTab = tab.value;
  const reqView = VIEW_OF[reqTab];
  const reqStore = storeId.value;
  const reqPeriod = `${period.value}|${customFrom.value}|${customTo.value}`;
  const seq = ++viewSeq;
  const stillCurrent = () => seq === viewSeq && tab.value === reqTab
    && storeId.value === reqStore && `${period.value}|${customFrom.value}|${customTo.value}` === reqPeriod;
  if (reset) { rows.value = []; cursor.value = 0; hasMore.value = false; errorMsg.value = ''; }
  loading.value = true;
  try {
    // 不传 limit：由后端读管理员配的默认条数（20/50/100），五个页签统一
    const d: any = await api.serviceView(reqView, { ...periodParams(), cursor: cursor.value });
    // 晚到的旧响应（切页签 / 换门店 / 换期间 / 20 秒缓存过期后别的视图慢请求）一律丢弃，
    // 否则会把另一张子表的内容覆盖到当前表格上（成交记录「过几分钟自动切表」的根因）。
    // 后端也返回 view，再校验一次，双保险。
    if (!stillCurrent() || (d?.view && d.view !== reqView)) return;
    // 数据源指纹：同一页签后续响应必须来自同一张飞书子表。
    // 上一版只挡了「晚到响应」，若浏览器仍跑旧 JS 或有别的覆盖路径，这里再兜一层：
    // 表 ID 对不上就不动当前表格，并明确告知，而不是悄悄把另一张表的内容显示出来。
    const tid = String(d?.tableId || '');
    const known = viewTables.value[reqTab] || '';
    if (known && tid && tid !== known) {
      ElMessage.warning(`「${titleOf[reqTab] || reqTab}」的数据源已切换（…${known.slice(-6)} → …${tid.slice(-6)}），本次响应已忽略；点「刷新」重新载入`);
      return;
    }
    if (tid) viewTables.value[reqTab] = tid;
    sourceLabel.value = String(d?.sourceLabel || '');
    rows.value = reset ? (d?.rows || []) : [...rows.value, ...(d?.rows || [])];
    total.value = Number(d?.total || 0);
    hasMore.value = !!d?.hasMore;
    pageLimit.value = Number(d?.limit) || 20;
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
  } catch (e: any) { if (stillCurrent()) errorMsg.value = e?.message || '读取飞书数据失败'; }
  finally { if (seq === viewSeq) loading.value = false; }
}
async function loadMore() { if (!hasMore.value || loading.value) return; await loadView(false); }
let kpiSeq = 0;
async function loadKpis() {
  const seq = ++kpiSeq;
  const reqStore = storeId.value;
  const reqPeriod = `${period.value}|${customFrom.value}|${customTo.value}`;
  try {
    const d: any = await api.serviceKpis(periodParams());
    // 晚到或期间 / 门店已变的响应不覆盖当前看板
    if (seq !== kpiSeq || storeId.value !== reqStore
      || `${period.value}|${customFrom.value}|${customTo.value}` !== reqPeriod) return;
    kpis.value = d;
  } catch { /* KPI 失败不影响页签 */ }
}
function reload() {
  // 显式「刷新」允许数据源变更（管理员可能刚改过绑定），清掉当前页签指纹重新确认一次
  viewTables.value[tab.value] = '';
  loadView(true); loadKpis();
}
/** 切换统计区间：四个看板统一重算；只有成交记录表格按区间过滤，其它页签不重拉（少一次飞书读取）。 */
function applyPeriod() {
  loadKpis();
  if (tab.value === 'deals') loadView(true);
  else if (tab.value === 'push') loadPreview(true);
}
function onPeriodChange() { applyPeriod(); }

/* ---------- 飞书推送（仅模式 A · 表驱动；配置页仅公司总管理员可见） ---------- */
/** 用户提供的加群邀请链接：只用于「在飞书打开群」跳转，不是读群凭证（link_token 换不出 chat_id）。 */
const DEFAULT_CHAT_LINK = 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=1c3qde63-39df-4e15-88cd-be359417e20f';
const CHAT_LINK_RE = /^https:\/\/(applink\.feishu\.cn|open\.feishu\.cn)\//i;
const pushCfg = ref<any>({ webhookUrl: '', hasSecret: false, chatLink: DEFAULT_CHAT_LINK, maxItems: 5, linkField: '' });
const pushForm = ref<any>({ webhookUrl: '', webhookSecret: '', clearSecret: false, chatLink: DEFAULT_CHAT_LINK, maxItems: 5, linkField: '' });
/** 「跳转链接列」下拉：超管专属，来自当前生效门店「待人工接待」表的飞书真实字段。 */
const pushLinkOptions = ref<string[]>([]);
const pushItems = ref<any[]>([]); const pushTotal = ref(0); const pushCard = ref<any>(null);
/** 群卡片窗口的一条消息 = 一张卡片；A 模式只合成一张「本地预览卡片」。 */
const pushMessages = ref<any[]>([]);
const pushGroup = ref<any>({ chatName: '飞书客服接待群', chatLink: '' });
const cardDrawer = ref(false); const activeCard = ref<any>(null);
const pushLinkField = ref(''); const pushLinkCount = ref(0); const pushPreviewLimit = ref(20);
const pushWaButtons = ref(0);
/** 上次成功推送到飞书群的时间（取服务端审计留痕，刷新页面也看得到），以及本次视图是否刚发送。 */
const pushLastSent = ref(0); const pushJustSent = ref(false);
const sentTimeText = computed(() => {
  if (!pushLastSent.value) return '';
  const d = new Date(pushLastSent.value + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
});
const pushLoading = ref(false); const pushSaving = ref(false); const pushSending = ref(false); const pushError = ref('');
/** 页签已按超管隐藏；DEMO 本地预览放行，服务端另有 SuperOnlyGuard 兜底。 */
const canPushEdit = computed(() => app.isSuper || DEMO);
const chatOpenUrl = computed(() => {
  const s = String(pushForm.value.chatLink || pushCfg.value.chatLink || '').trim();
  return CHAT_LINK_RE.test(s) ? s : '';
});

function fillPushConfig(c: any) {
  pushCfg.value = {
    webhookUrl: c?.webhookUrl || '', hasSecret: !!c?.hasSecret,
    chatLink: c?.chatLink || DEFAULT_CHAT_LINK, maxItems: Number(c?.maxItems) || 5,
    linkField: c?.linkField || '',
  };
  pushForm.value = {
    webhookUrl: pushCfg.value.webhookUrl, webhookSecret: '', clearSecret: false,
    chatLink: pushCfg.value.chatLink, maxItems: pushCfg.value.maxItems, linkField: pushCfg.value.linkField,
  };
}
async function loadPushConfig() {
  pushError.value = '';
  try {
    const d: any = await api.servicePushConfig();
    fillPushConfig(d?.config || {});
    pushLinkOptions.value = Array.isArray(d?.linkFields) ? d.linkFields.map((x: any) => String(x)).filter(Boolean) : [];
  } catch (e: any) { pushError.value = e?.message || '读取推送配置失败'; }
}
function openChat() {
  if (chatOpenUrl.value) window.open(chatOpenUrl.value, '_blank', 'noopener,noreferrer');
}
/** 卡片上只露第一条摘要，点开抽屉才看每条完整信息与 WA Chat URL。 */
function firstSummary(m: any): string {
  return String(m?.items?.[0]?.summary || '—').slice(0, 80);
}
function openCard(m: any) { activeCard.value = m; cardDrawer.value = true; }
async function savePush() {
  pushSaving.value = true; pushError.value = '';
  try {
    const d: any = await api.servicePushSave({
      webhookUrl: pushForm.value.webhookUrl, webhookSecret: pushForm.value.webhookSecret,
      clearSecret: !!pushForm.value.clearSecret, chatLink: pushForm.value.chatLink, maxItems: pushForm.value.maxItems,
      linkField: pushForm.value.linkField || '',
    });
    fillPushConfig(d?.config || {});
    ElMessage.success('推送配置已保存');
    loadPreview(true);
  } catch (e: any) { pushError.value = e?.message || '保存失败'; ElMessage.error(pushError.value); }
  finally { pushSaving.value = false; }
}
async function loadPreview(_reset = true) {
  pushError.value = ''; pushLoading.value = true;
  try {
    const d: any = await api.servicePushPreview({ storeId: storeId.value });
    pushItems.value = Array.isArray(d?.items) ? d.items : [];
    pushTotal.value = Number(d?.total ?? pushItems.value.length);
    pushCard.value = d?.card ?? null;
    // 群卡片窗口：后端已合成好本地预览卡片；老接口只回 items 时也能兜底成一张卡
    const msgs: any[] = Array.isArray(d?.messages) ? d.messages : [];
    pushMessages.value = msgs.length ? msgs : [{
      messageId: 'local-preview', title: 'AI 客服待接待提醒（本地预览）', template: 'blue',
      time: '', sender: '鵲太醫 AI 运营工作台', senderType: 'local', local: true,
      items: pushItems.value, card: pushCard.value,
    }];
    pushGroup.value = d?.group || { chatName: '飞书客服接待群', chatLink: '' };
    pushLinkField.value = String(d?.linkField || '');
    pushLinkCount.value = Number(d?.linkCount || 0);
    pushWaButtons.value = Number(d?.waButtons || 0);
    pushPreviewLimit.value = Number(d?.limit) || pushItems.value.length || 20;
    pushLastSent.value = Number(d?.lastSentAt) || pushLastSent.value;
    // 「刷新预览」= 回到未发送态；但页头仍保留「上次已发送」时间，避免再被误认为从没发过
    pushJustSent.value = false;
  } catch (e: any) {
    pushError.value = e?.message || '预览读取失败';
    pushItems.value = []; pushMessages.value = []; pushCard.value = null;
    pushLinkField.value = ''; pushLinkCount.value = 0; pushWaButtons.value = 0; activeCard.value = null;
  } finally { pushLoading.value = false; }
}
/** 把窗口里的预览卡标记为「已发送到飞书群」：这条只改界面状态，不再重复发 Webhook。 */
function markCardSent() {
  pushMessages.value = pushMessages.value.map((m, i) => i === 0
    ? { ...m, local: false, sent: true, senderType: 'bot', time: sentTimeText.value || m.time } : m);
  if (activeCard.value?.local) activeCard.value = { ...activeCard.value, local: false, sent: true };
}
async function sendPush() {
  pushSending.value = true; pushError.value = '';
  try {
    const d: any = await api.servicePushSend({ storeId: storeId.value });
    // 后端只有 Webhook 真正返回成功才到这里；先刷新数据，再打「已发送」标记，状态不会被预览覆盖
    pushLastSent.value = Number(d?.sentAt) || Date.now();
    await loadPreview(true);
    pushJustSent.value = true;
    markCardSent();
    const wa = Number(d?.waButtons || 0);
    ElMessage.success(`已推送卡片到飞书群（${Number(d?.sent || 0)} 条待接待${wa ? ` · ${wa} 个「WhatsApp联系」按钮` : ''}）`);
  } catch (e: any) { pushError.value = e?.message || '发送失败'; ElMessage.error(pushError.value); }
  finally { pushSending.value = false; }
}

watch(tab, () => {
  viewSeq++; // 换页签立刻作废旧视图的在途响应
  if (tab.value === 'push') { loadPushConfig(); loadPreview(true); return; }
  // 切页签先清掉上一页签的编辑权限与字段，避免按钮短暂串台
  editModule.value = ''; editable.value = []; canCreate.value = false;
  applyDefaultCols(); loadView(true);
});
watch(() => app.currentStore, () => {
  // 每店可绑自己的 base，换门店后旧页签的 tableId 指纹全部作废
  viewTables.value = {}; sourceLabel.value = '';
  if (tab.value === 'push') loadPreview(true); else reload();
});
onMounted(reload);
</script>
<style scoped>
.sv-table { width:100%; border-collapse:collapse; font-size:13px; }
.sv-table th { text-align:left; padding:11px 12px; background:#FAFBF9; white-space:nowrap; }
.sv-table td { padding:10px 12px; border-bottom:1px solid var(--line2); vertical-align:top; }
.sv-table .wrap-text { max-width:clamp(140px,18vw,240px); display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:4; overflow:hidden; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; }
.sv-link { display:inline-block; max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--green); text-decoration:underline; }

/* 仿飞书群聊的卡片窗口：一条消息 = 一张卡片，点开看每条完整信息与 WA Chat URL */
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
.cc-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cc-count { flex:none; font-size:12px; background:rgba(255,255,255,.22); padding:2px 9px; border-radius:10px; }
.cc-line { display:flex; gap:8px; align-items:center; padding:8px 14px; border-bottom:1px solid #F0F2F5; font-size:13px; }
.cc-line b { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.cc-time { flex:none; font-size:12px; color:var(--ink3); }
.cc-status { flex:none; font-style:normal; font-size:12px; color:#B4472E; background:#FDF1EC; padding:2px 8px; border-radius:10px; }
.cc-wa { flex:none; font-size:11px; color:#2456B8; border:1px solid #C9D9F5; background:#F2F7FF; padding:2px 8px; border-radius:5px; text-decoration:none; white-space:nowrap; }
.cc-wa:hover { background:#E3EEFF; }
.wa-btn { display:inline-block; font-size:12px; color:#fff; background:linear-gradient(90deg,#3370D0,#2C5FB4); padding:4px 12px; border-radius:6px; text-decoration:none; }
.wa-btn:hover { opacity:.9; }
.cc-summary { padding:9px 14px; font-size:12px; color:var(--ink2); white-space:pre-wrap; word-break:break-word; }
.cc-more, .cc-empty { padding:8px 14px; font-size:12px; color:var(--ink3); }
.cc-foot { padding:9px 14px; font-size:11px; color:var(--ink3); border-top:1px solid #EEF1F4; background:#FAFBFC; }
.chat-empty { text-align:center; padding:30px 0; font-size:13px; color:var(--ink3); }
.drawer-body { padding:0 4px 20px; }
.detail-item { border:1px solid var(--line2); border-radius:8px; padding:10px 12px; margin-bottom:10px; }
.di-head { display:flex; justify-content:space-between; gap:8px; font-size:13px; margin-bottom:6px; }
.di-head span { font-size:12px; color:var(--ink3); }
.di-row { display:flex; gap:10px; align-items:center; font-size:12px; color:var(--ink2); padding:3px 0; word-break:break-word; }
.di-row span { flex:none; width:36px; color:var(--ink3); }
.di-row .di-url-label { width:auto; max-width:170px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--ink2); font-weight:600; }
.di-url { font-size:11px; color:var(--ink3); word-break:break-all; margin:2px 0 0 46px; max-height:3.2em; overflow:hidden; }

.raw-json { max-height:280px; overflow:auto; background:#F6F8FA; border:1px solid var(--line2); border-radius:6px; padding:10px; font-size:11px; line-height:1.5; white-space:pre-wrap; word-break:break-all; }
</style>
