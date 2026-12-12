import * as echarts from 'echarts';
import { computed, onMounted, onBeforeUnmount, ref, watch, type Ref, type ComputedRef } from 'vue';

/** ECharts 容器绑定：响应式 + 自动销毁。 */
export function useChart(elRef: Ref<HTMLElement | null>, option: () => any) {
  let chart: echarts.ECharts | null = null;
  const render = () => {
    if (!elRef.value) return;
    if (!chart) chart = echarts.init(elRef.value);
    chart.setOption(option(), true);
  };
  const resize = () => chart?.resize();
  onMounted(() => { render(); window.addEventListener('resize', resize); });
  onBeforeUnmount(() => { window.removeEventListener('resize', resize); chart?.dispose(); chart = null; });
  return { render, resize };
}

/** 时间戳是否为「今天」（本地日期）。用于 AI 会话每天自动新开：跨天不恢复昨天的会话。 */
export function isToday(ts: number | undefined | null): boolean {
  if (!ts) return false;
  const d = new Date(ts);
  const n = new Date();
  return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
}

/**
 * 金额统一按「元」显示：不再缩写为「万」、不再四舍五入取整，固定保留两位小数并带千分位。
 * 用于总览驾驶舱 / 店铺业绩看板的日、周、月（含自定义时间段）看板。
 */
export function formatYuan(n: number | string | null | undefined): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0.00';
  return v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 纯数字两位小数（不带千分位），用于 CSV 导出、AI 提示词等不宜含逗号的文本。 */
export function yuanPlain(n: number | string | null | undefined): string {
  const v = Number(n);
  return Number.isFinite(v) ? v.toFixed(2) : '0.00';
}

export const axis = {
  axisLine: { lineStyle: { color: '#E7ECE8' } },
  axisTick: { show: false },
  axisLabel: { color: '#9AA8A2', fontSize: 11 },
  splitLine: { lineStyle: { color: '#F0F3F0' } },
};

/** 台账表格「列显示设置」：全字段可选 + 按屏幕宽度自动分配默认列数 + 用户勾选持久化。 */
export interface TableField { label: string; value: any }

/** 业务字段最多显示 9 列（日期、门店两个固定列不计入）；要加一个新字段必须先隐藏一个。 */
export const MAX_TABLE_COLUMNS = 9;

export function useTableColumns(opts: {
  storageKey: string;                       // localStorage key（按页面区分）
  records: Ref<any[]>;                      // 记录数据源
  fieldsOf: (r: any) => TableField[];       // 归一化出字段数组（兼容两种数据结构）
  preferred?: string[];                     // 核心字段，排在可选列表最前、autoFit 时优先显示
  moneyPattern?: RegExp;                    // 金额列识别规则（可选，默认通用规则）
}) {
  const { storageKey, records, fieldsOf, preferred = [], moneyPattern } = opts;
  const MONEY_RE = moneyPattern || /金额|收款|营业额|卡扣|充值|实操|消费|收入/;

  // 所有字段：核心字段优先（按 preferred 顺序），其余按数据首次出现顺序
  const allColumns = computed(() => {
    const names: string[] = [];
    for (const r of records.value) for (const f of fieldsOf(r)) {
      const n = String(f.label ?? '').trim();
      if (n && !names.includes(n)) names.push(n);
    }
    const head = preferred.filter((p) => names.includes(p));
    return [...head, ...names.filter((n) => !head.includes(n))];
  });

  // 按屏幕宽度决定默认显示几列（窄屏少放，避免横向滚太久）；硬上限 9 列
  const fitCount = () => {
    const w = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const n = w >= 1600 ? 12 : w >= 1280 ? 10 : w >= 1024 ? 8 : w >= 768 ? 6 : 4;
    return Math.min(n, MAX_TABLE_COLUMNS);
  };
  const readSaved = (): string[] | null => {
    try { const s = localStorage.getItem(storageKey); return s ? JSON.parse(s) : null; } catch { return null; }
  };
  const saved = readSaved();
  const userSet = ref(Array.isArray(saved));           // 用户是否手动勾选过（勾选后不再自动适配）
  const selected = ref<string[]>(Array.isArray(saved) ? (saved as string[]).slice(0, MAX_TABLE_COLUMNS) : []); // 旧版本可能存了 >9 列，裁剪

  function autoFit() {
    if (userSet.value) return;                          // 用户手动设过就尊重其选择
    selected.value = allColumns.value.slice(0, fitCount());
  }
  function persist() {
    userSet.value = true;
    try { localStorage.setItem(storageKey, JSON.stringify(selected.value)); } catch { /* 隐私模式忽略 */ }
  }
  // 勾选/取消：已满 9 列时不允许再新增（必须先隐藏一个），返回是否成功
  function toggle(col: string): boolean {
    const i = selected.value.indexOf(col);
    if (i >= 0) selected.value.splice(i, 1);
    else {
      if (selected.value.length >= MAX_TABLE_COLUMNS) return false;
      selected.value.push(col);
    }
    // 保持与 allColumns 同序，表格渲染稳定
    selected.value = allColumns.value.filter((c) => selected.value.includes(c));
    persist();
    return true;
  }
  function selectAll() { selected.value = allColumns.value.slice(0, MAX_TABLE_COLUMNS); persist(); }
  function clearAll() { selected.value = []; persist(); }
  function resetAuto() {
    userSet.value = false;
    try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
    autoFit();
  }

  autoFit();
  watch(allColumns, () => autoFit());                  // 数据加载后字段齐了，再按排版适配一次
  onMounted(() => { autoFit(); window.addEventListener('resize', autoFit); });
  onBeforeUnmount(() => window.removeEventListener('resize', autoFit));

  const visibleColumns: ComputedRef<string[]> = computed(() => allColumns.value.filter((c) => selected.value.includes(c)));
  function isMoney(col: string) { return MONEY_RE.test(col) && !/人数|人次|客数/.test(col); }
  function valueOf(r: any, col: string): string {
    const fs = fieldsOf(r);
    const f = fs.find((x) => String(x.label).trim() === col) || fs.find((x) => String(x.label).includes(col));
    if (!f) return '—';
    const v = f.value;
    if (v === undefined || v === null || v === '') return '—';
    const s = String(v).trim();
    if (isMoney(col) && /^[\d,，.¥\s]+$/.test(s)) return '¥' + formatYuan(Number(s.replace(/[,，¥\s]/g, '')));
    if (typeof v === 'object') return JSON.stringify(v);
    return s;
  }
  function sumOf(recordsIn: any[], col: string): number {
    return recordsIn.reduce((s, r) => {
      const fs = fieldsOf(r);
      const f = fs.find((x) => String(x.label).trim() === col) || fs.find((x) => String(x.label).includes(col));
      return s + (Number(String(f?.value ?? '').replace(/[,，¥\s]/g, '')) || 0);
    }, 0);
  }

  return { allColumns, visibleColumns, selected, userSet, toggle, selectAll, clearAll, resetAuto, isMoney, valueOf, sumOf, fitCount };
}
