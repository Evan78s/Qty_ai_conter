<template>
  <div>
    <div class="page-head">
      <div><div class="page-title">总览驾驶舱</div><div class="page-desc">{{ storeLabel }} · 日读「门店每日台账」· 周/月读「门店周月汇总」· 可自定义时间段按日汇总</div></div>
      <div class="toolbar">
        <el-radio-group v-model="period" :disabled="!!dateRange"><el-radio-button value="day">日</el-radio-button><el-radio-button value="week">周</el-radio-button><el-radio-button value="month">月</el-radio-button></el-radio-group>
        <el-date-picker v-model="dateRange" type="daterange" value-format="YYYY-MM-DD" range-separator="至" start-placeholder="开始日期" end-placeholder="结束日期" style="width:250px" :clearable="true" />
        <el-button :type="isLastMonth ? 'primary' : 'default'" :plain="!isLastMonth" @click="setLastMonth">上月</el-button>
        <el-button type="primary" plain :loading="loading" @click="load(true)"><el-icon><Refresh /></el-icon>读取数据</el-button>
        <el-button @click="exportReport"><el-icon><Download /></el-icon>导出日报</el-button>
        <el-button type="primary" @click="openAi"><el-icon><Sparkles /></el-icon>AI 经营解读</el-button>
      </div>
    </div>
    <div class="source-bar" :class="sourceOk ? 'ok' : 'warn'"><span class="dot"></span><span>{{ sourceText }}</span><el-button link type="primary" size="small" @click="openDiagnose" style="margin-left:auto">查看诊断</el-button></div>
    <div v-if="dateRange && dateRange.length === 2" class="range-hint"><b>自定义时间段</b>：{{ dateRange[0] }} 至 {{ dateRange[1] }}（按「门店每日台账」逐日汇总，共 {{ visibleRecords.length }} 条记录）<el-button link type="primary" size="small" style="margin-left:8px" @click="dateRange=null">清除，回到日/周/月</el-button></div>
    <div class="stat-range">📅 统计区间：<b>{{ statRange }}</b><span class="stat-range-sep">·</span>共 {{ visibleRecords.length }} 条记录<span class="stat-range-note">（随上方「日 / 周 / 月 / 自定义时间段」变化）</span></div>
    <div class="grid g4">
      <div v-for="k in kpis" :key="k.lb" class="card kpi">
        <div class="top"><span class="lb">{{ k.lb }}</span><span class="ic">{{ k.ic }}</span></div>
        <div v-if="k.range" class="kpi-range">{{ k.range }}</div>
        <div class="val num">{{ k.v }}</div>
        <div class="ft"><span class="chip flat">{{ k.ft }}</span></div>
      </div>
    </div>
    <div v-if="!visibleRecords.length" style="margin-top:14px;padding:14px;background:var(--gold-l);border-radius:8px;font-size:13px;color:var(--ink2)">当前维度暂无数据。请检查飞书子表绑定，或点「读取数据」重新拉取。</div>
    <div class="grid g2" style="margin-top:16px">
      <div class="card"><div class="card-h"><h3>营业额趋势</h3><el-radio-group v-model="range" size="small"><el-radio-button value="7">近7条</el-radio-button><el-radio-button value="30">全部</el-radio-button></el-radio-group></div><div class="card-b"><div ref="trendEl" class="chart"></div></div></div>
      <div class="card"><div class="card-h"><h3>各门店营业额</h3></div><div class="card-b">
        <div v-for="s in storeRank" :key="s.name" style="display:flex;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid var(--line2)">
          <span class="rank" :class="{top:s.rank===1}">{{ s.rank }}</span>
          <div style="flex:1"><div style="font-weight:600">{{ s.name }}</div><div class="bar-cell" style="margin-top:5px"><div class="bar-track"><div class="bar-fill" :style="{width:s.pct+'%'}"></div></div></div></div>
          <div class="num" style="font-weight:700">¥{{ fmt(s.revenue) }}</div>
        </div>
        <div v-if="!storeRank.length" style="padding:24px;text-align:center;color:var(--ink2)">暂无门店业绩数据</div>
      </div></div>
    </div>
    <div class="grid g2" style="margin-top:16px">
      <div class="card"><div class="card-h"><h3>经营记录（最近 {{ visibleRecords.length }} 条）</h3></div><div class="card-b" style="padding:0">
        <table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr><th v-for="h in ['日期','门店','营业额','字段数']" :key="h" style="text-align:left;padding:11px 12px;background:#FAFBF9">{{h}}</th></tr></thead><tbody>
          <tr v-for="r in shown" :key="r.id"><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{dateOf(r) || r.payload?.['周期'] || '—'}}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{storeNameOf(r.storeId)}}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">¥{{fmt(numOf(r,'总营业额'))}}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{(r.payload?.fields||[]).length}}</td></tr>
        </tbody></table>
        <div v-if="!shown.length" style="padding:20px;text-align:center;color:var(--ink2)">暂无记录</div>
      </div></div>
      <div class="card"><div class="card-h"><h3>今日待办与提醒</h3><span class="tag y">{{ todos.length }} 项待处理</span></div><div class="card-b">
        <div v-for="t in todos" :key="t.title" style="display:flex;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--line2);cursor:pointer" @click="router.push(t.path)">
          <span class="tag" :class="t.tag">{{ t.title }}</span><div style="flex:1;font-size:13px">{{ t.desc }}</div><span style="color:var(--ink3)">→</span>
        </div>
        <div v-if="!todos.length" style="padding:20px;text-align:center;color:var(--ink2)">暂无待办，一切正常。</div>
      </div></div>
    </div>

    <el-drawer v-model="diagOpen" title="数据源诊断" size="560px">
      <div v-if="diagLoading" style="padding:32px;text-align:center;color:var(--ink2)">诊断中…</div>
      <div v-else-if="diag">
        <div class="diag-section"><h4>① 门店表格绑定</h4>
          <div v-if="!diag.bindings?.length" class="diag-bad">没有任何飞书表格绑定。请先到「系统设置 → 门店表格绑定」添加。</div>
          <div v-for="b in diag.bindings" :key="b.id" class="diag-row"><b>{{ b.storeName }}</b> · {{ b.appToken }} · 状态：{{ b.status }}
            <div class="diag-sub">子表映射：{{ Object.keys(b.tableIds||{}).length ? b.tableIds : '（未单独选子表）' }}</div>
            <div v-if="b.lastError" class="diag-bad">上次错误：{{ b.lastError }}</div>
          </div>
        </div>
        <div class="diag-section"><h4>② 门店周月汇总子表（周/月）</h4>
          <template v-if="diag.performance">
            <div :class="diag.performance.tableId ? 'diag-good' : 'diag-bad'">{{ diag.performance.tableId ? `已选子表「${diag.performance.tableName}」(${diag.performance.tableId})` : '未解析到子表' }}</div>
            <div class="diag-sub">记录数：{{ diag.performance.recordCount }} 条 · 字段：{{ (diag.performance.fields||[]).join('、') || '（无）' }}</div>
          </template>
        </div>
        <div class="diag-section"><h4>③ 每日台账子表（日）</h4>
          <template v-if="diag.ledger">
            <div :class="diag.ledger.tableId ? 'diag-good' : 'diag-bad'">{{ diag.ledger.tableId ? `已选子表「${diag.ledger.tableName}」(${diag.ledger.tableId})` : '未解析到子表' }}</div>
            <div class="diag-sub">记录数：{{ diag.ledger.recordCount }} 条 · 字段：{{ (diag.ledger.fields||[]).join('、') || '（无）' }}</div>
          </template>
        </div>
        <div v-if="diag.errors?.length" class="diag-section"><h4>④ 问题与建议</h4><div v-for="(e,i) in diag.errors" :key="i" class="diag-bad">{{ e }}</div></div>
      </div>
      <template #footer><el-button @click="openDiagnose" :loading="diagLoading">重新诊断</el-button><el-button type="primary" @click="diagOpen=false">关闭</el-button></template>
    </el-drawer>

    <el-drawer v-model="aiOpen" title="AI 经营解读" size="440px">
      <div v-if="aiLoading" style="padding:32px;text-align:center;color:var(--ink2)">AI 解读中…</div>
      <div v-else style="background:var(--green-l);padding:14px;border-radius:10px;line-height:1.8;font-size:13px;white-space:pre-wrap">{{ aiResult || '点「开始解读」让 AI 基于当前经营数据给出分析与建议。' }}</div>
      <template #footer><el-button @click="runAi()" :loading="aiLoading">开始解读</el-button><el-button type="primary" @click="aiOpen=false">知道了</el-button></template>
    </el-drawer>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch, onMounted, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { Download, Refresh } from '@element-plus/icons-vue';
