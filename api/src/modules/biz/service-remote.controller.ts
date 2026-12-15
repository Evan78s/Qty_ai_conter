import { Controller, Get, Post, Body, Param, Query, Req, UseGuards, BadRequestException } from '@nestjs/common';
import { Request } from 'express';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { newId } from '../../db/schema';
import { AuthGuard } from '../../common/guards/auth.guard';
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
 * - 语义字段（状态列、待人工处理值、链接列、日期列、金额列）与列配置由管理员在
 *   「系统设置 → 门店表格绑定」写入 tableIds.serviceFields / serviceColumns，不硬编码列名。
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

/** 语义字段缺省值；管理员可在绑定弹窗里按真实列名改写。 */
const DEFAULT_SERVICE_FIELDS = {
  status: '接待状态', pendingValue: '待人工处理', chatUrl: 'WA Chat URL',
  kbFlag: '是否入知识库', date: '日期', amount: '金额',
};
type ServiceFields = typeof DEFAULT_SERVICE_FIELDS;

/** 日期列的常见别名：语义字段没配或配错时按这些名字兜底，避免把时间戳当文本显示。 */
const DATE_ALIASES = ['提交日期', '提交时间', '提交時間', '日期', '创建日期', '创建时间', '創建日期', '創建時間',
  '咨询日期', '咨询时间', '諮詢日期', '接待日期', '预约日期', '預約日期', 'date', 'Date'];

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

/** 飞书推送：A 表驱动（webhook 发送）/ B 群机器人卡片（只读群历史）。 */
type PushMode = 'A' | 'B';
interface PushConfig {
  mode: PushMode; webhookUrl: string; webhookSecret: string;
  chatId: string; chatName: string; chatLink: string; maxItems: number;
}
interface PushItem { time: string; customer: string; summary: string; status: string; source: string; messageId?: string }
/**
 * 群窗口里的一条消息 = 一张卡片（卡片内部可含多个待接待条目）。
 * B 模式从群历史还原；A 模式合成一张「本地预览卡片」，尚未发送。
 */
