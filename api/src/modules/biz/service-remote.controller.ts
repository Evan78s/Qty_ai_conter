import { Controller, Get, Post, Body, Param, Query, Req, UseGuards, BadRequestException } from '@nestjs/common';
import { Request } from 'express';
import { eq, desc } from 'drizzle-orm';
import { db, schema } from '../../db';
import { newId } from '../../db/schema';
import { AuthGuard } from '../../common/guards/auth.guard';
import { SuperOnlyGuard } from '../../common/guards/super-only.guard';
import { FeishuService } from '../../common/feishu.service';
import { AuditService } from '../../common/audit.service';
import { AuthUser } from '../../common/context';
import { PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { normalizeFeishuFields } from '../../common/feishu-fields';

/**
 * AI 客服接待管理的飞书读写层（阶段 1 直读 + 阶段 2 字段级授权写入）。
 *
 * 设计要点：
 * - 三张飞书子表：replies(AI回复记录) / kb(FAQ) / appointments(预约表)。
 *   「待人工接待」与「AI 回复记录」是同一张 replies 表的两个视图，绝不各绑一张表。
 * - 语义字段（状态列、待人工处理值、链接列、日期列、金额列）v2.8.61 起不再让管理员手填：
 *   按飞书真实字段名 / 字段类型自动识别（inferFields），老库里已存的 tableIds.serviceFields
 *   仍作为优先覆盖保留；列展示配置仍由管理员在「列顺序与可选列」里写 tableIds.serviceColumns。
 * - 数字一律由系统算，AI 不参与；读取失败时降级到 syncMappings 只读快照，不落业务库。
 */

const VIEWS = {
  queue: { key: 'replies', label: 'AI回复记录', keywords: ['AI回复记录', 'AI 回复记录', 'Ai回复记录', '回复记录'] },
  replies: { key: 'replies', label: 'AI回复记录', keywords: ['AI回复记录', 'AI 回复记录', 'Ai回复记录', '回复记录'] },
  kb: { key: 'kb', label: 'FAQ 知识库', keywords: ['FAQ', 'FQA', '知识库', '问答'] },
  appointments: { key: 'appointments', label: '预约表', keywords: ['预约表', '预约', '成交'] },
} as const;
type ViewName = keyof typeof VIEWS;
const TABLE_KEYS = ['replies', 'kb', 'appointments'] as const;

/** 语义字段缺省值；v2.8.61 起只作为「自动识别不到」时的兜底，管理员不再手填。 */
const DEFAULT_SERVICE_FIELDS = {
  status: '接待状态', pendingValue: '待人工处理', chatUrl: 'WA Chat URL',
  kbFlag: '是否入知识库', date: '日期', amount: '金额',
  /** 点开卡片后详情里的跳转链接列；留空则沿用 chatUrl（通常是「WA Chat URL」）。 */
  pushUrl: '',
};
type ServiceFields = typeof DEFAULT_SERVICE_FIELDS;

/** 日期列的常见别名：语义字段没配或配错时按这些名字兜底，避免把时间戳当文本显示。 */
const DATE_ALIASES = ['提交日期', '提交时间', '提交時間', '日期', '创建日期', '创建时间', '創建日期', '創建時間',
  '咨询日期', '咨询时间', '諮詢日期', '接待日期', '预约日期', '預約日期',
  '预约时间', '預約時間', '登记时间', '登記時間', 'date', 'Date'];

/** 各视图的编辑授权位（与 constants.MODULES / 权限矩阵一致）。 */
const EDIT_MODULE: Record<ViewName, string> = {
  queue: 'service_status', replies: 'service_kbflag', kb: 'service_kb', appointments: 'service_deal',
};

/**
 * 写入规则：静态路由 + 静态 @RequirePerm，避免用动态路径参数绕过 RolesGuard。
 * 具体能改哪些列不再写死，统一由管理员在「AI 客服接待 · 列顺序与可选列」里勾「可编辑」，
 * 服务端再按勾选结果做字段白名单二次裁剪。
 */
const WRITE_RULES = {
  status: { module: 'service_status', view: 'queue', label: '待人工接待', allowCreate: false },
  kbflag: { module: 'service_kbflag', view: 'replies', label: 'AI 回复记录', allowCreate: false },
  kb: { module: 'service_kb', view: 'kb', label: 'FAQ 知识库', allowCreate: false },
  appointment: { module: 'service_deal', view: 'appointments', label: '预约表 / 成交记录', allowCreate: true },
} as const;
type WriteKind = keyof typeof WRITE_RULES;

interface Row {
  id: string;
  date: string;
  createdAt: number;
  source: 'feishu';
  payload: { fields: { label: string; value: string }[]; date: string };
}

/** readRows 的返回结构；缓存命中与实时读取返回同一形状，避免下游推断退化成 any。 */
interface ReadResult {
  rows: Row[];
  types: Record<string, number>;
  meta: Record<string, { type: number; options: string[] }>;
  tableId: string;
  offline: boolean;
  cfg: { fields: ServiceFields; columns: Record<string, any> };
}

/**
 * 飞书推送（只保留模式 A · 表驱动）：读「待人工接待」队列 → 固定模板卡片 →
 * 群机器人 Webhook 发送。模式 B（应用机器人读群历史卡片）已下线：读群需应用机器人
 * 进群 + 敏感权限 + 发布版本，而实际用途只有「看群里已有的卡片」，投入产出不成立。
 * 配置页含 Webhook 地址与加签密钥，属敏感凭证，仅公司总管理员可访问（SuperOnlyGuard）。
 * v2.8.62 起卡片本体恢复干净模板：逐条链接不再印在卡片上，用户在预览的群卡片窗口里
 * 点开卡片，抽屉详情中才显示每条的 WA Chat URL 并可点击跳转。
 * v2.8.83 起按用户要求给「发到飞书群」的真实卡片加可点按钮：每条带链接的记录下方
 * 跟一个「WhatsApp联系」跳转按钮（不是印 URL 文本），客服在群里点一下即可联系客户；
 * 按钮 URL 仍走 pushUrl() 的 http/https 白名单，取自超管选的「跳转链接列」。
 */
interface PushConfig {
  webhookUrl: string; webhookSecret: string; chatLink: string; maxItems: number;
  /** 点开卡片后详情里每条的跳转链接取自哪一列；超管在飞书推送配置里按真实字段选。 */
  linkField: string;
}
interface PushItem { time: string; customer: string; summary: string; status: string; source: string; url: string }
/** 群卡片窗口里的一条消息 = 一张卡片；A 模式只有一张卡片，local=true 表示尚未发到飞书群。 */
interface PushMessage {
  messageId: string; title: string; template: string; time: string;
  sender: string; senderType: 'local' | 'bot'; items: PushItem[]; card: any;
  local: boolean; sent?: boolean;
}
/** 卡片标题固定带这个标记，便于在飞书群里一眼认出本系统推送。 */
const PUSH_CARD_MARK = 'AI 客服待接待提醒';
/** 飞书卡片上的跳转按钮文字：客服在群里点它直接联系客户 WhatsApp。 */
const PUSH_WA_BTN = 'WhatsApp联系';
/** 审计里的发送留痕 action，同时用来查「上次成功发送到飞书群」的时间。 */
const PUSH_SENT_ACTION = '客服飞书推送卡片';
const PUSH_WEBHOOK_RE = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/;
/** 群链接只允许飞书官方 applink / open 域名，用于「在飞书打开群」快捷跳转（不是读群凭证）。 */
const PUSH_LINK_RE = /^https:\/\/(applink\.feishu\.cn|open\.feishu\.cn)\//i;

@Controller('api/service-remote')
@UseGuards(AuthGuard)
export class ServiceRemoteController {
  constructor(private readonly feishu: FeishuService, private readonly audit: AuditService) {}

  private async binding(storeId?: string) {
    const sid = !storeId || storeId === 'all' ? '' : String(storeId);
    const rows = await db.select().from(schema.storeFeishuBindings);
    if (sid) {
      const hit = rows.find((r) => r.storeId === sid);
      if (!hit) throw new BadRequestException('当前门店尚未绑定飞书多维表格');
      return { binding: hit, sid };
    }
    const hit = rows.find((r) => r.status === 'active');
    if (!hit) throw new BadRequestException('尚未绑定飞书多维表格');
    return { binding: hit, sid: '' };
  }

  /** 读取列配置，并兼容读老库里管理员手填过的语义字段；缺省值随后由 inferFields() 按真实字段校正。 */
  private config(binding: any): { fields: ServiceFields; columns: Record<string, any> } {
    const ids = this.feishu.tableIds(binding) as any;
    const sf = ids.serviceFields && typeof ids.serviceFields === 'object' && !Array.isArray(ids.serviceFields) ? ids.serviceFields : {};
    const fields: ServiceFields = { ...DEFAULT_SERVICE_FIELDS };
    for (const k of Object.keys(DEFAULT_SERVICE_FIELDS) as (keyof ServiceFields)[]) {
      const v = sf[k];
      if (typeof v === 'string' && v.trim()) fields[k] = v.trim();
    }
    const columns = ids.serviceColumns && typeof ids.serviceColumns === 'object' && !Array.isArray(ids.serviceColumns)
      ? ids.serviceColumns : {};
    return { fields, columns };
  }

  /**
   * 语义字段自动识别（v2.8.61）：管理员不再手填列名，按飞书真实字段名 / 类型 / 单选选项推断。
   * 老库里已保存的 serviceFields 只要列名还在这张表里就继续优先生效（向后兼容）；
   * 只有列名对不上（换表、改列名、新门店）时才按关键词接管，避免「界面删了功能就错」。
   * 离线快照没有字段元数据，直接沿用配置，不猜。
   */
  private inferFields(
    cfg: { fields: ServiceFields; columns: Record<string, any> },
    types: Record<string, number>,
    meta?: Record<string, { type: number; options: string[] }>,
  ): { fields: ServiceFields; columns: Record<string, any> } {
    const names = Object.keys(types || {});
    if (!names.length) return cfg;
    const has = (n: string) => !!n && names.includes(n);
    const guess = (re: RegExp, writable = false) => names.find((n) => re.test(n)
      && (!writable || (this.feishu.isWritableFieldType(types[n]) && Number(types[n]) !== 11))) || '';
    const fields: ServiceFields = { ...cfg.fields };

    if (!has(fields.status)) fields.status = guess(/接待[状狀][态態]|[状狀][态態]|处理[状狀][态態]|status/i, true);
    // 「待人工处理」的文字也可能是「待人工接待 / 待跟进」：优先从状态列的真实选项里认
    const opts = meta?.[fields.status]?.options || [];
    if (opts.length && !opts.includes(fields.pendingValue)) {
      fields.pendingValue = opts.find((o) => /待人工|待处理|待接待|待跟进|未处理|待回复/i.test(o)) || fields.pendingValue;
    }

    // 链接列优先用管理员在「列顺序与可选列」里勾的「链接」，再按常见列名猜
    const rawLink = cfg.columns?.queue?.link ?? cfg.columns?.replies?.link;
    const linkCols = (Array.isArray(rawLink) ? rawLink.map(String) : []).filter((n) => names.includes(n));
    if (!has(fields.chatUrl)) fields.chatUrl = linkCols[0] || guess(/chat.?url|对话链接|聊天链接|会话链接|链接|url/i);
    // 推送跳转链接列由超管在「飞书推送配置」里单独选，这里不猜，留空即沿用 chatUrl
    if (!has(fields.pushUrl)) fields.pushUrl = '';

    if (!has(fields.kbFlag)) fields.kbFlag = guess(/知[识識][库庫]|入[库庫]|kb/i, true);
    fields.date = this.dateField({ fields }, types);
    // 成交总额口径（v2.8.68）：预约表里「第一次消费」才是真实成交金额列，
    // 精确命中优先于默认「金额」与关键词猜测，避免看板把别的金额列当成成交额。
    // 老库手填过 serviceFields.amount 也以这一列为准（只要它还在表里）。
    const exactAmount = names.find((n) => /^(第一次消费|首次消费|首消(金额)?|首单(金额)?)$/.test(String(n).trim()));
    if (exactAmount) fields.amount = exactAmount;
    else if (!has(fields.amount)) fields.amount = guess(/成交[额額]?|[（(]?实收|收款|订单金额|金额|总价|amount|price/i);
    return { fields, columns: cfg.columns };
  }

  private async tableId(binding: any, view: ViewName): Promise<string> {
    const v = VIEWS[view];
    return this.feishu.resolveTable(binding, v.key, v.label, [...v.keywords]);
  }

  /**
   * 视图的列配置：queue 与 replies 同表但展示诉求不同，管理员可各配一份；
   * queue 没单独配过就沿用 replies（旧绑定只有 replies 配置也能正常显示）。
   * 未配置的字段补齐到末尾，飞书新增列不会丢。
   */
  private colConfig(view: ViewName, cfg: { fields: ServiceFields; columns: Record<string, any> }, types: Record<string, number>) {
    const own = cfg.columns?.[view];
    const key = view === 'queue' && !(Array.isArray(own?.order) && own.order.length) ? 'replies' : view;
    const raw = cfg.columns?.[key] || {};
    const names = Object.keys(types);
    const pick = (v: any) => Array.isArray(v) ? v.map(String).filter((n) => names.includes(n)) : [];
    // order 即管理员定的「可选列池」（未配置时默认全部真实字段）；不把未勾选的字段补进来，
    // 否则前端勾选面板会把飞书所有列都列出来，管理员配置就失去意义。
    const configured = pick(raw.order);
    const order = configured.length ? configured : names;
    const link = [...new Set([...pick(raw.link),
      ...[cfg.fields.chatUrl, cfg.fields.pushUrl].filter((n) => order.includes(n))])];
    return { order, visible: pick(raw.visible).filter((n) => order.includes(n)), link: link.filter((n) => order.includes(n)) };
  }

  /** 语义字段配错/没配时的兜底：按列名关键词找一个可写列，找不到返回 ''。 */
  private guessCol(types: Record<string, number>, re: RegExp): string {
    return Object.keys(types).find((n) => re.test(n)
      && this.feishu.isWritableFieldType(types[n]) && Number(types[n]) !== 11) || '';
  }

  /**
   * 该视图允许编辑的列名（服务端字段白名单，前端隐藏按钮不算数）：
   * 以管理员在绑定弹窗里勾的「可编辑」为准（serviceColumns[key].edit）。
   * 老绑定没有 edit 键时回退旧默认：queue=接待状态+是否入知识库，replies=是否入知识库，
   * kb/appointments=该表全部可写列。传了空数组表示管理员明确关掉了该视图的编辑。
   */
  private editableFields(view: ViewName, cfg: { fields: ServiceFields; columns: Record<string, any> }, types: Record<string, number>): string[] {
    const writable = Object.keys(types).filter((n) => this.feishu.isWritableFieldType(types[n]) && Number(types[n]) !== 11);
    const configured = cfg.columns?.[view]?.edit;
    if (Array.isArray(configured)) return configured.map(String).filter((n) => writable.includes(n));
    // —— 以下为兼容旧绑定：管理员还没打开过「可编辑」勾选面板时的默认值 ——
    // 语义字段列名对不上时按关键词兜底，避免「是否入知识库」写成别名后编辑位直接消失
    const kbCol = writable.includes(cfg.fields.kbFlag) ? cfg.fields.kbFlag : this.guessCol(types, /知[识識][库庫]|kb/i);
    if (view === 'queue') {
      const statusCol = writable.includes(cfg.fields.status) ? cfg.fields.status : this.guessCol(types, /接待[状狀][态態]|[状狀][态態]|status/i);
      return [...new Set([statusCol, kbCol].filter(Boolean))];
    }
    if (view === 'replies') return kbCol ? [kbCol] : [];
    const order = this.colConfig(view, cfg, types).order;
    return [...order.filter((n) => writable.includes(n)), ...writable.filter((n) => !order.includes(n))];
  }

  /** 飞书单元格可能是富文本数组/多选数组/对象，统一成可显示的字符串。 */
  private flat(v: any): string {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.map((x) => this.flat(x)).filter(Boolean).join('、');
    if (typeof v === 'object') return String(v.text ?? v.value ?? v.name ?? JSON.stringify(v));
    return String(v);
  }

  /** 日期列可能是毫秒/秒时间戳、YYYY-MM-DD 文本或中文日期，统一成 YYYY-MM-DD（北京时间）。 */
  private toDate(v: any): string {
    if (v === null || v === undefined || v === '') return '';
    if (typeof v === 'number' || /^\d{10,13}$/.test(String(v).trim())) {
      const n = Number(v);
      const ms = n < 1e11 ? n * 1000 : n;
      const d = new Date(ms + 8 * 3600 * 1000);
      if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    }
    if (Array.isArray(v)) return this.toDate(v[0]);
    if (typeof v === 'object') return this.toDate(v.text ?? v.value ?? '');
    const s = String(v).trim();
    const m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    return '';
  }

  /** 找出这张表真正的日期列：语义字段优先，其次按常见列名，最后取第一个日期类型列。 */
  private dateField(cfg: { fields: ServiceFields }, types: Record<string, number>, sample?: Record<string, any>): string {
    const names = Object.keys(types || {});
    const has = (n: string) => !!n && names.includes(n);
    if (has(cfg.fields.date)) return cfg.fields.date;
    for (const n of DATE_ALIASES) if (has(n) && Number(types[n]) === 5) return n;
    for (const n of DATE_ALIASES) if (has(n) && sample && sample[n] !== undefined) return n;
    // 兜底：任意一个日期类型列名字里带「日期/时间」，避免「提交日期」这类列名被漏掉
    const typed = names.filter((n) => Number(types[n]) === 5);
    const guessed = typed.find((n) => /日期|时间|時間|date/i.test(n));
    return guessed || '';
  }

  /**
   * 记录 → 行。日期列在这里就格式化成 YYYY-MM-DD：
   * 飞书返回的是毫秒时间戳，直接 flat() 会在页面上显示成一串数字，编辑弹窗的日期控件也回填不了。
   * 除了正牌日期类型（type=5），列名带「日期/时间/date」且值本身就是时间戳的文本列也一起格式化，
   * 兼容把日期建成文本列的老表；纯数字的时长类列不会误转。
   */
  private toRow(rec: any, cfg: { fields: ServiceFields }, types: Record<string, number>): Row {
    const f = rec?.fields || {};
    const looksTs = (v: any) => (typeof v === 'number' && v > 1e9 && v < 1e13)
      || (typeof v === 'string' && /^\d{10,13}$/.test(v.trim()));
    const fields = Object.entries(f).map(([label, value]) => {
      const isDate = Number(types[label]) === 5 || (/日期|时间|時間|date/i.test(label) && looksTs(value));
      const text = isDate ? (this.toDate(value) || this.flat(value)) : this.flat(value);
      return { label, value: text };
    });
    const dateCol = this.dateField(cfg, types, f);
    const raw = (dateCol ? f[dateCol] : undefined) ?? rec?.created_time;
    const date = this.toDate(raw);
    return {
      id: String(rec?.record_id || ''), date, createdAt: Number(rec?.created_time || rec?.last_modified_time || 0),
      source: 'feishu', payload: { fields, date },
    };
  }

  private cell(r: Row, col: string): string {
    return r.payload.fields.find((x) => x.label === col)?.value ?? '';
  }
  private num(r: Row, col: string): number {
    const s = this.cell(r, col).replace(/[,，¥\s]/g, '');
    const n = Number(s);
    return isFinite(n) ? n : 0;
  }

  /** 按月/自定义区间算日期范围；一律按北京时间，不用服务器本地时区。 */
  private monthRange(month?: string, from?: string, to?: string) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const ok = (s: any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
    if (ok(from) || ok(to)) {
      return {
        start: ok(from) ? from! : '0000-01-01', end: ok(to) ? to! : '9999-12-31',
        label: `${ok(from) ? from : '不限'} ~ ${ok(to) ? to : '不限'}`,
      };
    }
    const n = new Date(Date.now() + 8 * 3600 * 1000);
    let shift = 0;
    if (month === 'last') shift = -1;
    else if (month === 'next') shift = 1;
    const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + shift, 1));
    const y = d.getUTCFullYear(), m = d.getUTCMonth();
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    return { start: `${y}-${pad(m + 1)}-01`, end: `${y}-${pad(m + 1)}-${pad(last)}`, label: `${y}-${pad(m + 1)}` };
  }

  private snapKey(view: string, sid: string) { return `service_${view}_${sid || '__all__'}`; }
  private snapWhere(view: string, sid: string) {
    return [eq(schema.syncMappings.storeId, sid || '__all__'), eq(schema.syncMappings.bizType, 'read_snapshot'), eq(schema.syncMappings.bizKey, this.snapKey(view, sid))] as const;
  }
  private saveSnapshot(binding: any, view: string, sid: string, rows: Row[], tableId: string) {
    return (async () => {
      const where = this.snapWhere(view, sid);
      const existing = (await db.select().from(schema.syncMappings).where(where as any).limit(1))[0];
      const patch: any = {
        snapshotJson: JSON.stringify({ snapshotAt: Date.now(), rows }), lastSyncedAt: Date.now(),
        lastError: '', status: 'synced', feishuAppToken: binding.appToken || '', feishuTableId: tableId,
      };
      if (existing) await db.update(schema.syncMappings).set(patch).where(where as any);
      else await db.insert(schema.syncMappings).values({
        id: newId('sm'), tenantId: (binding as any).tenantId || '', storeId: sid || '__all__',
        bizType: 'read_snapshot', bizKey: this.snapKey(view, sid), ...patch,
      } as any);
    })();
  }
  private async loadSnapshot(view: string, sid: string): Promise<Row[] | null> {
    const rows = await db.select().from(schema.syncMappings).where(this.snapWhere(view, sid) as any).limit(1);
    try { return (JSON.parse(rows[0]?.snapshotJson || '{}').rows || []) as Row[]; } catch { return null; }
  }

  /**
   * 短时内存缓存（20 秒）：同一次进页面里 view + 四个 KPI 会重复读同几张飞书表，
   * 缓存后每表只拉一次，切页签直接命中，明显加快加载；写入成功后立即失效，
   * 飞书表在外部改动最多延迟 20 秒可见（点「刷新」不受影响，缓存命中期很短）。
   * key 含 binding.id + tableId，门店隔离不变；只缓存成功结果，离线快照不缓存。
   */
  private static readonly READ_CACHE_MS = 20000;
  private readCache = new Map<string, { at: number; data: ReadResult }>();
  private cacheKey(binding: any, tableId: string) { return `${String(binding?.id || '')}:${tableId}`; }
  private clearReadCache(binding: any, tableId: string) { this.readCache.delete(this.cacheKey(binding, tableId)); }

  /**
   * v2.8.68：写入成功后不再清空缓存，而是把本次写入按列类型转成「显示值」补丁进缓存行，
   * 并重置缓存时间。这样紧随其后的 view / kpis / 推送预览仍命中内存，不用翻页重拉飞书大表
   * （AI回复记录曾 2298 行 / 23 页，保存后要等很久）。外部改动最多延迟 20 秒可见，与旧行为一致。
   * 返回是否命中并打上补丁；没命中就由调用方走 clearReadCache 兜底，绝不留下脏缓存。
   */
  private patchReadCache(
    binding: any, tableId: string, recordId: string,
    saved: Record<string, string>, types: Record<string, number>,
    cfg: { fields: ServiceFields; columns: Record<string, any> },
  ): boolean {
    if (!recordId) return false;
    const hit = this.readCache.get(this.cacheKey(binding, tableId));
    if (!hit) return false;
    // 已过期的缓存不「复活」：让调用方清掉它，下次读取走飞书实时数据
    if (Date.now() - hit.at >= ServiceRemoteController.READ_CACHE_MS) return false;
    const rows = hit.data.rows;
    let row = rows.find((r) => r.id === recordId);
    if (!row) {
      row = { id: recordId, date: '', createdAt: Date.now(), source: 'feishu', payload: { fields: [], date: '' } };
      rows.push(row);
    }
    const fields = row.payload.fields;
    for (const [label, value] of Object.entries(saved)) {
      const i = fields.findIndex((f) => f.label === label);
      if (i >= 0) fields[i] = { label, value };
      else fields.push({ label, value });
    }
    const dateCol = this.dateField({ fields: cfg.fields }, types);
    if (dateCol && Object.prototype.hasOwnProperty.call(saved, dateCol)) {
      row.date = /^\d{4}-\d{2}-\d{2}$/.test(saved[dateCol]) ? saved[dateCol] : this.toDate(saved[dateCol]);
      row.payload.date = row.date;
    }
    hit.at = Date.now();
    return true;
  }

  /** 读某视图的全量原始行；飞书故障时返回最近快照并标 offline。 */
  private async readRows(binding: any, view: ViewName, sid: string, cfg: { fields: ServiceFields; columns: Record<string, any> }): Promise<ReadResult> {
    const tableId = await this.tableId(binding, view);
    const ck = this.cacheKey(binding, tableId);
    const hit = this.readCache.get(ck);
    if (hit && Date.now() - hit.at < ServiceRemoteController.READ_CACHE_MS) return { ...hit.data };
    try {
      // 字段元数据要和记录一起拿：日期列要按类型格式化、单选/多选要把飞书选项带给前端
      const [records, meta] = await Promise.all([
        this.feishu.listRecords(binding, tableId, 100),
        this.feishu.listFieldMeta(binding, tableId),
      ]);
      const types: Record<string, number> = {};
      for (const [name, m] of Object.entries(meta)) types[name] = m.type;
      const eff = this.inferFields(cfg, types, meta);
      const rows = records.map((r) => this.toRow(r, eff, types));
      const data = { rows, types, meta, tableId, offline: false, cfg: eff };
      this.readCache.set(ck, { at: Date.now(), data });
      this.saveSnapshot(binding, view, sid, rows, tableId).catch(() => {});
      return { ...data };
    } catch (e: any) {
      const snap = await this.loadSnapshot(view, sid);
      if (!snap) throw e;
      return { rows: snap, types: {} as Record<string, number>, meta: {} as Record<string, any>, tableId, offline: true, cfg };
    }
  }

  /**
   * 管理员在「系统设置 → 客服读取条数」里配的默认读取最新条数；
   * 五个页签（含飞书推送配置预览）共用，只认 20 / 50 / 100，未配置或读库失败一律 20。
   */
  private async viewLimit(): Promise<number> {
    try {
      const row = await this.pushRow();
      let cfg: any = {};
      try { cfg = JSON.parse(row?.serviceViewConfig || '{}') || {}; } catch { cfg = {}; }
      const n = Number(cfg.defaultLimit);
      return [20, 50, 100].includes(n) ? n : 20;
    } catch { return 20; }
  }

  /** 请求里显式带了 limit 时尊重（仍钳在 1~100），否则一律用管理员配的默认条数。 */
  private pageSize(raw: any, fallback: number): number {
    const n = Number(raw);
    return raw !== undefined && raw !== null && raw !== '' && isFinite(n) && n > 0
      ? Math.max(1, Math.min(100, Math.floor(n))) : fallback;
  }

  /**
   * 视图取数：queue / replies / kb / appointments。
   * cursor=已加载条数；limit 未传时用管理员在「系统设置 → 客服读取条数」配的默认条数
   * （20/50/100，默认 20），点「查看更多」按同一条数递增。按业务日期倒序取「最新 N 条」。
   */
  @Get('data/:view')
  async view(
    @Param('view') view: string,
    @Query('storeId') storeId?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('month') month?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    if (!Object.prototype.hasOwnProperty.call(VIEWS, view)) throw new BadRequestException(`暂不支持的客服视图：${view}`);
    const v = view as ViewName;
    const { binding, sid } = await this.binding(storeId);
    const cfg = this.config(binding);
    const { rows, types, meta, tableId, offline, cfg: eff } = await this.readRows(binding, v, sid, cfg);
    // 离线快照没有字段类型元数据，从快照行反推列名，保证降级时列仍可显示
    const effectiveTypes = Object.keys(types).length ? types
      : Object.fromEntries((rows[0]?.payload?.fields || []).map((f) => [f.label, 1]));
    const colCfg = this.colConfig(v, eff, effectiveTypes);

    let filtered = rows;
    if (v === 'queue') {
      const status = eff.fields.status, want = eff.fields.pendingValue;
      filtered = rows.filter((r) => this.cell(r, status).trim() === want);
    }
    let range: { start: string; end: string; label: string } | null = null;
    if (v === 'appointments') {
      range = this.monthRange(month, from, to);
      filtered = rows.filter((r) => r.date && r.date >= range!.start && r.date <= range!.end);
    }
    // 按业务日期倒序（最新在前），同日按飞书创建时间倒序，再按 record_id 稳定排序
    filtered = [...filtered].sort((a, b) =>
      (b.date || '').localeCompare(a.date || '') || (b.createdAt - a.createdAt) || b.id.localeCompare(a.id));

    const c = Math.max(0, Number(cursor) || 0);
    const l = this.pageSize(limit, await this.viewLimit());
    const page = filtered.slice(c, c + l);
    return {
      ok: true, view: v, source: v === 'queue' ? 'replies' : VIEWS[v].key, tableId,
      // 数据源标识：前端页签头显示「数据源：预约表 · xxxxxx」，跳表当场可见；
      // 同时前端按 tableId 做指纹校验，响应换了表就不覆盖当前表格。
      sourceLabel: VIEWS[v].label,
      rows: page,
      // options 供编辑弹窗做下拉；单选/多选只能从飞书真实选项里选，手打会写不进去
      columns: Object.keys(effectiveTypes).map((name) => ({ name, type: effectiveTypes[name], options: meta?.[name]?.options || [] })),
      config: colCfg, fields: eff.fields,
      // 编辑权限位与可编辑列由服务端下发，前端只负责按 app.can() 决定按钮显隐
      editModule: EDIT_MODULE[v], editable: offline ? [] : this.editableFields(v, eff, effectiveTypes),
      canCreate: v === 'appointments' && !offline,
      total: filtered.length, cursor: c, limit: l, hasMore: c + page.length < filtered.length,
      range, offline,
    };
  }

  /** 第一排 KPI：与四个页签同源，全部由系统算，AI 不参与。 */
  @Get('kpis')
  async kpis(
    @Query('storeId') storeId?: string,
    @Query('month') month?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const { binding, sid } = await this.binding(storeId);
    const cfg = this.config(binding);
    // v2.8.68：四个看板统一按所选区间（上月 / 本月 / 自定义日期）汇总，不再只有成交总额按月过滤。
    const range = this.monthRange(month, from, to);
    const out = {
      ok: true, pendingCount: 0, dealTotal: 0, repliesCount: 0, kbCount: 0,
      monthLabel: range.label, range, amountField: '', offline: false,
    };
    /** 整表都没有日期值时退化为全量计数，避免 FAQ 等无日期列的表被区间过滤清零。 */
    const inRange = (rows: Row[]) => {
      const dated = rows.filter((r) => !!r.date);
      if (!dated.length) return rows;
      return dated.filter((r) => r.date >= range.start && r.date <= range.end);
    };
    try {
      const rep = await this.readRows(binding, 'replies', sid, cfg);
      const rows = inRange(rep.rows);
      out.repliesCount = rows.length;
      out.pendingCount = rows.filter((r) => this.cell(r, rep.cfg.fields.status).trim() === rep.cfg.fields.pendingValue).length;
      out.offline = rep.offline;
    } catch { /* 单表失败不给整页报错，其它卡照常显示 */ }
    try {
      const kb = await this.readRows(binding, 'kb', sid, cfg);
      out.kbCount = inRange(kb.rows).length;
      out.offline = out.offline || kb.offline;
    } catch { /* 同上 */ }
    try {
      const ap = await this.readRows(binding, 'appointments', sid, cfg);
      out.amountField = ap.cfg.fields.amount;
      out.dealTotal = inRange(ap.rows).reduce((s, r) => s + this.num(r, ap.cfg.fields.amount), 0);
      out.offline = out.offline || ap.offline;
    } catch { /* 同上 */ }
    return out;
  }

  /**
   * 后台绑定弹窗下拉用：返回该子表的真实字段名、飞书类型与选项，
   * 以及该视图「当前生效的可编辑列」，供管理员第一次打开勾选面板时回显默认值。
   */
  @Get('table-fields')
  async tableFields(@Query('storeId') storeId?: string, @Query('view') view?: string) {
    const v = (view && Object.prototype.hasOwnProperty.call(VIEWS, view) ? view : 'replies') as ViewName;
    const { binding } = await this.binding(storeId);
    const cfg = this.config(binding);
    const tableId = await this.tableId(binding, v);
    const meta = await this.feishu.listFieldMeta(binding, tableId);
    const types: Record<string, number> = {};
    for (const [name, m] of Object.entries(meta)) types[name] = m.type;
    const eff = this.inferFields(cfg, types, meta);
    return {
      ok: true, view: v, tableId,
      fields: Object.keys(meta).map((name) => ({ name, type: meta[name].type, options: meta[name].options })),
      editable: this.editableFields(v, eff, types),
    };
  }

  /** 后台绑定弹窗回显当前配置。 */
  @Get('meta')
  async meta(@Query('storeId') storeId?: string) {
    const { binding } = await this.binding(storeId);
    const cfg = this.config(binding);
    const tables: Record<string, string> = {};
    for (const k of TABLE_KEYS) {
      try { tables[k] = await this.tableId(binding, k as ViewName); } catch { tables[k] = ''; }
    }
    return { ok: true, tables, serviceFields: cfg.fields, serviceColumns: cfg.columns };
  }

  /**
   * 阶段 2 写入：管理员按角色授予对应 EDIT 位后，用户可在本页直接改飞书表并保存。
   * 权限位由各静态路由的 @RequirePerm 交给 RolesGuard 统一判定（超管放行、其余按位），
   * 这里再按 editableFields() 做一次字段白名单裁剪，前端隐藏按钮不算数。
   * 有 recordId = 整行覆盖式更新；无 recordId 仅 appointment 允许新增预约。
   */
  private async write(kind: WriteKind, req: Request, body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) {
    const rule = WRITE_RULES[kind];
    const user = (req as any).authUser as AuthUser;
    const { binding, sid } = await this.binding(body.storeId);
    const cfg = this.config(binding);
    const tableId = await this.tableId(binding, rule.view);
    const types = await this.feishu.listFieldTypes(binding, tableId);
    const eff = this.inferFields(cfg, types);
    const allowed = this.editableFields(rule.view as ViewName, eff, types);
    if (!allowed.length) {
      throw new BadRequestException(`「${rule.label}」没有可编辑字段：请管理员先在「系统设置 → 门店表格绑定 → AI 客服接待 · 列顺序与可选列」勾「可编辑」`);
    }
    if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) {
      throw new BadRequestException('没有提交要保存的字段');
    }
    const { fields, skipped, cleared } = normalizeFeishuFields(this.feishu, body.fields, types, allowed);
    if (!Object.keys(fields).length) {
      throw new BadRequestException(`没有可写入的字段（可编辑列：${allowed.join('、')}；跳过：${skipped.join('、') || '无'}）`);
    }
    const isCreate = !String(body.recordId || '').trim();
    let recordId = String(body.recordId || '').trim();
    if (recordId) await this.feishu.updateRecord(binding, tableId, recordId, fields, true);
    else if (rule.allowCreate) recordId = (await this.feishu.createRecord(binding, tableId, fields, true)) || '';
    else throw new BadRequestException(`「${rule.label}」不支持新增记录`);
    // 飞书写入值（时间戳 / 数组 / 布尔）转成表格展示用的字符串：前端乐观更新与缓存补丁共用同一份口径
    const saved: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields)) {
      saved[k] = Number(types[k]) === 5 ? (this.toDate(v) || this.flat(v)) : this.flat(v);
    }
    // 补丁进内存缓存而不是清空：保存后的刷新秒回，不必重拉整张飞书大表
    if (!this.patchReadCache(binding, tableId, recordId, saved, types, eff)) this.clearReadCache(binding, tableId);
    await this.audit.log(`${isCreate ? '新增' : '编辑'}${rule.label}`, rule.module, {
      userId: user.id, ip: req.ip, storeId: sid || null, targetId: recordId || undefined,
    });
    return { ok: true, source: 'feishu', updated: Object.keys(fields).length, skipped, cleared, recordId, saved };
  }

  /** 待人工接待：可改管理员勾选的列（默认接待状态 + 是否入知识库）。 */
  @RequirePerm('service_status', PERM.EDIT)
  @Post('write/status')
  async writeStatus(@Req() req: Request, @Body() body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) {
    return this.write('status', req, body);
  }

  /** AI 回复记录：可改管理员勾选的列（默认是否入知识库）。 */
  @RequirePerm('service_kbflag', PERM.EDIT)
  @Post('write/kbflag')
  async writeKbFlag(@Req() req: Request, @Body() body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) {
    return this.write('kbflag', req, body);
  }

  /** FAQ 知识库：编辑表内容（全部可写列）。 */
  @RequirePerm('service_kb', PERM.EDIT)
  @Post('write/kb')
  async writeKb(@Req() req: Request, @Body() body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) {
    return this.write('kb', req, body);
  }

  /** 成交记录（预约表）：编辑所有字段 + 新增预约写入表格。 */
  @RequirePerm('service_deal', PERM.EDIT)
  @Post('write/appointment')
  async writeAppointment(@Req() req: Request, @Body() body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) {
    return this.write('appointment', req, body);
  }

  /* ====================== 飞书推送（仅模式 A · 表驱动） ======================
   * 读待人工接待队列 → 固定模板卡片 → 群机器人 Webhook 发送（可加签）。
   * v2.8.58 起下线模式 B（应用机器人读群历史卡片）：读群需机器人进群 + 敏感权限 +
   * 发布版本，而实际用途只有「看群里已有的卡片」，投入产出不成立，整套逻辑已移除。
   * 配置含 Webhook 地址与加签密钥，属敏感凭证，四个接口全部由 SuperOnlyGuard 收口。
   * 老库里若残留 mode / chatId / chatName 字段，loadPushConfig 只读取下面四项，天然忽略。
   */

  private async pushRow(): Promise<any> {
    const rows = await db.select().from(schema.platformSettings).limit(1);
    return rows[0] || null;
  }

  private async loadPushConfig(): Promise<PushConfig> {
    const row = await this.pushRow();
    let raw: any = {};
    try { raw = JSON.parse(row?.servicePushConfig || '{}') || {}; } catch { raw = {}; }
    return {
      webhookUrl: String(raw.webhookUrl || '').trim(),
      webhookSecret: String(raw.webhookSecret || ''),
      chatLink: String(raw.chatLink || '').trim(),
      maxItems: Math.max(1, Math.min(10, Number(raw.maxItems) || 5)),
      linkField: String(raw.linkField || '').trim().slice(0, 64),
    };
  }

  /** 给前端的配置：加签密钥只报「有没有设置」，不回原文。 */
  private publicPushConfig(c: PushConfig) {
    return {
      webhookUrl: c.webhookUrl, hasSecret: !!c.webhookSecret,
      chatLink: c.chatLink, maxItems: c.maxItems, linkField: c.linkField,
    };
  }

  /** 推送配置页「跳转链接列」下拉：读当前生效门店的「待人工接待」表真实字段（超管专属）。 */
  private async pushLinkOptions(): Promise<string[]> {
    try {
      const { binding } = await this.binding();
      const tableId = await this.tableId(binding, 'queue');
      const meta = await this.feishu.listFieldMeta(binding, tableId);
      return Object.keys(meta);
    } catch { return []; }
  }

  /** 模式 A 数据源：待人工接待队列，与「待人工接待」页签同源同排序。 */
  private async queueForPush(storeId?: string) {
    const { binding, sid } = await this.binding(storeId);
    const cfg = this.config(binding);
    const { rows, types, offline, cfg: eff } = await this.readRows(binding, 'queue', sid, cfg);
    const status = eff.fields.status, want = eff.fields.pendingValue;
    const list = rows.filter((r) => this.cell(r, status).trim() === want)
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt - a.createdAt) || b.id.localeCompare(a.id));
    return { rows: list, cfg: eff, types, offline };
  }

  /**
   * 点开卡片后详情里的跳转链接列：v2.8.61 起由超管在「飞书推送配置 → 跳转链接列」按真实字段选（preferred）；
   * 没选则沿用老库 serviceFields.pushUrl / chatUrl（通常即「WA Chat URL」），再退到后台勾的「链接」列。
   * 必须是这张表里真实存在的字段，离线快照没有字段元数据时不给链接（不猜）。
   */
  private pushLinkField(cfg: { fields: ServiceFields; columns: Record<string, any> }, types: Record<string, number>, preferred = ''): string {
    const names = Object.keys(types || {});
    if (!names.length) return '';
    const candidates = [preferred, cfg.fields.pushUrl, cfg.fields.chatUrl, ...this.colConfig('queue', cfg, types).link];
    return candidates.map((s) => String(s || '').trim()).find((s) => names.includes(s)) || '';
  }

  /** 只有 http/https 且不含会破坏飞书卡片 markdown 链接语法的字符才放进卡片。 */
  private pushUrl(v: string): string {
    const s = String(v || '').trim();
    return /^https?:\/\/[^\s()<>]+$/i.test(s) ? s : '';
  }

  /** 不额外要求管理员配客户/摘要列：按常见列名猜，猜不到取最长的一段对话文本。 */
  private customerOf(r: Row): string {
    const hit = r.payload.fields.map((f) => f.label)
      .find((l) => /^客户|客户名|客户姓名|客户昵称|姓名|昵称|联系人|^user|nickname|customer/i.test(l));
    return (hit ? this.cell(r, hit) : '').slice(0, 24);
  }

  private summaryOf(r: Row, cfg: { fields: ServiceFields }): string {
    const skip = new Set([cfg.fields.status, cfg.fields.chatUrl, cfg.fields.pushUrl, cfg.fields.kbFlag, cfg.fields.amount, cfg.fields.date]);
    const hit = r.payload.fields.map((f) => f.label)
      .find((l) => !skip.has(l) && /摘要|问题|最后|最新|消息|内容|回复|咨询|需求|备注|summary|message/i.test(l));
    let v = hit ? this.cell(r, hit) : '';
    if (!v) {
      v = r.payload.fields
        .filter((f) => !skip.has(f.label) && !/日期|时间|date|url|链接/i.test(f.label))
        .map((f) => f.value).sort((a, b) => b.length - a.length)[0] || '';
    }
    return v.replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  private toPushItems(rows: Row[], cfg: { fields: ServiceFields }, limit: number, linkField: string): PushItem[] {
    return rows.slice(0, limit).map((r) => ({
      time: r.date,
      customer: this.customerOf(r),
      summary: this.summaryOf(r, cfg),
      status: this.cell(r, cfg.fields.status) || cfg.fields.pendingValue,
      source: 'AI回复记录',
      // 跳转链接字段由管理员选，服务端按白名单校验后才进卡片与预览
      url: linkField ? this.pushUrl(this.cell(r, linkField)) : '',
    }));
  }

  private bjNow(): string {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  }

  /** 固定模板的条目文本：不印 URL 文本；有链接时提示下面有「WhatsApp联系」按钮，便于客服对上客户。 */
  private pushItemText(it: PushItem, idx: number): string {
    const base = `**${idx + 1}. ${it.customer || '未知客户'}**｜${it.time || '—'}\n摘要：${it.summary || '—'}\n状态：${it.status || '—'}　来源：${it.source || '—'}`;
    return this.pushUrl(it.url) ? `${base}\n👇 点下方「${PUSH_WA_BTN}」直接联系客户` : base;
  }

  /**
   * 飞书卡片 1.0 的跳转按钮组件：一条记录一个按钮，文字固定「WhatsApp联系」。
   * url 只取 pushUrl() 白名单校验过的值（http/https、无空白和括号），未登记链接不生成按钮。
   */
  private pushAction(it: PushItem): any | null {
    const url = this.pushUrl(it.url);
    if (!url) return null;
    return {
      tag: 'action',
      actions: [{
        tag: 'button',
        text: { tag: 'plain_text', content: PUSH_WA_BTN },
        type: 'default',
        url,
      }],
    };
  }

  /** 卡片里带「WhatsApp联系」按钮的条数，用于发送结果与页头核对。 */
  private waButtonCount(items: PushItem[]): number {
    return items.filter((it) => !!this.pushUrl(it.url)).length;
  }

  private buildPushCard(items: PushItem[]): any {
    const elements: any[] = [
      { tag: 'div', text: { tag: 'lark_md', content: `**待人工接待**：${items.length} 条\n**数据来源**：AI 回复记录表（表驱动）` } },
      { tag: 'hr' },
    ];
    if (!items.length) elements.push({ tag: 'div', text: { tag: 'lark_md', content: '当前没有待人工接待的记录。' } });
    const buttons = this.waButtonCount(items);
    items.forEach((it, i) => {
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: this.pushItemText(it, i) } });
      const action = this.pushAction(it);
      if (action) elements.push(action);
    });
    elements.push({
      tag: 'note',
      elements: [{ tag: 'plain_text', content: `鵲太醫 AI 运营工作台 · 客服推送 · ${this.bjNow()}${buttons ? ` · 点「${PUSH_WA_BTN}」直接联系客户` : ''}` }],
    });
    return {
      config: { wide_screen_mode: true },
      header: {
        template: items.length ? 'blue' : 'green',
        title: { tag: 'plain_text', content: `${PUSH_CARD_MARK}（${items.length} 条）` },
      },
      elements,
    };
  }

  /** 最近一次成功「发送卡片到群」的时间（毫秒）；取审计留痕，无留痕返回 0。 */
  private async lastSentAt(): Promise<number> {
    try {
      const rows = await db.select({ createdAt: schema.auditLogs.createdAt })
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.action, PUSH_SENT_ACTION))
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(1);
      return Number(rows[0]?.createdAt) || 0;
    } catch { return 0; }
  }

  /** 读取推送配置（仅公司总管理员；加签密钥只回 hasSecret）。 */
  @UseGuards(SuperOnlyGuard)
  @Get('push/config')
  async pushConfigGet() {
    const cfg = await this.loadPushConfig();
    return { ok: true, config: this.publicPushConfig(cfg), linkFields: await this.pushLinkOptions() };
  }

  /**
   * 保存推送配置（仅公司总管理员）。Webhook、加签密钥、群链接、卡片最多条数都在这里。
   * 加签密钥留空 = 沿用已保存的；clearSecret=true 显式清空。
   * 老库配置里残留的 mode / chatId / chatName 会在本次保存时被自然丢弃。
   */
  @UseGuards(SuperOnlyGuard)
  @Post('push/config')
  async pushConfigSave(@Req() req: Request, @Body() body: any) {
    const user = (req as any).authUser as AuthUser;
    const old = await this.loadPushConfig();
    const next: PushConfig = {
      webhookUrl: String(body?.webhookUrl ?? old.webhookUrl).trim(),
      webhookSecret: body?.clearSecret ? '' : (typeof body?.webhookSecret === 'string' && body.webhookSecret.trim() ? body.webhookSecret.trim() : old.webhookSecret),
      chatLink: String(body?.chatLink ?? old.chatLink).trim(),
      maxItems: Math.max(1, Math.min(10, Number(body?.maxItems ?? old.maxItems) || 5)),
      // 只在本次提交里带了这个键时才改；不带则沿用，避免别的入口保存配置时把它清空
      linkField: body?.linkField === undefined ? old.linkField : String(body.linkField || '').trim().slice(0, 64),
    };
    if (next.webhookUrl && !PUSH_WEBHOOK_RE.test(next.webhookUrl)) {
      throw new BadRequestException('Webhook 地址需为飞书群机器人地址：https://open.feishu.cn/open-apis/bot/v2/hook/…');
    }
    // 群链接只给「在飞书打开群」按钮做跳转，不是读群凭证；仍限制官方域名避免钓鱼外链
    if (next.chatLink && !PUSH_LINK_RE.test(next.chatLink)) {
      throw new BadRequestException('群链接需为飞书官方地址（applink.feishu.cn 或 open.feishu.cn）');
    }
    if (next.linkField) {
      const fields = await this.pushLinkOptions();
      if (fields.length && !fields.includes(next.linkField)) {
        throw new BadRequestException('跳转链接列需为「待人工接待」表里真实存在的字段，请从下拉里选');
      }
    }
    const patch = { servicePushConfig: JSON.stringify(next), updatedAt: Date.now() };
    const row = await this.pushRow();
    if (row) await db.update(schema.platformSettings).set(patch as any).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('保存客服飞书推送配置', 'service_push', { userId: user.id, ip: req.ip, storeId: null });
    return { ok: true, config: this.publicPushConfig(next) };
  }

  /**
   * 推送预览（仅公司总管理员）：实时读「待人工接待」队列，合成一张「本地预览卡片」，
   * 以群卡片窗口的消息形态返回；点开卡片后的详情里能看到每条的 WA Chat URL（可点击）。
   * 这里只是合成、尚未发送；点「发送卡片到群」才会经 Webhook 推到飞书群。
   */
  @UseGuards(SuperOnlyGuard)
  @Get('push/preview')
  async pushPreview(@Query('storeId') storeId?: string, @Query('limit') limit?: string) {
    // 预览默认条数与四个页签共用同一份管理员配置；真正发到群里的卡片条数仍由 maxItems(1~10) 控制
    const lim = this.pageSize(limit, await this.viewLimit());
    const cfg = await this.loadPushConfig();
    const q = await this.queueForPush(storeId);
    const linkField = this.pushLinkField(q.cfg, q.types, cfg.linkField);
    const items = this.toPushItems(q.rows, q.cfg, lim, linkField);
    const card = this.buildPushCard(items);
    const message: PushMessage = {
      messageId: 'local-preview', title: String(card.header.title.content),
      template: String(card.header.template), time: this.bjNow(),
      sender: '鵲太醫 AI 运营工作台', senderType: 'local', items, card, local: true,
    };
    const group = { chatName: '飞书客服接待群', chatLink: cfg.chatLink };
    return {
      ok: true, messages: [message], group,
      // 兼容字段：老前端 / 外部调用仍能拿到条目与卡片 JSON
      items, total: q.rows.length, card, linkField, limit: lim,
      linkCount: items.filter((i) => i.url).length,
      waButtons: this.waButtonCount(items),
      // 供前端区分「本地预览 · 未发送」与「上次已发送到飞书群」
      lastSentAt: await this.lastSentAt(), offline: q.offline,
    };
  }

  /** 发送（仅公司总管理员）：按固定模板生成卡片，经群机器人 Webhook 推送，条数取 maxItems。 */
  @UseGuards(SuperOnlyGuard)
  @Post('push/send')
  async pushSend(@Req() req: Request, @Body() body: { storeId?: string }) {
    const user = (req as any).authUser as AuthUser;
    const cfg = await this.loadPushConfig();
    if (!cfg.webhookUrl) throw new BadRequestException('请先填写飞书群机器人 Webhook 地址并保存');
    const q = await this.queueForPush(body?.storeId);
    const linkField = this.pushLinkField(q.cfg, q.types, cfg.linkField);
    const items = this.toPushItems(q.rows, q.cfg, cfg.maxItems, linkField);
    await this.feishu.sendWebhookCard(cfg.webhookUrl, this.buildPushCard(items), cfg.webhookSecret);
    const sentAt = Date.now();
    await this.audit.log(PUSH_SENT_ACTION, 'service_push', { userId: user.id, ip: req.ip, storeId: body?.storeId || null });
    // 只有 Webhook 真正返回成功才走到这里；带上条数/按钮数/时间让前端显示「已发送」而不是「未发送」
    return { ok: true, sent: items.length, waButtons: this.waButtonCount(items), sentAt, where: 'webhook' };
  }
}