import { useAppStore } from '../stores/app';
import { api } from '../api';
import { useChart, axis, formatYuan, yuanPlain } from '../composables';

const router = useRouter(); const app = useAppStore();
const range = ref('7'); const period = ref('day');
const dateRange = ref<string[] | null>(null); // 自定义时间段（YYYY-MM-DD），优先于日/周/月
const aiOpen = ref(false); const aiLoading = ref(false); const aiResult = ref('');
const queueCount = ref(0); const materialCount = ref(0); const postCount = ref(0);
const loading = ref(false); const sourceMeta = ref<any>(null);
const ledgerErr = ref(''); const summaryErr = ref('');
const ledgerOffline = ref<any>(null); const summaryOffline = ref<any>(null);
const diagOpen = ref(false); const diagLoading = ref(false); const diag = ref<any>(null);

// 双数据源：与店铺业绩看板同口径——日读每日台账，周/月读周月汇总按「类型」筛选
const dailyRows = ref<any[]>([]); const summaryRows = ref<any[]>([]);
function typeOf(r: any): string {
  const p = r.payload || {};
  const v = p['类型'] ?? (p.fields || []).find((x: any) => String(x.label).trim() === '类型')?.value;
  return String(v ?? '').trim();
}
// 自定义时间段：精确到日，一律按「门店每日台账」逐日过滤（周月汇总做不到按任意区间）
const inRange = (r: any): boolean => {
  if (!dateRange.value || dateRange.value.length !== 2) return true;
  const d = dateOf(r); if (!d) return false;
  return d >= dateRange.value[0] && d <= dateRange.value[1];
};
const all = computed(() => {
  if (dateRange.value && dateRange.value.length === 2) return dailyRows.value.filter(inRange);
  if (period.value === 'day') return dailyRows.value;
  const want = period.value === 'week' ? '周' : '月';
  return summaryRows.value.filter((r) => typeOf(r).includes(want));
});
const sourceKey = computed(() => (dateRange.value && dateRange.value.length === 2) || period.value === 'day' ? 'ledger' : 'performance');
const sourceName = computed(() => (dateRange.value && dateRange.value.length === 2) || period.value === 'day' ? '门店每日台账' : period.value === 'week' ? '门店周月汇总·周' : '门店周月汇总·月');
const curMeta = computed(() => sourceMeta.value?.[sourceKey.value] || null);
const curErr = computed(() => sourceKey.value === 'ledger' ? ledgerErr.value : summaryErr.value);
const sourceOk = computed(() => !curErr.value && all.value.length > 0);
const sourceDateRange = computed(() => {
  const m = curMeta.value;
  return m?.minDate ? `${m.minDate}${m.maxDate && m.maxDate !== m.minDate ? ' ~ ' + m.maxDate : ''}` : '';
});
const sourceText = computed(() => {
  const realName = curMeta.value?.tableName ? curMeta.value.tableName : sourceName.value;
  const rg = sourceDateRange.value ? `，日期 ${sourceDateRange.value}` : '';
  const offline = sourceKey.value === 'ledger' ? ledgerOffline.value : summaryOffline.value;
  if (offline) {
    const t = offline.at ? new Date(Number(offline.at)).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
    return `⚠️ 离线数据：飞书暂不可用，正显示 ${t} 的只读快照（非实时）— 恢复后点「读取数据」刷新`;
  }
  if (curErr.value) return `数据源：${realName} 读取失败（${curErr.value.slice(0, 40)}）— 点「读取数据」重试`;
  if (sourceMeta.value && curMeta.value?.count && !all.value.length)
    return `数据源：飞书「${realName}」（${curMeta.value.count} 条${rg}），当前分类无匹配数据`;
  return all.value.length ? `数据源：飞书「${realName}」（${all.value.length} 条${rg}）` : '数据源：暂无数据，请检查绑定后点「读取数据」';
});

