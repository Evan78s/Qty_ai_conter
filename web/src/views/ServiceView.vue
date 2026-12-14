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
    <div class="mini-note" style="margin-bottom:12px">当前为<b>只读阶段</b>：四个页签与看板直接读飞书，数字全部由系统算；编辑与新增将在阶段 2 按角色授权位开放。字段显示可用「列设置」勾选，勾选结果只存在本机。</div>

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

      <div v-if="tab === 'push'" class="card" style="margin-top:14px"><div class="card-b">
        <div style="font-weight:600;margin-bottom:8px">飞书推送配置</div>
        <div class="mini-note">推送链路将在阶段 3 接入：管理员可在「模式 A 表驱动」与「模式 B 群卡片」之间切换，用户按「客服 · 飞书推送配置」授权位分权。B 模式只读取客服接待群里机器人推送的卡片，与 A 共用同一张卡片模板和预览条目结构。</div>
      </div></div>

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
          <div class="card-h"><h3>{{ titleOf[tab] }}</h3><div style="display:flex;gap:8px;align-items:center"><span class="mini-note" style="margin:0">共 {{ total }} 条 · 已加载 {{ rows.length }} 条</span><el-button size="small" @click="colDialog = true">列设置</el-button></div></div>
          <div v-if="errorMsg" class="mini-note" style="color:#B4472E;margin:12px 16px">{{ errorMsg }}</div>
          <div class="card-b" style="padding:0;overflow-x:auto">
            <table class="sv-table"><thead><tr><th v-for="c in selectedCols" :key="c">{{ c }}</th></tr></thead><tbody>
              <tr v-for="r in rows" :key="r.id">
                <td v-for="c in selectedCols" :key="c">
                  <a v-if="isLink(c) && cellOf(r, c) && safeUrl(cellOf(r, c))" :href="safeUrl(cellOf(r, c))" target="_blank" rel="noopener noreferrer" class="sv-link">{{ cellOf(r, c) }} ↗</a>
                  <div v-else class="wrap-text" :title="cellOf(r, c) || ''">{{ displayOf(r, c) }}</div>
                </td>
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
const titleOf: Record<string, string> = { queue: '待人工接待队列', kb: 'FAQ 知识库', replies: 'AI 回复记录', deals: '成交记录（预约表）' };
const storeId = computed(() => app.currentStore && app.currentStore !== 'all' ? app.currentStore : 'all');

const rows = ref<any[]>([]);
const total = ref(0); const cursor = ref(0); const hasMore = ref(false);
const columns = ref<{ name: string; type: number }[]>([]);
const config = ref<{ order: string[]; visible: string[]; link: string[] }>({ order: [], visible: [], link: [] });
const semantic = ref<any>({});
const range = ref<{ start: string; end: string; label: string } | null>(null);
const loading = ref(false); const errorMsg = ref(''); const offline = ref(false);
const kpis = ref<any>({ pendingCount: 0, dealTotal: 0, repliesCount: 0, kbCount: 0, monthLabel: '', offline: false });

const period = ref('this'); const customFrom = ref(''); const customTo = ref('');
const colDialog = ref(false); const selectedCols = ref<string[]>([]);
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
watch(tab, () => { if (tab.value !== 'push') { applyDefaultCols(); loadView(true); } });
watch(() => app.currentStore, () => { if (tab.value !== 'push') reload(); });
onMounted(reload);
</script>
<style scoped>
.sv-table { width:100%; border-collapse:collapse; font-size:13px; }
.sv-table th { text-align:left; padding:11px 12px; background:#FAFBF9; white-space:nowrap; }
.sv-table td { padding:10px 12px; border-bottom:1px solid var(--line2); vertical-align:top; }
.sv-table .wrap-text { max-width:clamp(140px,18vw,240px); display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:4; overflow:hidden; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; }
.sv-link { display:inline-block; max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--green); text-decoration:underline; }
</style>
