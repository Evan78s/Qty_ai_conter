<template>
  <div>
    <div class="page-head">
      <div><div class="page-title">店铺业绩看板</div><div class="page-desc">日读「门店每日台账」· 周/月读「门店周月汇总」按类型筛选</div></div>
      <div class="toolbar">
        <el-radio-group v-model="period" :disabled="!!dateRange"><el-radio-button value="day">日</el-radio-button><el-radio-button value="week">周</el-radio-button><el-radio-button value="month">月</el-radio-button></el-radio-group>
        <el-date-picker v-model="dateRange" type="daterange" value-format="YYYY-MM-DD" range-separator="至" start-placeholder="开始日期" end-placeholder="结束日期" style="width:250px" :clearable="true" />
        <el-button :type="isLastMonth ? 'primary' : 'default'" :plain="!isLastMonth" @click="setLastMonth">上月</el-button>
        <el-button type="primary" plain :loading="loading" @click="load(true)"><el-icon><Refresh /></el-icon>读取数据</el-button>
        <el-button @click="openDiagnose"><el-icon><Tools /></el-icon>数据源诊断</el-button>
        <el-button type="primary" @click="openAi"><el-icon><Sparkles /></el-icon>AI 对账核对</el-button>
      </div>
    </div>
    <div class="source-bar" :class="sourceOk ? 'ok' : 'warn'">
      <span class="dot"></span>
      <span>{{ sourceText }}</span>
      <el-button link type="primary" size="small" @click="openDiagnose" style="margin-left:auto">查看诊断</el-button>
    </div>
    <div v-if="dateRange && dateRange.length === 2" class="range-hint">
      <b>自定义时间段</b>：{{ dateRange[0] }} 至 {{ dateRange[1] }}（按「门店每日台账」逐日汇总，共 {{ all.length }} 条记录）
      <el-button link type="primary" size="small" style="margin-left:8px" @click="dateRange=null">清除，回到日/周/月</el-button>
    </div>
    <div v-if="detected.length" class="field-hint">已识别字段：{{ detected.join('、') }}　<span v-if="missingHint">· {{ missingHint }}</span></div>

    <div class="grid g4">
      <div v-for="k in kpis" :key="k.lb" class="card kpi"><div class="top"><span class="lb">{{ k.lb }}</span><span class="ic">📊</span></div><div class="val num">{{ k.v }}</div><div class="ft"><span class="chip flat">{{ k.ft }}</span></div></div>
    </div>

    <div class="grid g2" style="margin-top:16px">
      <div class="card"><div class="card-h">
        <h3>营业额趋势波形图</h3>
        <el-radio-group v-model="klineUnit" size="small"><el-radio-button value="day">按日</el-radio-button><el-radio-button value="week">按周</el-radio-button><el-radio-button value="month">按月</el-radio-button></el-radio-group>
      </div><div class="card-b"><div ref="klineEl" class="chart"></div>
        <div class="chart-note">取自「门店每日台账」日数据，按日 / 周 / 月聚合成平滑趋势波形；可直观看出营业额的起伏走势</div>
      </div></div>
      <div class="card"><div class="card-h"><h3>新增人数构成</h3><span class="page-desc">{{ periodLabel }}汇总</span></div><div class="card-b"><div ref="addEl" class="chart"></div></div></div>
    </div>

    <div class="grid g2" style="margin-top:16px">
      <div class="card"><div class="card-h"><h3>好评占比</h3><span class="page-desc">好评合计 ÷ 到店人数</span></div><div class="card-b"><div ref="goodEl" class="chart"></div></div></div>
      <div class="card"><div class="card-h"><h3>营业额与耗卡趋势</h3><span class="page-desc">{{ periodLabel }}走势</span></div><div class="card-b"><div ref="trendEl" class="chart"></div></div></div>
    </div>

    <div class="card" style="margin-top:16px">
      <div class="card-h"><h3>门店每日台账 · 明细记录</h3>
        <div class="col-actions">
          <span class="page-desc">共 {{ ledgerDetail.length }} 条 · 显示 {{ cols.visibleColumns.value.length }}/{{ cols.allColumns.value.length }} 字段</span>
          <el-popover placement="bottom-end" :width="290" trigger="click">
            <template #reference><el-button size="small"><el-icon><Tools /></el-icon>列设置</el-button></template>
            <div class="col-panel">
              <div class="col-panel-h"><b>显示字段</b><span>最多 9 列 · 加一先隐藏一</span></div>
              <div class="col-ops">
                <el-button link type="primary" size="small" @click="cols.selectAll()">全选</el-button>
                <el-button link size="small" @click="cols.clearAll()">清空</el-button>
                <el-button link size="small" @click="cols.resetAuto()">按排版推荐</el-button>
              </div>
              <div class="col-list">
                <el-checkbox v-for="c in cols.allColumns.value" :key="c" :model-value="cols.selected.value.includes(c)" @change="onToggle(c)">{{ c }}</el-checkbox>
                <div v-if="!cols.allColumns.value.length" class="page-desc">暂无字段，点「读取数据」拉取台账</div>
              </div>
            </div>
          </el-popover>
        </div>
      </div>
      <div class="card-b" style="padding:0">
        <div class="table-scroll">
          <table class="detail-table">
            <thead><tr>
              <th>日期</th><th>门店</th>
              <th v-for="c in cols.visibleColumns.value" :key="c">{{ c }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="(r,i) in ledgerDetail" :key="i">
                <td class="nowrap">{{ dateOf(r) || '—' }}</td>
                <td class="nowrap">{{ storeNameOf(r.storeId) }}</td>
                <td v-for="c in cols.visibleColumns.value" :key="c" :class="cols.isMoney(c) ? 'num' : ''">{{ cols.valueOf(r, c) }}</td>
              </tr>
              <tr v-if="!ledgerDetail.length"><td :colspan="cols.visibleColumns.value.length + 2" style="text-align:center;padding:24px;color:var(--ink2)">暂无台账数据，点「读取数据」拉取</td></tr>
            </tbody>
            <tfoot v-if="ledgerDetail.length"><tr>
              <td colspan="2" style="text-align:right;padding:10px 12px;font-weight:700">合计（{{ ledgerDetail.length }} 条）</td>
              <td v-for="c in cols.visibleColumns.value" :key="c" :class="cols.isMoney(c) ? 'num' : ''" style="padding:10px 12px">
                {{ cols.isMoney(c) ? '¥' + fmt(cols.sumOf(ledgerDetail, c)) : cols.sumOf(ledgerDetail, c) || '—' }}
              </td>
            </tr></tfoot>
          </table>
        </div>
      </div>
    </div>

    <div class="grid g2" style="margin-top:16px">
      <div class="card"><div class="card-h"><h3>各门店业绩对比</h3><el-select v-model="metric" size="small" style="width:130px"><el-option label="总营业额" value="revenue"/><el-option label="耗卡金额" value="card"/><el-option label="充值金额" value="recharge"/></el-select></div><div class="card-b">
        <div v-for="(s,i) in ranked" :key="s.name" style="display:flex;align-items:center;gap:12px;padding:11px 0;border-bottom:1px solid var(--line2)">
          <span class="rank" :class="{top:i===0}">{{ i+1 }}</span><div style="width:110px;font-size:13px">{{ s.name }}</div>
          <div class="bar-cell" style="flex:1"><div class="bar-track"><div class="bar-fill" :style="{width:(max?(s as any)[metric]/max*100:0)+'%'}"></div></div></div>
          <div class="num" style="font-weight:700;min-width:80px;text-align:right">¥{{ fmt((s as any)[metric]) }}</div>
        </div>
        <div v-if="!ranked.length" style="padding:24px;text-align:center;color:var(--ink2)">暂无数据</div>
      </div></div>
      <div class="card"><div class="card-h"><h3>客户来源渠道</h3></div><div class="card-b" style="padding:0">
        <table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr><th style="text-align:left;padding:11px 12px;background:#FAFBF9">渠道</th><th style="text-align:left;padding:11px 12px;background:#FAFBF9">识别金额</th></tr></thead><tbody>
          <tr v-for="c in channels" :key="c.name"><td style="padding:10px 12px;border-bottom:1px solid var(--line2)">{{c.name}}</td><td style="padding:10px 12px;border-bottom:1px solid var(--line2)">¥{{fmt(c.value)}}</td></tr>
        </tbody></table>
        <div v-if="!channels.length" style="padding:20px;text-align:center;color:var(--ink2)">对账文本中含「微信/支付宝/现金/美团/抖音」等渠道时可识别</div>
      </div></div>
    </div>

    <el-drawer v-model="aiOpen" title="AI 对账核对 · 确定性口径" size="620px">
      <div class="chk-bar">
        <span class="mini-note">核对月份</span>
        <el-date-picker v-model="checkMonth" type="month" value-format="YYYY-MM" style="width:132px" :clearable="false" />
        <span class="mini-note">{{ app.currentStore === 'all' ? '全部门店' : storeNameOf(app.currentStore) }}</span>
        <el-button size="small" type="primary" :loading="aiLoading" @click="runAi" style="margin-left:auto">开始核对</el-button>
      </div>
      <div class="chk-note">按「门店每日台账」全量重算 ISO 周 / 自然月，与「门店周月汇总」现有行逐列比对；<b>数字全部由系统算出</b>，AI 只把差异讲成人话，不参与计算。</div>
      <div v-if="aiLoading" style="padding:32px;text-align:center;color:var(--ink2)">正在读取日表全量并按 ISO 周 / 自然月重算…</div>
      <template v-else-if="checkResult">
        <div class="chk-kpis">
          <div><span>日表有效行</span><b>{{ checkResult.ledgerRows }}</b></div>
          <div><span>应有周期</span><b>{{ checkResult.periods }}</b></div>
          <div><span>差异项</span><b :class="checkResult.diffs?.length ? 'bad' : 'good'">{{ checkResult.diffs?.length || 0 }}</b></div>
          <div><span>多余/重复行</span><b :class="checkResult.extra?.length ? 'bad' : 'good'">{{ checkResult.extra?.length || 0 }}</b></div>
        </div>
        <div class="chk-h">差异明细（{{ checkResult.diffs?.length || 0 }}）</div>
        <div v-if="!checkResult.diffs?.length" class="chk-ok">✓ 该月汇总行与日表重算结果一致，无需修复</div>
        <div v-else class="chk-scroll"><table class="chk-table">
          <thead><tr><th>周期</th><th>字段</th><th>现值</th><th>应为</th><th>差额</th></tr></thead>
          <tbody><tr v-for="(d,i) in checkResult.diffs" :key="i">
            <td>{{ d.period }}</td><td>{{ d.col }}</td><td class="num">{{ d.current }}</td><td class="num">{{ d.expected }}</td><td class="num" :class="Number(d.delta) > 0 ? 'up' : 'down'">{{ d.delta }}</td>
          </tr></tbody>
        </table></div>
        <template v-if="checkResult.extra?.length">
          <div class="chk-h">范围内多余 / 重复汇总行（{{ checkResult.extra.length }}）</div>
          <div v-for="e in checkResult.extra" :key="e.recordId" class="chk-extra">{{ e.period }} · 记录 {{ e.recordId }}</div>
        </template>
        <div class="chk-h">AI 说明（不参与计算）</div>
        <div class="chk-ai">{{ aiResult || 'AI 说明暂不可用，不影响上方核对结果。' }}</div>
      </template>
      <div v-else style="padding:28px;text-align:center;color:var(--ink2)">选好月份后点「开始核对」。想修 11 月错账，就把月份切到 2026-11。</div>
      <template #footer>
        <el-button @click="aiOpen=false">关闭</el-button>
        <el-button type="primary" :disabled="!canFix" :loading="fixing" @click="fixMonth">重算当月并写入汇总</el-button>
      </template>
    </el-drawer>

    <el-drawer v-model="diagOpen" title="数据源诊断" size="560px">
      <div v-if="diagLoading" style="padding:32px;text-align:center;color:var(--ink2)">诊断中…</div>
      <div v-else-if="diag">
        <div class="diag-section">
          <h4>① 门店表格绑定</h4>
          <div v-if="!diag.bindings?.length" class="diag-bad">没有任何飞书表格绑定。请先到「系统设置 → 门店表格绑定」添加。</div>
          <div v-for="b in diag.bindings" :key="b.id" class="diag-row">
            <b>{{ b.storeName }}</b> · {{ b.appToken }} · 状态：{{ b.status }}
            <div class="diag-sub">子表映射：{{ Object.keys(b.tableIds||{}).length ? b.tableIds : '（未单独选子表）' }}</div>
            <div v-if="b.lastError" class="diag-bad">上次错误：{{ b.lastError }}</div>
          </div>
        </div>
        <div class="diag-section">
          <h4>② 门店周月汇总子表（周/月）</h4>
          <template v-if="diag.performance">
            <div :class="diag.performance.tableId ? 'diag-good' : 'diag-bad'">
              {{ diag.performance.tableId ? `已选子表「${diag.performance.tableName}」(${diag.performance.tableId})` : '未解析到子表' }}
            </div>
            <div class="diag-sub">记录数：{{ diag.performance.recordCount }} 条</div>
            <div class="diag-sub">字段：{{ (diag.performance.fields||[]).join('、') || '（无）' }}</div>
            <div v-if="diag.performance.sample?.length" class="diag-sub">样本：{{ JSON.stringify(diag.performance.sample[0]).slice(0,240) }}</div>
            <div v-if="diag.performance.candidateTables?.length" class="diag-sub">可选子表：{{ diag.performance.candidateTables.map((t:any)=>t.name).join('、') }}</div>
          </template>
        </div>
        <div class="diag-section">
          <h4>③ 每日对账子表</h4>
          <template v-if="diag.ledger">
            <div :class="diag.ledger.tableId ? 'diag-good' : 'diag-bad'">
              {{ diag.ledger.tableId ? `已选子表「${diag.ledger.tableName}」(${diag.ledger.tableId})` : '未解析到子表' }}
            </div>
            <div class="diag-sub">记录数：{{ diag.ledger.recordCount }} 条 · 字段：{{ (diag.ledger.fields||[]).join('、') || '（无）' }}</div>
          </template>
        </div>
        <div v-if="diag.errors?.length" class="diag-section">
          <h4>④ 问题与建议</h4>
          <div v-for="(e,i) in diag.errors" :key="i" class="diag-bad">{{ e }}</div>
        </div>
      </div>
      <template #footer>
        <el-button @click="openDiagnose" :loading="diagLoading">重新诊断</el-button>
        <el-button type="primary" @click="diagOpen=false">关闭</el-button>
      </template>
    </el-drawer>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch, onMounted, nextTick } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Tools, Refresh } from '@element-plus/icons-vue';