interface PushMessage {
  messageId: string; title: string; template: string; time: string;
  sender: string; senderType: 'app' | 'local'; items: PushItem[]; card: any;
  local?: boolean;      // A 模式合成的本地预览卡片（尚未发送）
  foreign?: boolean;    // 群内其它机器人推的卡片（非本系统模板）
  previewText?: string; // foreign 卡片从 elements 抽出的文本摘要
}
/** 固定模板标记：群卡片标题与解析都认它，别的机器人卡片不会被误读。 */
const PUSH_CARD_MARK = 'AI 客服待接待提醒';
const PUSH_WEBHOOK_RE = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/;
/** 群链接只允许飞书官方 applink / open 域名，防止把任意外链塞进「在飞书打开群」按钮。 */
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

  /** 读取管理员配置的语义字段与列配置；配置缺失时用缺省值/飞书字段顺序，不报错。 */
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
    const link = [...new Set([...pick(raw.link), ...(order.includes(cfg.fields.chatUrl) ? [cfg.fields.chatUrl] : [])])];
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
    if (ok(from) || ok(to)) return { start: ok(from) ? from! : '0000-01-01', end: ok(to) ? to! : '9999-12-31', label: '自定义时间段' };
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

  /** 读某视图的全量原始行；飞书故障时返回最近快照并标 offline。 */
  private async readRows(binding: any, view: ViewName, sid: string, cfg: { fields: ServiceFields; columns: Record<string, any> }) {
    const tableId = await this.tableId(binding, view);
    try {
      // 字段元数据要和记录一起拿：日期列要按类型格式化、单选/多选要把飞书选项带给前端
      const [records, meta] = await Promise.all([
        this.feishu.listRecords(binding, tableId, 100),
        this.feishu.listFieldMeta(binding, tableId),
      ]);
      const types: Record<string, number> = {};
      for (const [name, m] of Object.entries(meta)) types[name] = m.type;
      const rows = records.map((r) => this.toRow(r, cfg, types));
      this.saveSnapshot(binding, view, sid, rows, tableId).catch(() => {});
      return { rows, types, meta, tableId, offline: false };
    } catch (e: any) {
      const snap = await this.loadSnapshot(view, sid);
      if (!snap) throw e;
      return { rows: snap, types: {} as Record<string, number>, meta: {} as Record<string, any>, tableId, offline: true };
    }
  }

  /**
   * 视图取数：queue / replies / kb / appointments。
   * cursor=已加载条数，limit 默认 20（最大 100），点「查看更多」cursor += 20。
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
    const { rows, types, meta, tableId, offline } = await this.readRows(binding, v, sid, cfg);
    // 离线快照没有字段类型元数据，从快照行反推列名，保证降级时列仍可显示
    const effectiveTypes = Object.keys(types).length ? types
      : Object.fromEntries((rows[0]?.payload?.fields || []).map((f) => [f.label, 1]));
    const colCfg = this.colConfig(v, cfg, effectiveTypes);

    let filtered = rows;
    if (v === 'queue') {
      const status = cfg.fields.status, want = cfg.fields.pendingValue;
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
    const l = Math.max(1, Math.min(100, Number(limit) || 20));
    const page = filtered.slice(c, c + l);
    return {
      ok: true, view: v, source: v === 'queue' ? 'replies' : VIEWS[v].key, tableId,
      rows: page,
      // options 供编辑弹窗做下拉；单选/多选只能从飞书真实选项里选，手打会写不进去
      columns: Object.keys(effectiveTypes).map((name) => ({ name, type: effectiveTypes[name], options: meta?.[name]?.options || [] })),
      config: colCfg, fields: cfg.fields,
      // 编辑权限位与可编辑列由服务端下发，前端只负责按 app.can() 决定按钮显隐
      editModule: EDIT_MODULE[v], editable: offline ? [] : this.editableFields(v, cfg, effectiveTypes),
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
    const out = { ok: true, pendingCount: 0, dealTotal: 0, repliesCount: 0, kbCount: 0, monthLabel: '', offline: false };
    try {
      const rep = await this.readRows(binding, 'replies', sid, cfg);
      out.repliesCount = rep.rows.length;
      out.pendingCount = rep.rows.filter((r) => this.cell(r, cfg.fields.status).trim() === cfg.fields.pendingValue).length;
      out.offline = rep.offline;
    } catch { /* 单表失败不给整页报错，其它卡照常显示 */ }
    try {
      const kb = await this.readRows(binding, 'kb', sid, cfg);
      out.kbCount = kb.rows.length;
      out.offline = out.offline || kb.offline;
    } catch { /* 同上 */ }
    try {
      const ap = await this.readRows(binding, 'appointments', sid, cfg);
      const range = this.monthRange(month, from, to);
      out.monthLabel = range.label;
      out.dealTotal = ap.rows
        .filter((r) => r.date && r.date >= range.start && r.date <= range.end)
        .reduce((s, r) => s + this.num(r, cfg.fields.amount), 0);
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
    return {
      ok: true, view: v, tableId,
      fields: Object.keys(meta).map((name) => ({ name, type: meta[name].type, options: meta[name].options })),
      editable: this.editableFields(v, cfg, types),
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
    const allowed = this.editableFields(rule.view as ViewName, cfg, types);
    if (!allowed.length) {
      throw new BadRequestException(`「${rule.label}」没有可编辑字段：请管理员先在「系统设置 → 门店表格绑定」绑定子表并配置语义字段`);
    }
    if (!body.fields || typeof body.fields !== 'object' || Array.isArray(body.fields)) {
      throw new BadRequestException('没有提交要保存的字段');
    }
    const { fields, skipped, cleared } = normalizeFeishuFields(this.feishu, body.fields, types, allowed);
    if (!Object.keys(fields).length) {
      throw new BadRequestException(`没有可写入的字段（可编辑列：${allowed.join('、')}；跳过：${skipped.join('、') || '无'}）`);
    }
    const recordId = String(body.recordId || '').trim();
    if (recordId) await this.feishu.updateRecord(binding, tableId, recordId, fields, true);
    else if (rule.allowCreate) await this.feishu.createRecord(binding, tableId, fields, true);
    else throw new BadRequestException(`「${rule.label}」不支持新增记录`);
    await this.audit.log(`${recordId ? '编辑' : '新增'}${rule.label}`, rule.module, {
      userId: user.id, ip: req.ip, storeId: sid || null, targetId: recordId || undefined,
    });
    return { ok: true, source: 'feishu', updated: Object.keys(fields).length, skipped, cleared, recordId };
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

  /* ====================== 飞书推送配置（阶段 3） ======================
   * 模式 A「表驱动」：读待人工接待队列 → 固定模板卡片 → 群机器人 Webhook 发送（可加签）。
   * 模式 B「群卡片」：用应用机器人拉客服接待群历史消息，双过滤（发送者=应用机器人 且
   *   msg_type=interactive），按 message_id 去重，只解析本系统固定模板的卡片；只读不发送
   *   （自定义机器人 webhook 只能发不能读，B 模式必须用企业自建应用机器人 + 敏感权限
   *   im:message.group_msg）。A / B 共用同一套预览条目 {时间,客户,摘要,状态,来源} 与卡片模板。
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
      mode: raw.mode === 'B' ? 'B' : 'A',
      webhookUrl: String(raw.webhookUrl || '').trim(),
      webhookSecret: String(raw.webhookSecret || ''),
      chatId: String(raw.chatId || '').trim(),
      chatName: String(raw.chatName || '').trim(),
      chatLink: String(raw.chatLink || '').trim(),
      maxItems: Math.max(1, Math.min(10, Number(raw.maxItems) || 5)),
    };
  }

  /** 给前端的配置：加签密钥只报「有没有设置」，不回原文。 */
  private publicPushConfig(c: PushConfig) {
    return {
      mode: c.mode, webhookUrl: c.webhookUrl, hasSecret: !!c.webhookSecret,
      chatId: c.chatId, chatName: c.chatName, chatLink: c.chatLink, maxItems: c.maxItems,
    };
  }

  /** 群消息 / 机器人接口只需要凭证与 appToken，取任一绑定即可（没有绑定也能用平台默认凭证）。 */
  private async credBinding(): Promise<any> {
    const rows = await db.select().from(schema.storeFeishuBindings).limit(1);
    return rows[0] || { credentialId: null, appToken: '' };
  }

  /** 模式 A 数据源：待人工接待队列，与「待人工接待」页签同源同排序。 */
  private async queueForPush(storeId?: string) {
    const { binding, sid } = await this.binding(storeId);
    const cfg = this.config(binding);
    const { rows, offline } = await this.readRows(binding, 'queue', sid, cfg);
    const status = cfg.fields.status, want = cfg.fields.pendingValue;
    const list = rows.filter((r) => this.cell(r, status).trim() === want)
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt - a.createdAt) || b.id.localeCompare(a.id));
    return { rows: list, cfg, offline };
  }

  /** 不额外要求管理员配客户/摘要列：按常见列名猜，猜不到取最长的一段对话文本。 */
  private customerOf(r: Row): string {
    const hit = r.payload.fields.map((f) => f.label)
      .find((l) => /^客户|客户名|客户姓名|客户昵称|姓名|昵称|联系人|^user|nickname|customer/i.test(l));
    return (hit ? this.cell(r, hit) : '').slice(0, 24);
  }

  private summaryOf(r: Row, cfg: { fields: ServiceFields }): string {
    const skip = new Set([cfg.fields.status, cfg.fields.chatUrl, cfg.fields.kbFlag, cfg.fields.amount, cfg.fields.date]);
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

  private toPushItems(rows: Row[], cfg: { fields: ServiceFields }, limit: number): PushItem[] {
    return rows.slice(0, limit).map((r) => ({
      time: r.date,
      customer: this.customerOf(r),
      summary: this.summaryOf(r, cfg),
      status: this.cell(r, cfg.fields.status) || cfg.fields.pendingValue,
      source: 'AI回复记录',
    }));
  }

  private bjNow(): string {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
  }

  /** 固定模板的条目文本；解析群卡片时按同一格式反解（见 parsePushCard）。 */
  private pushItemText(it: PushItem, idx: number): string {
    return `**${idx + 1}. ${it.customer || '未知客户'}**｜${it.time || '—'}\n摘要：${it.summary || '—'}\n状态：${it.status || '—'}　来源：${it.source || '—'}`;
  }

  private buildPushCard(items: PushItem[], mode: PushMode): any {
    const elements: any[] = [
      { tag: 'div', text: { tag: 'lark_md', content: `**待人工接待**：${items.length} 条\n**数据来源**：${mode === 'A' ? 'AI 回复记录表（表驱动）' : '客服接待群机器人卡片'}` } },
      { tag: 'hr' },
    ];
    if (!items.length) elements.push({ tag: 'div', text: { tag: 'lark_md', content: '当前没有待人工接待的记录。' } });
    items.forEach((it, i) => elements.push({ tag: 'div', text: { tag: 'lark_md', content: this.pushItemText(it, i) } }));
    elements.push({ tag: 'note', elements: [{ tag: 'plain_text', content: `鵲太醫 AI 运营工作台 · 客服推送 · ${this.bjNow()}` }] });
    return {
      config: { wide_screen_mode: true },
      header: {
        template: items.length ? 'blue' : 'green',
        title: { tag: 'plain_text', content: `${PUSH_CARD_MARK}（${items.length} 条）` },
      },
      elements,
    };
  }

  /** 反解本系统模板发出的交互卡片；标题不带标记或格式对不上返回空（不误读别的机器人卡片）。 */
  private parsePushCard(card: any): PushItem[] {
    const title = String(card?.header?.title?.content || '');
    if (!title.includes(PUSH_CARD_MARK)) return [];
    const out: PushItem[] = [];
    for (const el of (Array.isArray(card?.elements) ? card.elements : [])) {
      const txt = el?.text?.content;
      if (typeof txt !== 'string') continue;
      const lines = txt.split('\n');
      const m = String(lines[0] || '').match(/^\*\*\d+\.\s*(.*?)\*\*(?:｜(.*))?$/);
      if (!m) continue;
      const summary = (lines.find((l) => l.startsWith('摘要：')) || '').slice(3);
      const st = (lines.find((l) => l.startsWith('状态：')) || '').slice(3);
      const sm = st.match(/^(.*?)(?:[　\s]+来源：(.*))?$/);
      // 空值在卡片里显示成「未知客户 / —」，反解时还原成空串，保证与源条目一致
      const clean = (v: any) => (v === '—' ? '' : String(v || '').trim());
      out.push({
        customer: clean(m[1]).replace(/^未知客户$/, ''), time: clean(m[2]),
        summary: clean(summary), status: clean(sm?.[1]), source: clean(sm?.[2]),
      });
    }
    return out;
  }

  /** 群消息时间（毫秒时间戳 → 北京时间 YYYY-MM-DD HH:mm）。 */
  private msgTime(v: any): string {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return '';
    const ms = n < 1e11 ? n * 1000 : n;
    const d = new Date(ms + 8 * 3600 * 1000);
    return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' ');
  }

  /** 非本系统模板的卡片也要能看：从 elements 里递归抽 lark_md / plain_text 做摘要。 */
  private cardPreviewText(card: any): string {
    const parts: string[] = [];
    const walk = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.content === 'string' && node.content.trim()) parts.push(node.content.trim());
      if (Array.isArray(node.elements)) node.elements.forEach(walk);
      if (node.text && typeof node.text === 'object') walk(node.text);
      if (Array.isArray(node.fields)) node.fields.forEach(walk);
    };
    (Array.isArray(card?.elements) ? card.elements : []).forEach(walk);
    return parts.join(' / ').replace(/\s+/g, ' ').slice(0, 160);
  }

  /**
   * 模式 B：拉群历史 → 只保留「机器人发的交互卡片」→ 还原成一条条群消息。
   * 群里现成的卡片未必由本系统发出，所以不硬绑定应用机器人 open_id、也不强制标题标记：
   * 凡 sender_type=app 的 interactive 卡片都进窗口；标题带 PUSH_CARD_MARK 的额外解析出
   * 结构化待接待条目，其余保留标题 + 文本摘要 + 原始 JSON 供点击查看。
   * 一页里常夹杂大量普通消息，自动续页最多 5 次凑够 limit 张卡片；
   * nextCursor 用最后一页的 page_token，前端「加载更早卡片」从这里继续。
   */
  private async groupMessages(cfg: PushConfig, cursor: string, limit: number) {
    const b = await this.credBinding();
    let botName = '应用机器人';
    try { botName = (await this.feishu.botInfo(b)).name || botName; } catch { /* 名称只用于本系统卡片显示 */ }
    const messages: PushMessage[] = [];
    const seen = new Set<string>();
    let token = String(cursor || ''); let hasMore = false; let pages = 0;
    while (messages.length < limit && pages < 5) {
      const d = await this.feishu.listChatMessages(b, cfg.chatId, { pageSize: 20, pageToken: token });
      pages++;
      for (const msg of d.items) {
        if (String(msg?.msg_type || '') !== 'interactive') continue;
        const sender = msg?.sender || {};
        if (String(sender.sender_type || '') !== 'app') continue; // 排除人发的消息 / 卡片
        const mid = String(msg?.message_id || '');
        if (!mid || seen.has(mid)) continue;
        let card: any = null;
        try { card = JSON.parse(String(msg?.body?.content || '{}')); } catch { continue; }
        const title = String(card?.header?.title?.content || '') || '群内交互卡片';
        const isOurs = title.includes(PUSH_CARD_MARK);
        seen.add(mid);
        messages.push({
          messageId: mid, title, template: String(card?.header?.template || 'blue'),
          time: this.msgTime(msg?.create_time),
          sender: isOurs ? botName : '群机器人', senderType: 'app',
          items: isOurs ? this.parsePushCard(card) : [], card,
          foreign: !isOurs, previewText: isOurs ? '' : this.cardPreviewText(card),
        });
        if (messages.length >= limit) break;
      }
      token = d.pageToken; hasMore = !!d.hasMore;
      if (!hasMore || !token) { hasMore = false; token = ''; break; }
    }
    return { messages, botName, hasMore, nextCursor: token };
  }

  /**
   * 列出应用机器人已在的群，供后台下拉直接选「客服接待群」，免去手抄 chat_id。
   * 加群 applink / link_token 不是 API 凭证，飞书没有把它换成 chat_id 的接口；
   * 因此只能按机器人实际所在的群给候选。读不到时返回 ok:false + 原因，不让整页报错。
   */
  @RequirePerm('service_push', PERM.VIEW)
  @Get('push/chats')
  async pushChats() {
    const b = await this.credBinding();
    let botName = '应用机器人';
    try { botName = (await this.feishu.botInfo(b)).name || botName; } catch { /* 忽略：名称只用于界面显示 */ }
    try {
      const list = await this.feishu.listChats(b);
      const chats = list
        .filter((c) => String(c?.chat_type || '') === 'group' || !c?.chat_type)
        .map((c) => ({
          chatId: String(c?.chat_id || ''), name: String(c?.name || '未命名群'),
          avatar: String(c?.avatar || ''), chatType: String(c?.chat_type || 'group'),
          shareLink: String(c?.share_link || c?.shareLink || ''),
        }))
        .filter((c) => c.chatId);
      return { ok: true, botName, chats };
    } catch (e: any) {
      return { ok: false, botName, chats: [], error: e?.message || '读取群列表失败' };
    }
  }

  /** 读取推送配置（VIEW 可看；加签密钥只回 hasSecret）。 */
  @RequirePerm('service_push', PERM.VIEW)
  @Get('push/config')
  async pushConfigGet() {
    const cfg = await this.loadPushConfig();
    return { ok: true, config: this.publicPushConfig(cfg) };
  }

  /**
   * 保存推送配置（EDIT）。模式切换、Webhook、加签密钥、群 chat_id、卡片最多条数都在这里。
   * 加签密钥留空 = 沿用已保存的；clearSecret=true 显式清空。
   */
  @RequirePerm('service_push', PERM.EDIT)
  @Post('push/config')
  async pushConfigSave(@Req() req: Request, @Body() body: any) {
    const user = (req as any).authUser as AuthUser;
    const old = await this.loadPushConfig();
    const next: PushConfig = {
      mode: body?.mode === 'B' ? 'B' : 'A',
      webhookUrl: String(body?.webhookUrl ?? old.webhookUrl).trim(),
      webhookSecret: body?.clearSecret ? '' : (typeof body?.webhookSecret === 'string' && body.webhookSecret.trim() ? body.webhookSecret.trim() : old.webhookSecret),
      chatId: String(body?.chatId ?? old.chatId).trim(),
      chatName: String(body?.chatName ?? old.chatName).trim().slice(0, 60),
      chatLink: String(body?.chatLink ?? old.chatLink).trim(),
      maxItems: Math.max(1, Math.min(10, Number(body?.maxItems ?? old.maxItems) || 5)),
    };
    if (next.webhookUrl && !PUSH_WEBHOOK_RE.test(next.webhookUrl)) {
      throw new BadRequestException('Webhook 地址需为飞书群机器人地址：https://open.feishu.cn/open-apis/bot/v2/hook/…');
    }
    // 群链接只是给「在飞书打开群」按钮用的跳转地址，不是读群凭证；仍限制官方域名避免钓鱼外链
    if (next.chatLink && !PUSH_LINK_RE.test(next.chatLink)) {
      throw new BadRequestException('群链接需为飞书官方地址（applink.feishu.cn 或 open.feishu.cn）');
    }
    const patch = { servicePushConfig: JSON.stringify(next), updatedAt: Date.now() };
    const row = await this.pushRow();
    if (row) await db.update(schema.platformSettings).set(patch as any).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('保存客服飞书推送配置', 'service_push', { userId: user.id, ip: req.ip, storeId: null });
    return { ok: true, config: this.publicPushConfig(next) };
  }

  /**
   * 群卡片窗口预览（VIEW）。mode 不传按已保存的模式：
   * A = 合成一张「本地预览卡片」（实时读表，含 offline 标记，尚未发到群里）；
   * B = 群内机器人卡片消息流（cursor 为 page_token，每次最多 20 张卡片，自动续页凑够）。
   * 返回 messages（一条消息 = 一张卡片，卡片内含多个待接待条目）与 group（群名 / 群链接 / 机器人名）。
   */
  @RequirePerm('service_push', PERM.VIEW)
  @Get('push/preview')
  async pushPreview(
    @Query('storeId') storeId?: string, @Query('mode') mode?: string,
    @Query('cursor') cursor?: string, @Query('limit') limit?: string,
  ) {
    const cfg = await this.loadPushConfig();
    const m: PushMode = mode === 'A' || mode === 'B' ? mode : cfg.mode;
    const lim = Math.max(1, Math.min(20, Number(limit) || 20)); // 群窗口一次最多 20 张卡片
    const group = {
      chatId: cfg.chatId, chatName: cfg.chatName || '飞书客服接待群',
      chatLink: cfg.chatLink, botName: '应用机器人',
    };
    if (m === 'A') {
      const q = await this.queueForPush(storeId);
      // A 模式没有真实群消息，合成一张「本地预览卡片」：点了发送卡片到群才会出现在飞书群里
      const items = this.toPushItems(q.rows, q.cfg, lim);
      const card = this.buildPushCard(items, 'A');
      const message: PushMessage = {
        messageId: 'local-preview', title: String(card.header.title.content),
        template: String(card.header.template), time: this.bjNow(),
        sender: '鵲太醫 AI 运营工作台', senderType: 'local', items, card, local: true,
      };
      return {
        ok: true, mode: m, messages: [message], items, total: q.rows.length,
        hasMore: false, nextCursor: '', offline: q.offline, group,
      };
    }
    if (!cfg.chatId) throw new BadRequestException('请管理员先在「客服接待群」下拉里选群（或手填 chat_id）并保存，再查看群卡片');
    const g = await this.groupMessages(cfg, String(cursor || ''), lim);
    group.botName = g.botName;
    return {
      ok: true, mode: m, messages: g.messages,
      items: g.messages.flatMap((x) => x.items), total: g.messages.length,
      hasMore: g.hasMore, nextCursor: g.nextCursor, offline: false, group,
    };
  }

  /**
   * 模式 A 发送：按固定模板生成卡片，经群机器人 Webhook 推送（条数取 maxItems）。
   * 模式 B 只读群卡片，发送由群内机器人负责，这里明确拒绝而不是假装成功。
   */
  @RequirePerm('service_push', PERM.EDIT)
  @Post('push/send')
  async pushSend(@Req() req: Request, @Body() body: { storeId?: string; mode?: string }) {
    const user = (req as any).authUser as AuthUser;
    const cfg = await this.loadPushConfig();
    const m: PushMode = body?.mode === 'A' || body?.mode === 'B' ? body.mode : cfg.mode;
    if (m === 'B') {
      throw new BadRequestException('模式 B（群卡片）只读取群内机器人推送的卡片，发送由群内机器人完成；需要从系统推送请切到模式 A 并配置 Webhook');
    }
    if (!cfg.webhookUrl) throw new BadRequestException('请先填写飞书群机器人 Webhook 地址并保存');
    const q = await this.queueForPush(body?.storeId);
    const items = this.toPushItems(q.rows, q.cfg, cfg.maxItems);
    await this.feishu.sendWebhookCard(cfg.webhookUrl, this.buildPushCard(items, 'A'), cfg.webhookSecret);
    await this.audit.log('客服飞书推送卡片', 'service_push', { userId: user.id, ip: req.ip, storeId: body?.storeId || null });
    return { ok: true, mode: 'A', sent: items.length, where: 'webhook' };
  }
}
