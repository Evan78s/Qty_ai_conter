/**
 * Meta insights 指标换算的纯函数，不依赖 NestJS / DB，方便单独做回归测试。
 *
 * 必须分清两种输入，混用会直接把看板算错：
 *  1. metricsOf()          —— 原始 insights 行：字段是 impressions / actions，spend 是账户结算币种原值
 *  2. finalizeAggregated() —— 已按 campaign_id 累加、且 spend 已换算成人民币的汇总行：字段是 imp / conv
 *
 * 历史 bug：fetchCampaigns 把「汇总行 v」塞进 metricsOf(v, rate, ...)。
 * 汇总行没有 actions / impressions 字段 → 转化 conv 与曝光 imp 被清零 →
 * CPA、CPM 全变成 ¥0（线上表现为「花了钱，单次成效金额却是 ¥0」），
 * 同时 spend 已经乘过一次汇率又被乘第二次（外币账户会翻倍）。
 */

/**
 * 转化事件优先级组。同一次咨询会被 Meta 记成多种 action_type
 * （total_messaging_connection / messaging_first_reply / messaging_conversation_started_7d 等），
 * 它们高度重叠——组内取「最大值」，绝不能累加；组间也取最大值（不能命中即止）。
 * 历史 bug：MULTIPLE 目标账户同一汇总行里 lead=1 与 messaging=176 并存，
 * 旧逻辑在 lead 组就命中返回 1，丢掉私信大数 → Ads Manager 成效 176、看板却显示 1、CPA 变天价。
 * 更绝不能把 link_click / post_engagement / video_view 这类互动噪音当转化。
 */
export const CONV_GROUPS: { key: string; label: string; match: (t: string) => boolean }[] = [
  { key: 'purchase', label: '购买', match: (t) => t === 'purchase' || t === 'omni_purchase' || t.endsWith('.fb_pixel_purchase') },
  { key: 'lead', label: '线索', match: (t) => t === 'lead' || t === 'onsite_conversion.lead' },
  // 私信咨询 / 本地生活留资：养生馆这类账户的核心转化
  { key: 'messaging', label: '私信咨询', match: (t) => t === 'onsite_conversion.total_messaging_connection' || t.startsWith('onsite_conversion.messaging_') || t === 'onsite_conversion.post_net_message' },
  { key: 'registration', label: '注册', match: (t) => t === 'complete_registration' },
];

export interface ConvPick {
  conv: number;
  event: string;
  label: string;
  candidates: Record<string, number>;
}

/**
 * 从 actions 挑出真实转化数。返回采用的事件与各候选计数，便于前端核对「转化口径」。
 * 顺序：用户指定事件优先 → 优先级组（组内取最大、组间也取最大）→ 兜底 0（绝不全加）。
 * 组间取最大是关键：MULTIPLE 账户里 lead=1、messaging=176 同时出现时必须取 176。
 */
export function pickConversions(actions: any[] | undefined, preferred: string): ConvPick {
  const empty: ConvPick = { conv: 0, event: '', label: '', candidates: {} };
  if (!Array.isArray(actions)) return empty;
  const candidates: Record<string, number> = {};
  for (const a of actions) {
    const t = String(a?.action_type || '');
    if (!t) continue;
    candidates[t] = (candidates[t] || 0) + (Number(a?.value) || 0);
  }
  // 用户明确指定的事件优先（精确匹配；其次按后缀匹配 fb_pixel_xxx）
  if (preferred) {
    let v = candidates[preferred] || 0;
    if (!v) for (const [k, n] of Object.entries(candidates)) if (k.endsWith('.' + preferred)) v += n;
    if (v > 0) return { conv: v, event: preferred, label: '自定义事件', candidates };
  }
  // 优先级组：组内取最大值（重叠事件只算一次），组间也取最大值。
  // 绝不能「命中即止」：MULTIPLE 目标账户同一行常同时有 lead=1 与 messaging=176，
  // 命中即止会返回 1、丢掉 176，正是线上成效显示 1 的根因。
  let best: { conv: number; event: string; label: string } | null = null;
  for (const g of CONV_GROUPS) {
    const members = Object.keys(candidates).filter((k) => g.match(k));
    if (!members.length) continue;
    const max = Math.max(0, ...members.map((k) => candidates[k]));
    if (max > 0 && (!best || max > best.conv)) {
      const event = members.reduce((b, k) => (candidates[k] > candidates[b] ? k : b), members[0]);
      best = { conv: max, event, label: g.label };
    }
  }
  if (best) return { conv: best.conv, event: best.event, label: best.label, candidates };
  // 没有任何可识别的转化事件 → 0，绝不把互动/播放数据加起来冒充转化
  return { conv: 0, event: '', label: '未识别到转化事件', candidates };
}