const storeLabel = computed(() => app.currentStore === 'all' ? '全部门店' : app.stores.find(s=>s.id===app.currentStore)?.name || '全部门店');
function storeNameOf(id: string) { return id ? (app.stores.find((s: any) => s.id === id)?.name || id) : '全部门店'; }
// 统一以「元」为单位、保留两位小数（不再缩写为「万」或取整）
function fmt(n: number) { return formatYuan(n); }
const FIELD_ALIAS: Record<string, string[]> = {
  '总营业额': ['总营业额', '营业额合计', '营业额', '营收', '业绩'],
  '耗卡': ['卡扣合计', '卡扣', '耗卡金额', '耗卡合计', '耗卡'],
  '充值': ['充值金额', '充值合计', '充值总额', '充值收入', '充值'],
};
function numOf(r: any, key: string) {
  const names = FIELD_ALIAS[key] || [key];
  const fs = r.payload?.fields || [];
  for (const n of names) { const f = fs.find((x: any) => String(x.label).trim() === n); if (f) return toNum(f.value); }
  for (const n of names) { const f = fs.find((x: any) => String(x.label).includes(n)); if (f) return toNum(f.value); }
  for (const n of names) { const v = r.payload?.[n]; if (v !== undefined && v !== null && v !== '') return toNum(v); }
  return 0;
}
function toNum(v: any) { return Number(String(v ?? '').replace(/[,，¥\s]/g, '')) || 0; }
// 日期兜底：后端归一化 date 优先，否则从「开始日期/日期」时间戳解析（北京时间 +8）。
function dateOf(r: any): string {
  const v = r.payload?.date || r.payload?.['开始日期'] || r.payload?.['日期'] || '';
  if (v === null || v === undefined || v === '') return '';
  const s = String(v).trim();
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s); const ms = n < 1e11 ? n * 1000 : n;
    return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }
  const m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return s.slice(0, 10);
}