import { useAppStore } from '../stores/app';
import { api } from '../api';
import { useChart, axis, useTableColumns, MAX_TABLE_COLUMNS, formatYuan } from '../composables';

const app = useAppStore();
const period = ref('day'); const klineUnit = ref('week'); const metric = ref('revenue');
const dateRange = ref<string[] | null>(null); // 自定义时间段（YYYY-MM-DD），优先于日/周/月
const aiOpen = ref(false); const aiLoading = ref(false); const aiResult = ref('');
// 核对抽屉：确定性口径（后端算数），AI 只转述差异
const checkMonth = ref(''); const checkResult = ref<any>(null); const fixing = ref(false);
const canFix = computed(() => !!checkResult.value && ((checkResult.value.diffs?.length || 0) > 0 || (checkResult.value.extra?.length || 0) > 0));
// 双数据源：日维度读「门店每日台账」，周/月维度读「门店周月汇总」并按「类型」字段筛选
const dailyRows = ref<any[]>([]);   // 门店每日台账（日数据，严格来自该表）
const summaryRows = ref<any[]>([]); // 门店周月汇总（含周/月两类，按「类型」区分）
const loading = ref(false);         // 「读取数据」按钮 loading，防并发
const sourceMeta = ref<any>(null);  // 后端返回的真实子表名/条数/日期范围
const ledgerErr = ref(''); const summaryErr = ref('');
const ledgerOffline = ref<any>(null);  // 飞书故障降级：{ at, err } 或 null
const summaryOffline = ref<any>(null);
const diagOpen = ref(false); const diagLoading = ref(false); const diag = ref<any>(null);

