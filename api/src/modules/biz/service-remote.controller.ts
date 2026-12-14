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

/** 各视图的编辑授权位（与 constants.MODULES / 权限矩阵一致）。 */
const EDIT_MODULE: Record<ViewName, string> = {
  queue: 'service_status', replies: 'service_kbflag', kb: 'service_kb', appointments: 'service_deal',
};

/**
 * 写入规则：静态路由 + 静态 @RequirePerm，避免用动态路径参数绕过 RolesGuard。
 * mode=single 只允许改语义字段一列；mode=all 允许该表全部可写列。
 */
const WRITE_RULES = {
  status: { module: 'service_status', view: 'queue', label: '待人工接待 · 接待状态', mode: 'single', allowCreate: false },
  kbflag: { module: 'service_kbflag', view: 'replies', label: 'AI 回复记录 · 是否入知识库', mode: 'single', allowCreate: false },
  kb: { module: 'service_kb', view: 'kb', label: 'FAQ 知识库', mode: 'all', allowCreate: false },
  appointment: { module: 'service_deal', view: 'appointments', label: '预约表 / 成交记录', mode: 'all', allowCreate: true },
} as const;
type WriteKind = keyof typeof WRITE_RULES;

interface Row {
  id: string;
  date: string;
  createdAt: number;
  source: 'feishu';
  payload: { fields: { label: string; value: string }[]; date: string };
}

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

  /** 视图的列配置：queue 沿用 replies 的列；未配置的字段补齐到末尾，飞书新增列不会丢。 */
  private colConfig(view: ViewName, cfg: { fields: ServiceFields; columns: Record<string, any> }, types: Record<string, number>) {
    const key = view === 'queue' ? 'replies' : view;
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

  /**
   * 该视图允许编辑的列名（服务端字段白名单，前端隐藏按钮不算数）：
   * queue 仅「接待状态」、replies 仅「是否入知识库」，kb/appointments 为该表全部可写列。
   * 顺序跟随管理员配的列池，未配置的列补到末尾，保证弹窗字段顺序与页面一致。
   */
  private editableFields(view: ViewName, cfg: { fields: ServiceFields; columns: Record<string, any> }, types: Record<string, number>): string[] {
    const writable = Object.keys(types).filter((n) => this.feishu.isWritableFieldType(types[n]) && Number(types[n]) !== 11);
    if (view === 'queue') return writable.includes(cfg.fields.status) ? [cfg.fields.status] : [];
    if (view === 'replies') return writable.includes(cfg.fields.kbFlag) ? [cfg.fields.kbFlag] : [];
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

  private toRow(rec: any, cfg: { fields: ServiceFields }): Row {
    const f = rec?.fields || {};
    const fields = Object.entries(f).map(([label, value]) => ({ label, value: this.flat(value) }));
    const raw = f[cfg.fields.date] ?? f['日期'] ?? f['date'] ?? f['创建时间'] ?? rec?.created_time;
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
      const records = await this.feishu.listRecords(binding, tableId, 100);
      const rows = records.map((r) => this.toRow(r, cfg));
      this.saveSnapshot(binding, view, sid, rows, tableId).catch(() => {});
      return { rows, types: await this.feishu.listFieldTypes(binding, tableId), tableId, offline: false };
    } catch (e: any) {
      const snap = await this.loadSnapshot(view, sid);
      if (!snap) throw e;
      return { rows: snap, types: {} as Record<string, number>, tableId, offline: true };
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
    const { rows, types, tableId, offline } = await this.readRows(binding, v, sid, cfg);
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
      rows: page, columns: Object.keys(effectiveTypes).map((name) => ({ name, type: effectiveTypes[name] })),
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

  /** 后台绑定弹窗下拉用：按视图返回该子表的真实字段名与飞书类型。 */
  @Get('table-fields')
  async tableFields(@Query('storeId') storeId?: string, @Query('view') view?: string) {
    const v = (view && Object.prototype.hasOwnProperty.call(VIEWS, view) ? view : 'replies') as ViewName;
    const { binding } = await this.binding(storeId);
    const tableId = await this.tableId(binding, v);
    const types = await this.feishu.listFieldTypes(binding, tableId);
    return { ok: true, view: v, tableId, fields: Object.keys(types).map((name) => ({ name, type: types[name] })) };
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

  /** 待人工接待：只改「接待状态」一列。 */
  @RequirePerm('service_status', PERM.EDIT)
  @Post('write/status')
  async writeStatus(@Req() req: Request, @Body() body: { storeId?: string; recordId?: string; fields?: Record<string, any> }) {
    return this.write('status', req, body);
  }

  /** AI 回复记录：只改「是否入知识库」一列。 */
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
}