function weekKey(d: string): string {
  const dt = new Date(d); if (isNaN(dt.getTime())) return d;
  const day = (dt.getDay() + 6) % 7; dt.setDate(dt.getDate() - day);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
const monthKey = (d: string) => d.slice(0, 7);
function bucketOf(d: string): string {
  if (period.value === 'month') return monthKey(d);
  if (period.value === 'week') return weekKey(d);
  return d;
}
// 关键修复：只统计「最新一个时间桶」——日=最新一天、周=最新 ISO 周、月=最新自然月。
// 旧版直接用全部历史累加，导致统计区间显示成「最早~最晚」、数据也不对应所选时间段。
// 自定义时间段下 all 已按区间过滤，这里全部纳入；其余模式按最新日期所在桶筛选。
const visibleRecords = computed(() => {
  const filtered = app.currentStore === 'all' ? all.value : all.value.filter((r) => r.storeId === app.currentStore);
  if (dateRange.value && dateRange.value.length === 2) {
    return [...filtered].sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
  }
  const sorted = [...filtered].sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
  const latest = dateOf(sorted[0] || {}); if (!latest) return [];
  const key = bucketOf(latest);
  return filtered.filter((r) => bucketOf(dateOf(r)) === key);
});
const shown = computed(() => range.value === '7' ? visibleRecords.value.slice(0, 7) : visibleRecords.value);
const totals = computed(() => visibleRecords.value.reduce((acc, r) => {
  acc.revenue += numOf(r, '总营业额'); acc.card += numOf(r, '耗卡'); acc.recharge += numOf(r, '充值');
  return acc;
}, { revenue: 0, card: 0, recharge: 0 }));
// 统计区间：自定义时间段显示所选区间；否则显示当前时间桶的真实日期范围
// （日=当天、周=该 ISO 周周一~周日、月=该月月初~月末，按桶边界而非写死今天）
const statRange = computed(() => {
  if (dateRange.value && dateRange.value.length === 2) return `${dateRange.value[0]} ~ ${dateRange.value[1]}`;
  const dates = visibleRecords.value.map((r) => dateOf(r)).filter(Boolean).sort();
  if (!dates.length) return '暂无数据';
  const first = dates[0], last = dates[dates.length - 1];
  if (period.value === 'week') {
    const mon = weekKey(first);
    const dt = new Date(mon); dt.setDate(dt.getDate() + 6);
    const sun = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    return `${mon} ~ ${sun}`;
  }
  if (period.value === 'month') {
    const ym = monthKey(first);
    const [y, m] = ym.split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    return `${ym}-01 ~ ${ym}-${String(lastDay).padStart(2, '0')}`;
  }
  return first === last ? first : `${first} ~ ${last}`;
});
const kpis = computed(() => [
  { lb: '总营业额', v: '¥' + fmt(totals.value.revenue), ic: '💰', ft: `${visibleRecords.value.length} 条记录`, range: statRange.value },
  { lb: '耗卡金额', v: '¥' + fmt(totals.value.card), ic: '💳', ft: '累计', range: '' },
  { lb: '充值金额', v: '¥' + fmt(totals.value.recharge), ic: '📈', ft: '累计', range: '' },
  { lb: '经营记录', v: String(visibleRecords.value.length), ic: '📋', ft: '条', range: '' },
]);
const storeRank = computed(() => {
  const m: Record<string, number> = {};
  for (const r of visibleRecords.value) {
    const name = storeNameOf(r.storeId);
    m[name] = (m[name] || 0) + numOf(r, '总营业额');
  }
  const arr = Object.entries(m).map(([name, revenue]) => ({ name, revenue })).sort((a, b) => b.revenue - a.revenue);
  const max = arr.length ? arr[0].revenue : 1;
  return arr.map((s, i) => ({ ...s, rank: i + 1, pct: max ? s.revenue / max * 100 : 0 }));
});
const todos = computed(() => [
  ...(visibleRecords.value.length === 0 ? [{ title: '数据录入', desc: '当前维度无数据，去核对台账或检查绑定', tag: 'r', path: '/reconcile' }] : []),
  ...(queueCount.value > 0 ? [{ title: 'AI 客服', desc: `${queueCount.value} 条客户消息等待人工回复`, tag: 'r', path: '/service' }] : []),
  ...(materialCount.value === 0 ? [{ title: '内容创作', desc: '素材库为空，去生成营销素材', tag: 'y', path: '/material' }] : []),
  ...(postCount.value === 0 ? [{ title: '发布计划', desc: '暂无发布计划，去安排内容', tag: 'y', path: '/social' }] : []),
]);

const trendEl = ref<HTMLElement | null>(null);
// 趋势图按「当前所选维度的数据集」逐日/逐条聚合计营业额与耗卡，保留走势：
// 自定义时间段=区间内全部台账；日=台账最近14条；周/月=对应汇总最近14条。
const trendSource = computed(() => {
  const rows = app.currentStore === 'all' ? all.value : all.value.filter((r) => r.storeId === app.currentStore);
  return [...rows].sort((a, b) => dateOf(a).localeCompare(dateOf(b))).slice(-14);
});
const { render: renderTrend } = useChart(trendEl, () => {
  const data = trendSource.value;
  const byDate: Record<string, { rev: number; card: number }> = {};
  for (const r of data) {
    const d = dateOf(r) || String(r.payload?.['周期'] || '').slice(0, 10) || '未识别';
    if (!byDate[d]) byDate[d] = { rev: 0, card: 0 };
    byDate[d].rev += numOf(r, '总营业额'); byDate[d].card += numOf(r, '耗卡');
  }
  const dates = Object.keys(byDate).sort();
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v: any) => '¥' + formatYuan(v) },
    legend: { data: ['营业额', '耗卡'], right: 0, textStyle: { fontSize: 11, color: '#6B7B74' } },
    grid: { left: 50, right: 16, top: 30, bottom: 24 },
    xAxis: { type: 'category', data: dates.length ? dates.map((d) => d.slice(5)) : ['无数据'], ...axis },
    yAxis: { type: 'value', ...axis },
    series: [
      { name: '营业额', type: 'line', smooth: true, data: dates.map((d) => byDate[d].rev), lineStyle: { color: '#2E7D6B', width: 2.5 }, itemStyle: { color: '#2E7D6B' }, areaStyle: { color: 'rgba(46,125,107,.12)' } },
      { name: '耗卡', type: 'line', smooth: true, data: dates.map((d) => byDate[d].card), lineStyle: { color: '#C9A227', width: 2 }, itemStyle: { color: '#C9A227' } },
    ],
  };
});
function redrawAll() { nextTick(() => renderTrend()); }
watch([range], redrawAll);
watch(dateRange, redrawAll);
watch(period, () => {
  redrawAll();
  const empty = period.value === 'day' ? !dailyRows.value.length : !summaryRows.value.length;
  if (empty && !loading.value) load();
});
watch(() => app.currentStore, () => { if (!loading.value) load(); else redrawAll(); });