// 「类型」字段值：周月汇总表用「周」/「月」区分两类统计
function typeOf(r: any): string {
  const p = r.payload || {};
  const v = p['类型'] ?? (p.fields || []).find((x: any) => String(x.label).trim() === '类型')?.value;
  return String(v ?? '').trim();
}
// 当前使用的记录集：
// ① 选了自定义时间段 → 一律按「门店每日台账」逐日过滤（时间段要精确到日，周月汇总做不到）；
// ② 否则 日=每日台账；周/月=周月汇总里「类型=周/月」的行。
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
const sourceName = computed(() => {
  if ((dateRange.value && dateRange.value.length === 2) || period.value === 'day') return '门店每日台账';
  return period.value === 'week' ? '门店周月汇总·周' : '门店周月汇总·月';
});
const curMeta = computed(() => sourceMeta.value?.[sourceKey.value] || null);
const curErr = computed(() => sourceKey.value === 'ledger' ? ledgerErr.value : summaryErr.value);
const sourceOk = computed(() => !curErr.value && all.value.length > 0);
const sourceDateRange = computed(() => {
  const m = curMeta.value;
  return m?.minDate ? `${m.minDate}${m.maxDate && m.maxDate !== m.minDate ? ' ~ ' + m.maxDate : ''}` : '';
});
const sourceText = computed(() => {
  const realName = curMeta.value?.tableName ? curMeta.value.tableName : sourceName.value;
  const range = sourceDateRange.value ? `，日期 ${sourceDateRange.value}` : '';
  const offline = sourceKey.value === 'ledger' ? ledgerOffline.value : summaryOffline.value;
  if (offline) {
    const t = offline.at ? new Date(Number(offline.at)).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
    return `⚠️ 离线数据：飞书暂不可用，正显示 ${t} 的只读快照（非实时）— 恢复后点「读取数据」刷新`;
  }
  if (curErr.value) return `数据源：${realName} 读取失败（${curErr.value.slice(0, 40)}）— 点「读取数据」重试`;
  if (sourceMeta.value && curMeta.value?.count && !all.value.length)
    return `数据源：飞书「${realName}」（${curMeta.value.count} 条${range}），当前分类无匹配数据`;
  return all.value.length
    ? `数据源：飞书「${realName}」（${all.value.length} 条${range}）`
    : '数据源：暂无数据，请检查绑定后点「读取数据」';
});