/**
 * Meta 官方「成效（Results）」= insights 的 objective_results 字段：
 * 按广告系列选定的目标统计「你想获得最多的是什么」，与 Ads Manager 的「成效」列一致。
 * 接口可能因版本/目标类型不返回该字段，此时回退到用户配置的转化事件或白名单事件。
 */
export interface ResultPick {
  results: number;
  source: 'objective_results' | 'configured_event' | 'conversion_groups' | 'none';
  event: string;
  label: string;
  candidates: Record<string, number>;
}

/** objective_results 可能是数字、数字字符串或 [{action_type,value}] 列表，统一取数。 */
function countOf(v: any): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') { const n = Number(v); return Number.isFinite(n) ? n : 0; }
  if (Array.isArray(v)) {
    let total = 0;
    for (const item of v) {
      const n = Number(item && typeof item === 'object' ? (item.value ?? (item as any).results ?? 0) : item);
      if (Number.isFinite(n)) total += n;
    }
    return total;
  }
  return 0;
}

/** 成效取数：官方 objective_results 优先；缺失时回退原转化事件口径，绝不把互动噪音算进来。 */
export function pickResults(row: any, preferred: string): ResultPick {
  const direct = countOf(row?.objective_results ?? row?.results);
  if (direct > 0) {
    return { results: direct, source: 'objective_results', event: 'objective_results', label: '成效（Meta 目标结果）', candidates: {} };
  }
  const pick = pickConversions(row?.actions, preferred);
  if (pick.conv > 0) {
    // pickConversions 对白名单命中也会返回 event，需用「是否等于用户配置事件」区分来源
    const configured = !!preferred && (pick.event === preferred || pick.event.endsWith('.' + preferred));
    return {
      results: pick.conv,
      source: configured ? 'configured_event' : 'conversion_groups',
      event: pick.event, label: pick.label, candidates: pick.candidates,
    };
  }
  return { results: 0, source: 'none', event: '', label: '未识别到成效', candidates: pick.candidates };
}

/**
 * 原始 insights 行 → 看板指标。spend 按账户结算币种乘 rate 换算成人民币。
 * 只用于「未累加」的原始行（按天同步 / adset / ad 层级）。
 */
export function metricsOf(row: any, rate: number, convAction: string) {
  const pick = pickResults(row, convAction);
  const spend = Number(((Number(row?.spend) || 0) * rate).toFixed(2));
  const imp = Number(row?.impressions) || 0;
  const reach = Number(row?.reach) || 0;
  const clicks = Number(row?.clicks) || 0;
  const conv = pick.results;
  return {
    spend, imp, reach, clicks, conv,
    cpa: conv > 0 ? Number((spend / conv).toFixed(2)) : 0,
    cpm: imp > 0 ? Number((spend / imp * 1000).toFixed(2)) : 0,
    convEvent: pick.label, resultSource: pick.source,
  };
}

/** 已累加且 spend 已换算成人民币的层级汇总行。 */
export interface AggregatedRow {
  spend: number;
  imp: number;
  reach: number;
  clicks: number;
  conv: number;
  convEvent?: string;
  resultSource?: string;
}

/**
 * 汇总行 → 看板指标。只做 CPA / CPM 的除法，**绝不再乘汇率、绝不再跑 pickConversions**：
 * 汇总行里的 conv 是逐行 pickConversions 后累加的结果，imp 是 impressions 累加的结果。
 * 无转化 / 无曝光时 CPA / CPM 返回 0，由前端显示「—」而不是「¥0」。
 */
export function finalizeAggregated(v: AggregatedRow) {
  const spend = Number((Number(v.spend) || 0).toFixed(2));
  const imp = Number(v.imp) || 0;
  const reach = Number(v.reach) || 0;
  const clicks = Number(v.clicks) || 0;
  const conv = Number(v.conv) || 0;
  return {
    spend, imp, reach, clicks, conv,
    cpa: conv > 0 ? Number((spend / conv).toFixed(2)) : 0,
    cpm: imp > 0 ? Number((spend / imp * 1000).toFixed(2)) : 0,
    convEvent: String(v.convEvent || ''),
    resultSource: String(v.resultSource || ''),
  };
}