// 「上月」快捷按钮：一键设为上一个自然月 1 号 ~ 月末，再点一次取消
function lastMonthBounds(): [string, string] {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const last = new Date(now.getFullYear(), now.getMonth(), 0);
  const f = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return [f(first), f(last)];
}
const isLastMonth = computed(() => {
  if (!dateRange.value || dateRange.value.length !== 2) return false;
  const lm = lastMonthBounds();
  return dateRange.value[0] === lm[0] && dateRange.value[1] === lm[1];
});
function setLastMonth() {
  const [s, e] = lastMonthBounds();
  if (isLastMonth.value) { dateRange.value = null; return; }
  dateRange.value = [s, e];
  if (!dailyRows.value.length && !loading.value) load();
}

async function load(force = false) {
  if (loading.value) return;
  loading.value = true;
  ledgerErr.value = ''; summaryErr.value = '';
  ledgerOffline.value = null; summaryOffline.value = null;
  try { sourceMeta.value = await api.bizRemoteMeta(app.currentStore); }
  catch { sourceMeta.value = null; }
  // 两表独立读取：日严格用台账；周/月用周月汇总并按类型筛选
  try {
    const rows: any = await api.bizRemote('ledger', app.currentStore);
    dailyRows.value = rows;
    if (rows?.__offline) ledgerOffline.value = { at: rows.__offlineAt, err: rows.__offlineErr };
  } catch (e: any) { dailyRows.value = []; ledgerErr.value = e?.message || '读取失败'; }
  try {
    const rows: any = await api.bizRemote('performance', app.currentStore);
    summaryRows.value = rows;
    if (rows?.__offline) summaryOffline.value = { at: rows.__offlineAt, err: rows.__offlineErr };
  } catch (e: any) { summaryRows.value = []; summaryErr.value = e?.message || '读取失败'; }
  try {
    const [q, mat, posts] = await Promise.all([
      api.bizList('service_queue'), api.bizList('material'), api.bizList('social_post'),
    ]);
    queueCount.value = q.filter((x: any) => x.status !== 'done').length;
    materialCount.value = mat.length; postCount.value = posts.length;
  } catch { /* 待办数据不影响经营数据 */ }
  redrawAll();
  loading.value = false;
  if (force) ElMessage.success('数据已重新读取');
}
async function openDiagnose() {
  diagOpen.value = true; diagLoading.value = true; diag.value = null;
  try { diag.value = await api.bizRemoteDiagnose(app.currentStore); }
  catch (e: any) { ElMessage.error(e?.message || '诊断失败'); }
  finally { diagLoading.value = false; }
}
onMounted(load);