// 字段别名：按精确优先、包含兜底匹配飞书子表列名。越具体的名字放越前。
const F: Record<string, string[]> = {
  revenue: ['总营业额', '营业额合计', '营业额', '营收', '业绩'],
  card: ['卡扣金额', '卡扣合计', '卡扣', '耗卡金额', '耗卡合计', '耗卡'],
  practical: ['实操总金额', '实操合计', '实操'],
  visit: ['总到店人数', '到店人数', '到店客数', '到店', '客流量'],
  good: ['好评合计', '好评数', '好评'],
  renew: ['老客续卡人数', '老客续卡', '续卡人数', '续卡'],
  meituan: ['美团充值新增人数', '美团充值新增', '美团新增', '美团充值', '美团'],
  overseas: ['境外充值新增人数', '境外充值新增', '境外新增', '境外充值', '境外'],
  recharge: ['充值金额', '充值合计', '充值总额', '充值收入'],
  // 收款渠道金额（与上面的人数口径分开，避免饼图/明细串味）
  meituanPay: ['美团收款金额', '美团收款', '美团支付'],
  codePay: ['收款码收款', '收款码金额', '收款码'],
  posPay: ['Pos收款', 'POS收款', 'pos收款', 'POS机收款', '刷卡收款', 'POS'],
};
const LABEL: Record<string, string> = {
  revenue: '总营业额', card: '耗卡', visit: '到店人数', good: '好评合计',
  renew: '老客续卡人数', meituan: '美团充值新增人数', overseas: '境外充值新增人数', recharge: '充值金额', practical: '实操总金额',
  meituanPay: '美团收款', codePay: '收款码收款', posPay: 'Pos收款',
};