function openAi() { aiOpen.value = true; }
async function runAi() {
  if (!visibleRecords.value.length) return ElMessage.warning('请先录入对账数据');
  aiLoading.value = true; aiResult.value = '';
  try {
    const summary = visibleRecords.value.slice(0, 10).map((r) => `${dateOf(r) || r.payload?.['周期'] || ''} ${storeNameOf(r.storeId)} 营业额${yuanPlain(numOf(r, '总营业额'))}`).join('；');
    const data = await api.aiChat({
      prompt: `以下是门店近期经营数据：${summary}。合计营业额 ¥${yuanPlain(totals.value.revenue)}，耗卡 ¥${yuanPlain(totals.value.card)}，充值 ¥${yuanPlain(totals.value.recharge)}。请给出经营分析与 3 条可执行建议。`,
      system: '你是养生馆连锁运营顾问，分析基于数据、建议具体可执行，中文，简洁。',
      scene: 'reconcile',
    });
    aiResult.value = data.content;
  } catch (e: any) {
    if ((e.message || '').includes('Key')) ElMessage.warning('请先到「AI 模型与密钥」配置 Key');
    else ElMessage.error(e.message || '解读失败');
  } finally { aiLoading.value = false; }
}
function exportReport() {
  if (!visibleRecords.value.length) return ElMessage.warning('暂无数据可导出');
  const head = '日期,门店,营业额,耗卡,充值,字段数';
  const rows = visibleRecords.value.map((r) => [dateOf(r) || r.payload?.['周期'] || '', storeNameOf(r.storeId), yuanPlain(numOf(r, '总营业额')), yuanPlain(numOf(r, '耗卡')), yuanPlain(numOf(r, '充值')), (r.payload?.fields || []).length]
    .map((x) => `"${String(x).replace(/"/g, '""')}"`).join(','));
  const blob = new Blob(['\ufeff' + [head, ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = `经营日报_${new Date().toISOString().slice(0, 10)}.csv`; a.click();
  URL.revokeObjectURL(url);
  ElMessage.success('已导出经营日报 CSV');
}
</script>
<style scoped>
.range-hint { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--ink2); background: var(--gold-l); border-radius: 7px; padding: 8px 12px; margin-bottom: 10px; }
.stat-range { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 12px; color: var(--ink2); background: #FAFBF9; border: 1px solid var(--line2); border-radius: 7px; padding: 8px 12px; margin-bottom: 12px; }
.stat-range b { color: var(--ink); font-weight: 700; }
.stat-range-sep { color: var(--line2); }
.stat-range-note { color: var(--ink3); font-size: 11px; }
.kpi-range { font-size: 10px; color: var(--ink3); margin-top: 5px; line-height: 1.4; }
.source-bar { display: flex; align-items: center; gap: 8px; font-size: 12px; padding: 9px 12px; border-radius: 7px; margin-bottom: 14px; }
.source-bar .dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 8px; }
.source-bar.ok { background: var(--green-l); color: #2E7D6B; } .source-bar.ok .dot { background: #2E7D6B; }
.source-bar.warn { background: #FDF3E7; color: #9A6B12; } .source-bar.warn .dot { background: #D98A1F; }
.diag-section { margin-bottom: 18px; }
.diag-section h4 { font-size: 13px; margin: 0 0 8px; color: var(--ink); }
.diag-row { font-size: 12px; padding: 8px 0; border-bottom: 1px solid var(--line2); line-height: 1.6; }
.diag-sub { font-size: 11px; color: var(--ink2); line-height: 1.7; word-break: break-all; }
.diag-good { font-size: 12px; color: #2E7D6B; background: var(--green-l); padding: 7px 10px; border-radius: 6px; margin-bottom: 6px; }
.diag-bad { font-size: 12px; color: #B4472E; background: #FCEDE9; padding: 7px 10px; border-radius: 6px; margin-bottom: 6px; line-height: 1.6; }
</style>