// 明细固定取「门店每日台账」日数据：按门店 + 自定义时间段过滤，日期倒序（最新在上）
const ledgerDetail = computed(() => {
  let rows = app.currentStore === 'all' ? dailyRows.value : dailyRows.value.filter((r) => r.storeId === app.currentStore);
  if (dateRange.value && dateRange.value.length === 2) rows = rows.filter(inRange);
  return [...rows].sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
});
// 列显示设置：全字段可选、按屏幕排版自动分配默认列数、用户勾选持久化
const PREFERRED_COLS = ['实操总金额', '卡扣金额', '充值金额', '总营业额', '美团收款', '收款码收款', 'Pos收款', '总到店人数', '境外'];
const cols = useTableColumns({
  storageKey: 'yyh.store.columns.v1',
  records: ledgerDetail,
  fieldsOf: (r: any) => (r.payload?.fields || []).map((f: any) => ({ label: String(f.label ?? '').trim(), value: f.value })),
  preferred: PREFERRED_COLS,
});
function onToggle(c: string) { if (!cols.toggle(c)) ElMessage.warning(`最多显示 ${MAX_TABLE_COLUMNS} 列，请先隐藏一个字段再勾选新字段`); }
function toNum(v: any): number { return Number(String(v ?? '').replace(/[,，¥\s]/g, '')) || 0; }
function fieldVal(r: any, names: string[]): number {
  const fs = r.payload?.fields || [];
  for (const n of names) { const f = fs.find((x: any) => String(x.label).trim() === n); if (f) return toNum(f.value); }
  for (const n of names) { const f = fs.find((x: any) => String(x.label).includes(n)); if (f) return toNum(f.value); }
  for (const n of names) { const v = r.payload?.[n]; if (v !== undefined && v !== null && v !== '') return toNum(v); }
  return 0;
}
const sumF = (rows: any[], key: string) => rows.reduce((s, r) => s + fieldVal(r, F[key]), 0);
// 日期兼容：后端归一化的 payload.date 优先；否则从原始字段取（开始日期/日期，秒或毫秒时间戳）。
// 固定按北京时间(+8)换算，与后端口径一致，避免服务器时区导致差一天。
function toDateStr(v: any): string {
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
function dateOf(r: any): string {
  if (r.payload?.date) return toDateStr(r.payload.date);
  const p = r.payload || {};
  return toDateStr(p['开始日期'] || p['日期'] || '');
}
function storeNameOf(id: string) { return id ? (app.stores.find((s: any) => s.id === id)?.name || id) : '全部门店'; }
// 统一以「元」为单位、保留两位小数（不再缩写为「万」或取整）
function fmt(n: number) { return formatYuan(n); }
function weekKey(d: string): string {
  const dt = new Date(d); if (isNaN(dt.getTime())) return d;
  const day = (dt.getDay() + 6) % 7; dt.setDate(dt.getDate() - day);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
const monthKey = (d: string) => d.slice(0, 7);

// 已识别字段（便于核对列名是否对上）
const detected = computed(() => {
  const f = all.value.find((r) => (r.payload?.fields || []).length)?.payload?.fields || [];
  return f.map((x: any) => String(x.label).trim()).filter(Boolean).slice(0, 24);
});
const missingHint = computed(() => {
  if (!detected.value.length) return '';
  const miss = Object.keys(F).filter((k) => !detected.value.some((d: string) => F[k].some((n) => d.includes(n) || n.includes(d))));
  return miss.length ? `未匹配到：${miss.map((k) => LABEL[k]).join('、')}（列名不同可告诉我调整）` : '';
});

const filtered = computed(() => app.currentStore === 'all' ? all.value : all.value.filter((r) => r.storeId === app.currentStore));
// K 线固定取「门店每日台账」的日数据（开高低收需要日粒度），不受日/周/月切换影响
const dailyFiltered = computed(() => app.currentStore === 'all' ? dailyRows.value : dailyRows.value.filter((r) => r.storeId === app.currentStore));
// 日维度显示台账里实际取到的日期，不再写死"今日"——避免台账最新数据不是当天时误导
const currentDate = computed(() => {
  const sorted = [...dailyFiltered.value].filter((r) => !!dateOf(r)).sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
  return dateOf(sorted[0] || {});
});
const periodLabel = computed(() => {
  if (dateRange.value && dateRange.value.length === 2) return '本时段';
  if (period.value === 'day') return currentDate.value ? currentDate.value.slice(5) : '当日';
  return period.value === 'week' ? '本周' : '本月';
});
function bucketOf(d: string): string {
  if (period.value === 'month') return monthKey(d);
  if (period.value === 'week') return weekKey(d);
  return d;
}
const currentBucket = computed(() => {
  // 自定义时间段：整个区间全部记录都算进来（all 已按日期过滤）
  if (dateRange.value && dateRange.value.length === 2) return filtered.value;
  const sorted = [...filtered.value].sort((a, b) => dateOf(b).localeCompare(dateOf(a)));
  const latest = dateOf(sorted[0] || {}); if (!latest) return [];
  const key = bucketOf(latest);
  return filtered.value.filter((r) => bucketOf(dateOf(r)) === key);
});
const goodRate = computed(() => {
  const v = sumF(currentBucket.value, 'visit');
  return v > 0 ? Math.round(sumF(currentBucket.value, 'good') / v * 1000) / 10 : 0;
});
const kpis = computed(() => {
  const rows = currentBucket.value;
  return [
    { lb: periodLabel.value + '总营业额', v: '¥' + fmt(sumF(rows, 'revenue')), ft: `${rows.length} 条记录` },
    { lb: periodLabel.value + '耗卡', v: '¥' + fmt(sumF(rows, 'card')), ft: '耗卡金额' },
    { lb: periodLabel.value + '到店人数', v: String(Math.round(sumF(rows, 'visit'))), ft: '人' },
    { lb: periodLabel.value + '好评率', v: goodRate.value + '%', ft: '好评/到店' },
  ];
});
const ranked = computed(() => {
  const m: Record<string, any> = {};
  for (const r of filtered.value) {
    const name = storeNameOf(r.storeId);
    if (!m[name]) m[name] = { name, revenue: 0, card: 0, recharge: 0 };
    m[name].revenue += fieldVal(r, F.revenue); m[name].card += fieldVal(r, F.card); m[name].recharge += fieldVal(r, F.recharge);
  }
  return Object.values(m).sort((a: any, b: any) => b.revenue - a.revenue);
});
const max = computed(() => Math.max(1, ...ranked.value.map((s: any) => s[metric.value] || 0)));
const channels = computed(() => {
  const m: Record<string, number> = {};
  for (const r of filtered.value) {
    for (const part of String(r.payload?.text || '').split(/[｜,，]/)) {
      const mm = part.match(/(微信|支付宝|现金|美团|抖音|银行卡|其他)\s*[:：]?\s*([\d,]+)/);
      if (mm) m[mm[1]] = (m[mm[1]] || 0) + Number(mm[2].replace(/,/g, ''));
    }
  }
  return Object.entries(m).map(([name, value]) => ({ name, value }));
});
// 波形趋势数据：按日/周/月聚合每日台账的营业额（合计），形成平滑走势
const klineData = computed(() => {
  const g: Record<string, number> = {};
  for (const r of dailyFiltered.value) {
    const d = dateOf(r); if (!d) continue;
    const k = klineUnit.value === 'month' ? monthKey(d) : klineUnit.value === 'week' ? weekKey(d) : d;
    g[k] = (g[k] || 0) + fieldVal(r, F.revenue);
  }
  const points = Object.keys(g).sort().map((k) => ({ key: k, value: g[k] }));
  // 自定义时间段完整显示区间内所有点；常规模式只取最近 30 个避免过密
  return (dateRange.value && dateRange.value.length === 2) ? points : points.slice(-30);
});

const klineEl = ref<HTMLElement|null>(null); const addEl = ref<HTMLElement|null>(null);
const goodEl = ref<HTMLElement|null>(null); const trendEl = ref<HTMLElement|null>(null);
const renders: Array<() => void> = [];
const rKline = useChart(klineEl, () => {
  const d = klineData.value;
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v: any) => '¥' + formatYuan(v) },
    grid: { left: 56, right: 16, top: 20, bottom: 30 },
    xAxis: { type: 'category', boundaryGap: false, data: d.length ? d.map((x) => x.key) : ['无数据'], ...axis, axisLabel: { ...axis.axisLabel, rotate: d.length > 15 ? 35 : 0, interval: d.length > 30 ? 1 : 0 } },
    yAxis: { type: 'value', scale: true, ...axis },
    series: [{
      name: '营业额', type: 'line', smooth: true, showSymbol: d.length <= 14, symbolSize: 6,
      data: d.map((x) => x.value),
      lineStyle: { color: '#2E7D6B', width: 2.5 }, itemStyle: { color: '#2E7D6B' },
      areaStyle: { color: 'rgba(46,125,107,.16)' },
    }],
  };
});
const rAdd = useChart(addEl, () => {
  const rows = currentBucket.value;
  const data = [
    { name: '老客续卡', value: sumF(rows, 'renew') },
    { name: '美团充值新增', value: sumF(rows, 'meituan') },
    { name: '境外充值新增', value: sumF(rows, 'overseas') },
  ];
  const has = data.some((x) => x.value > 0);
  return {
    tooltip: { trigger: 'item', formatter: '{b}: {c} 人 ({d}%)' },
    legend: { bottom: 0, textStyle: { fontSize: 11, color: '#6B7B74' } },
    series: [{ type: 'pie', radius: '62%', center: ['50%', '44%'], label: { formatter: '{b}\n{d}%', fontSize: 11 },
      data: has ? data : [{ name: '暂无数据', value: 1 }], itemStyle: { borderColor: '#fff', borderWidth: 2 } }],
    color: ['#2E7D6B', '#C9A227', '#5B8FF9'],
  };
});
const rGood = useChart(goodEl, () => {
  const rows = currentBucket.value;
  const good = sumF(rows, 'good'); const visit = sumF(rows, 'visit'); const rest = Math.max(0, visit - good);
  const has = good > 0 || visit > 0;
  return {
    tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
    legend: { bottom: 0, textStyle: { fontSize: 11, color: '#6B7B74' } },
    title: { text: goodRate.value + '%', left: 'center', top: '34%', subtext: '好评率', itemGap: 2,
      textStyle: { fontSize: 26, color: '#2E7D6B' }, subtextStyle: { fontSize: 11, color: '#6B7B74' } },
    series: [{ type: 'pie', radius: ['48%', '68%'], center: ['50%', '46%'], label: { show: false },
      data: has ? [{ name: '好评', value: good }, { name: '其它', value: rest }] : [{ name: '暂无数据', value: 1 }],
      itemStyle: { borderColor: '#fff', borderWidth: 2 } }],
    color: ['#2E7D6B', '#E6EBE8'],
  };
});
const rTrend = useChart(trendEl, () => {
  const data = [...filtered.value].sort((a, b) => dateOf(a).localeCompare(dateOf(b))).slice(-14);
  const byDate: Record<string, { rev: number; card: number }> = {};
  for (const r of data) {
    const d = dateOf(r); if (!byDate[d]) byDate[d] = { rev: 0, card: 0 };
    byDate[d].rev += fieldVal(r, F.revenue); byDate[d].card += fieldVal(r, F.card);
  }
  const dates = Object.keys(byDate);
  return {
    tooltip: { trigger: 'axis', valueFormatter: (v: any) => '¥' + formatYuan(v) }, legend: { data: ['营业额', '耗卡'], right: 0, textStyle: { fontSize: 11, color: '#6B7B74' } },
    grid: { left: 50, right: 16, top: 30, bottom: 24 }, xAxis: { type: 'category', data: dates.length ? dates : ['无数据'], ...axis }, yAxis: { type: 'value', ...axis },
    series: [
      { name: '营业额', type: 'bar', data: dates.map((d) => byDate[d].rev), itemStyle: { color: '#2E7D6B', borderRadius: [4, 4, 0, 0] }, barMaxWidth: 22 },
      { name: '耗卡', type: 'bar', data: dates.map((d) => byDate[d].card), itemStyle: { color: '#C9A227', borderRadius: [4, 4, 0, 0] }, barMaxWidth: 22 },
    ],
  };
});
renders.push(rKline.render, rAdd.render, rGood.render, rTrend.render);
function redrawAll() { nextTick(() => renders.forEach((r) => r())); }
// 自定义时间段变化时重绘所有图表（KPI/表格是 computed 自动更新）
watch(dateRange, redrawAll);
watch([klineUnit, metric], redrawAll);

// 「上月」按钮：一键把时间段设为上一个自然月的 1 号 ~ 月末
const isLastMonth = computed(() => {
  if (!dateRange.value || dateRange.value.length !== 2) return false;
  const lm = lastMonthBounds();
  return dateRange.value[0] === lm[0] && dateRange.value[1] === lm[1];
});
function lastMonthBounds(): [string, string] {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const last = new Date(now.getFullYear(), now.getMonth(), 0);
  const fmtD = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return [fmtD(first), fmtD(last)];
}
function setLastMonth() {
  const [s, e] = lastMonthBounds();
  if (isLastMonth.value) { dateRange.value = null; return; } // 再点一次取消
  dateRange.value = [s, e];
  if (!dailyRows.value.length && !loading.value) load();
}
// 切换维度只重绘；若目标维度当前无数据（首次没拉到/失败），自动补拉一次
watch(period, () => {
  redrawAll();
  const empty = period.value === 'day' ? !dailyRows.value.length : !summaryRows.value.length;
  if (empty && !loading.value) load();
});
// 切换门店必须重新拉该门店的飞书数据，否则看到的还是上一家店的数据
watch(() => app.currentStore, () => { if (!loading.value) load(); });

async function load(force = false) {
  if (loading.value) return;
  loading.value = true;
  ledgerErr.value = ''; summaryErr.value = '';
  ledgerOffline.value = null; summaryOffline.value = null;
  // 真实子表名/条数/日期范围：让状态栏能核对"日维度读的到底是不是每日台账"
  try { sourceMeta.value = await api.bizRemoteMeta(app.currentStore); }
  catch { sourceMeta.value = null; }
  // 两张表独立读取：任一张失败不影响另一张，也不静默吞掉错误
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
  // 关键：日维度严格只用「每日台账」数据，绝不把本地降级行塞进 dailyRows，
  // 否则"日"看到的就不是台账数据了。本地降级只作为周/月维度的最后兜底并明确标注。
  if (!summaryRows.value.length && !summaryErr.value) {
    try {
      const local = await api.bizList('reconcile', app.currentStore);
      if (local?.length) { summaryRows.value = local; summaryErr.value = '飞书无数据，暂用本地留痕（非台账）'; }
    } catch { /* 本地也无数据，留空 */ }
  }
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

/** 默认核对月份：跟随当前看板期间（自定义时间段取起始月，否则取台账最新日期所属月）。 */
function guessMonth(): string {
  if (dateRange.value?.length === 2 && /^\d{4}-\d{2}/.test(dateRange.value[0])) return dateRange.value[0].slice(0, 7);
  if (/^\d{4}-\d{2}/.test(currentDate.value || '')) return currentDate.value.slice(0, 7);
  const bj = new Date(Date.now() + 8 * 3600 * 1000);
  return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}`;
}
function openAi() {
  if (!checkMonth.value) checkMonth.value = guessMonth();
  aiOpen.value = true;
}
const checkStoreId = () => app.currentStore === 'all' ? '' : app.currentStore;
async function runAi() {
  aiLoading.value = true; aiResult.value = ''; checkResult.value = null;
  try {
    // 第一步：确定性核对，数字全部来自后端「日表全量 + ISO 周/自然月」重算。
    const data: any = await api.reconcileCheck({ storeId: checkStoreId(), month: checkMonth.value });
    checkResult.value = data;
    // 第二步：AI 只把已算好的差异讲成人话；失败不影响核对结果本身。
    if (data.narrative) {
      try {
        const a: any = await api.aiChat({
          prompt: `把下面这份已算好的核对结果讲成人话，让店主一眼看懂哪里不一致、要不要修。\n\n${data.narrative}`,
          system: '你只是核对结果的转述员。只能复述给定文本里已经算好的数字和差异，禁止自己计算、推算、补充或改写任何数字，禁止给出文本里没有的数据或结论。按「结论 → 差异要点 → 建议动作」三段，简体中文，简洁克制。',
          scene: 'reconcile',
        });
        aiResult.value = a.content || '';
      } catch { aiResult.value = ''; }
    }
  } catch (e: any) { ElMessage.error(e.message || '核对失败'); }
  finally { aiLoading.value = false; }
}
/** 有差异时的一键修复：按同一口径重算当月并覆盖汇总行，其它月份不动。 */
async function fixMonth() {
  if (!checkResult.value) return;
  try {
    await ElMessageBox.confirm(
      `将按日表全量重算 ${checkMonth.value} 的自然月与相交 ISO 周，覆盖 / 新增该月汇总行；其它月份历史行一律不动。确认继续？`,
      '重算当月并写入汇总', { type: 'warning' },
    );
  } catch { return; }
  fixing.value = true;
  try {
    const r: any = await api.reconcileRollup({ storeId: checkStoreId(), month: checkMonth.value });
    if (r.forbidden) ElMessage.warning(r.hint || '飞书写入 403：机器人被移出协作者，待写数据已存本地');
    else ElMessage.success(`重算完成：覆盖 ${r.updated || 0} / 新增 ${r.created || 0} 行`);
    await runAi(); // 重算后立刻重新核对，确认差异归零
  } catch (e: any) { ElMessage.error(e.message || '重算失败'); }
  finally { fixing.value = false; }
}
</script>
<style scoped>
.field-hint { font-size: 11px; color: var(--ink2); background: #FAFBF9; border: 1px solid var(--line2); border-radius: 6px; padding: 8px 12px; margin-bottom: 14px; line-height: 1.6; }
.range-hint { font-size: 12px; color: #2E7D6B; background: var(--green-l); border: 1px solid rgba(46,125,107,.2); border-radius: 6px; padding: 9px 12px; margin-bottom: 12px; line-height: 1.6; display: flex; align-items: center; flex-wrap: wrap; }
.chart-note { font-size: 11px; color: var(--ink2); text-align: center; margin-top: -4px; }
.col-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.col-panel-h { display: flex; justify-content: space-between; align-items: baseline; font-size: 13px; margin-bottom: 6px; }
.col-panel-h span { font-size: 11px; color: var(--ink2); }
.col-ops { display: flex; gap: 4px; border-bottom: 1px solid var(--line2); padding-bottom: 6px; margin-bottom: 6px; }
.col-list { max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.col-list .el-checkbox { margin-right: 0; height: 26px; }
.table-scroll { width: 100%; overflow-x: auto; }
.detail-table { width: 100%; border-collapse: collapse; font-size: 12px; min-width: 980px; }
.detail-table th { text-align: left; padding: 11px 12px; background: #FAFBF9; color: var(--ink2); font-weight: 600; white-space: nowrap; border-bottom: 1px solid var(--line2); }
.detail-table td { padding: 10px 12px; border-bottom: 1px solid var(--line2); }
.detail-table tbody tr:hover { background: #FAFBF9; }
.detail-table tfoot td { background: #F4F7F4; font-weight: 700; border-top: 2px solid var(--line2); }
.detail-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.detail-table .nowrap { white-space: nowrap; }
.card-h :deep(.el-radio-button__inner) { font-size: 11px; padding: 5px 9px; }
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
.chk-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
.chk-note { font-size: 11px; color: var(--ink2); line-height: 1.7; background: #FAFBF9; border: 1px solid var(--line2); border-radius: 6px; padding: 8px 10px; margin-bottom: 12px; }
.chk-kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 14px; }
.chk-kpis > div { background: var(--green-l); border-radius: 8px; padding: 9px 10px; display: flex; flex-direction: column; gap: 4px; }
.chk-kpis span { font-size: 11px; color: var(--ink2); }
.chk-kpis b { font-size: 18px; font-variant-numeric: tabular-nums; }
.chk-kpis b.bad { color: #B4472E; } .chk-kpis b.good { color: #2E7D6B; }
.chk-h { font-size: 12.5px; font-weight: 700; margin: 14px 0 8px; }
.chk-ok { font-size: 12px; color: #2E7D6B; background: var(--green-l); padding: 10px 12px; border-radius: 7px; }
.chk-scroll { max-height: 260px; overflow: auto; border: 1px solid var(--line2); border-radius: 7px; }
.chk-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
.chk-table th { text-align: left; padding: 8px 10px; background: #FAFBF9; color: var(--ink2); font-weight: 600; white-space: nowrap; position: sticky; top: 0; }
.chk-table td { padding: 7px 10px; border-top: 1px solid var(--line2); }
.chk-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.chk-table .up { color: #B4472E; } .chk-table .down { color: #2E7D6B; }
.chk-extra { font-size: 11.5px; color: #9A6B12; background: #FDF3E7; padding: 7px 10px; border-radius: 6px; margin-bottom: 6px; word-break: break-all; }
.chk-ai { background: var(--green-l); padding: 12px; border-radius: 8px; line-height: 1.8; font-size: 12.5px; white-space: pre-wrap; }
</style>
