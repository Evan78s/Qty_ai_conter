import { Controller, Get, Post, Delete, Body, Param, Query, Req, Res, UseGuards, BadRequestException } from '@nestjs/common';
import { Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthUser } from '../../common/context';
import { resolveStoreIds } from '../../common/scoped-repo';
import { FeishuService } from '../../common/feishu.service';
import { AuditService } from '../../common/audit.service';
import { PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';

/**
 * 业务模块的飞书直读：店铺业绩 / 门店档案 / 价目表各读自己配置的子表。
 * 配置优先、名称兜底；前端在失败时可降级到本地 biz_records，数据不丢。
 */
@Controller('api/biz-remote')
@UseGuards(AuthGuard)
export class BizRemoteController {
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

  /**
   * 数据源诊断：一次返回绑定、子表解析、字段、记录数、样本与真实错误。
   * 任一环节失败都记进 errors 而不抛出，便于前端"照出"到底哪一步断了。
   */
  @Get('diagnose')
  async diagnose(@Query('storeId') storeId?: string) {
    const sid = !storeId || storeId === 'all' ? '' : String(storeId);
    const rows = await db.select().from(schema.storeFeishuBindings);
    const stores = await db.select().from(schema.stores);
    const storeMap = new Map(stores.map((s) => [s.id, s.name]));
    const mask = (t: string) => t ? `${t.slice(0, 6)}…${t.slice(-4)}` : '';
    const bindings = rows.map((r) => ({
      id: r.id, storeId: r.storeId, storeName: storeMap.get(r.storeId) || r.storeId,
      appToken: mask(r.appToken), tableIds: this.feishu.tableIds(r), status: r.status, lastError: r.lastError || '',
    }));
    const errors: string[] = [];
    const binding = sid ? rows.find((r) => r.storeId === sid) : rows.find((r) => r.status === 'active');
    const result: any = { scope: sid || 'all(第一个启用绑定)', bindings, binding: null, performance: null, ledger: null, errors };
    if (!binding) {
      errors.push(sid ? `门店「${storeMap.get(sid) || sid}」尚未绑定飞书表格` : '尚无任何启用的飞书表格绑定');
      return result;
    }
    result.binding = { storeId: binding.storeId, storeName: storeMap.get(binding.storeId) || binding.storeId, appToken: mask(binding.appToken), status: binding.status };
    const inspect = async (label: string, resolve: () => Promise<string>) => {
      try {
        const tables = await this.feishu.listTables(binding);
        let tableId: string;
        try { tableId = await resolve(); }
        catch (e: any) {
          // 未配置且名称匹配失败：列出候选子表供选择，不直接判死
          errors.push(`${label}：${e.message || '子表未配置/未匹配'}。可选子表：${tables.map((t) => t.name).join('、') || '无'}`);
          return { tableId: '', tableName: '', fields: [], recordCount: 0, sample: [], candidateTables: tables };
        }
        const tableName = tables.find((t) => t.tableId === tableId)?.name || '';
        const fields = await this.feishu.listFields(binding, tableId);
        const records = await this.feishu.listRecords(binding, tableId, 5);
        const sample = records.slice(0, 3).map((r: any) => r.fields || {});
        const all = await this.feishu.listRecords(binding, tableId, 500);
        return { tableId, tableName, fields, recordCount: all.length, sample, candidateTables: tables };
      } catch (e: any) {
        errors.push(`${label}：${e.message || '读取失败'}`);
        return { tableId: '', tableName: '', fields: [], recordCount: 0, sample: [], candidateTables: [] };
      }
    };
    result.performance = await inspect('门店周月汇总', () => this.feishu.resolvePerformanceTable(binding));
    result.ledger = await inspect('每日对账', () => this.feishu.resolveLedgerTable(binding));
    return result;
  }

  /**
   * 数据源元信息：一次返回各模块「真正读到的子表名 / 条数 / 日期范围」，供看板状态栏显示与核对。
   * 与 diagnose 的区别：这里只做轻量解析+计数，不列字段样本，前端每次点「读取数据」都会刷新。
   * 必须声明在 @Get(':type') 之前，否则会被动态路由当成 type 吃掉。
   */
  @Get('meta')
  async meta(@Query('storeId') storeId?: string) {
    const sid = !storeId || storeId === 'all' ? '' : String(storeId);
    const rows = await db.select().from(schema.storeFeishuBindings);
    const binding = sid ? rows.find((r) => r.storeId === sid) : rows.find((r) => r.status === 'active');
    const empty = () => ({ tableId: '', tableName: '', count: 0, minDate: '', maxDate: '', error: '' });
    const out: any = { ledger: empty(), performance: empty(), store: empty(), price: empty() };
    if (!binding) {
      const msg = sid ? '当前门店未绑定飞书表格' : '尚无启用的飞书表格绑定';
      for (const k of Object.keys(out)) out[k].error = msg;
      return out;
    }
    let tables: { tableId: string; name: string }[] = [];
    try { tables = await this.feishu.listTables(binding); }
    catch (e: any) {
      const msg = `拉取子表列表失败：${e?.message || '未知错误'}`;
      for (const k of Object.keys(out)) out[k].error = msg;
      return out;
    }
    const inspect = async (key: string, resolve: () => Promise<string>) => {
      try {
        const tableId = await resolve();
        const tableName = tables.find((t) => t.tableId === tableId)?.name || tableId;
        const records = await this.feishu.listRecords(binding, tableId, 500);
        const dates = records
          .map((r) => this.feishu.normalizeRecord(r, key, sid).payload?.date)
          .filter((d: any) => !!d).map((d: any) => String(d)).sort();
        out[key] = {
          tableId, tableName, count: records.length,
          minDate: dates[0] || '', maxDate: dates[dates.length - 1] || '', error: '',
        };
      } catch (e: any) { out[key].error = e?.message || '读取失败'; }
    };
    await Promise.all([
      inspect('ledger', () => this.feishu.resolveLedgerTable(binding)),
      inspect('performance', () => this.feishu.resolvePerformanceTable(binding)),
      inspect('store', () => this.feishu.resolveStoreTable(binding)),
      inspect('price', () => this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格'])),
    ]);
    return out;
  }

  /**
   * 项目价目表列配置：飞书子表的真实字段顺序 + 后台可调的生效顺序 + 中文别名。
   * 默认顺序 = 飞书表格字段顺序；后台在「系统设置 → 门店表格绑定」把顺序存进
   * tableIds.priceColumnOrder（数组）覆盖默认；「ID」字段固定排第一。
   * 「service-name」显示为「项目名称」但不再锁位，顺序随其它列一起可调。
   * 必须声明在 @Get(':type') 之前，否则会被动态路由当成 type 吃掉。
   */
  @Get('price-columns')
  async priceColumns(@Query('storeId') storeId?: string) {
    const { binding } = await this.binding(storeId);
    const tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    const fields = await this.feishu.listFields(binding, tableId);
    // 带上飞书字段类型：编辑弹窗要按真实类型渲染控件、并在写入时过滤自动编号/公式/附件等不可写列
    const types = await this.feishu.listFieldTypes(binding, tableId);
    const ids = this.feishu.tableIds(binding) as any;
    const cfg = this.effectivePriceOrder(fields, ids.priceColumnOrder);
    const tables = await this.feishu.listTables(binding).catch(() => [] as { tableId: string; name: string }[]);
    return {
      tableId, tableName: tables.find((t) => t.tableId === tableId)?.name || '',
      fields, types, order: cfg.order, idField: cfg.idField, nameField: cfg.nameField, labels: cfg.labels,
      configured: Array.isArray(ids.priceColumnOrder) && ids.priceColumnOrder.length > 0,
    };
  }

  /** 归一化列名：忽略大小写、空格、下划线、连字符，便于识别 service-name / service_name 等写法。 */
  private priceColNorm(s: string): string {
    return String(s || '').trim().toLowerCase().replace(/[\s_-]/g, '');
  }

  /** 价目表「项目名称」对应的真实字段（优先 service-name，兼容旧中文列名）；只用于中文别名，不锁位。 */
  private priceNameField(fields: string[]): string {
    for (const alias of ['service-name', 'service_name', 'servicename', '项目名称', '名称', 'name']) {
      const hit = fields.find((f) => this.priceColNorm(f) === this.priceColNorm(alias));
      if (hit) return hit;
    }
    return '';
  }

  /** 价目表固定第一列的「ID」字段（兼容 id / 编号 / 项目ID / service-id 等写法）。找不到时返回空，不强行锁列。 */
  private priceIdField(fields: string[]): string {
    for (const alias of ['ID', 'id', '编号', '项目ID', '项目id', 'service-id', 'service_id', 'serviceid']) {
      const hit = fields.find((f) => this.priceColNorm(f) === this.priceColNorm(alias));
      if (hit) return hit;
    }
    return '';
  }

  /** 按真实列从候选列名里挑一个（写飞书时用真实列名，避免被 createRecord 过滤掉）。 */
  private pickPriceColumn(fields: string[], candidates: string[]): string {
    for (const c of candidates) {
      const hit = fields.find((f) => this.priceColNorm(f) === this.priceColNorm(c));
      if (hit) return hit;
    }
    return '';
  }

  /** 生效列顺序：后台配置优先（过滤失效列）→ 飞书顺序补新增列 → ID 列固定第一。 */
  private effectivePriceOrder(fields: string[], saved: any): { order: string[]; idField: string; nameField: string; labels: Record<string, string> } {
    let picked: string[] = [];
    if (Array.isArray(saved)) picked = saved.map((x) => String(x).trim()).filter(Boolean);
    else if (typeof saved === 'string' && saved.trim()) {
      try { const a = JSON.parse(saved); picked = Array.isArray(a) ? a.map(String) : [saved]; }
      catch { picked = saved.split(/[,，]/).map((x) => x.trim()); }
    }
    const order = picked.filter((c) => fields.includes(c));
    for (const f of fields) if (!order.includes(f)) order.push(f);
    const idField = this.priceIdField(fields);
    if (idField) {
      const i = order.indexOf(idField);
      if (i >= 0) order.splice(i, 1); // 已在第一位也要先移除，否则 unshift 会重复
      order.unshift(idField);
    }
    const nameField = this.priceNameField(fields);
    const labels: Record<string, string> = {};
    if (nameField && nameField !== idField) labels[nameField] = '项目名称';
    return { order, idField, nameField, labels };
  }

  /**
   * 按模块读取：type = performance(店铺周月汇总) / ledger(门店每日台账) / store(门店档案) / price(价目表)。
   * 飞书读取成功时把结果写入 sync_mappings 只读快照；飞书故障/限流时返回最近快照并通过响应头标注离线。
   * 快照仅作只读降级，不改变"业务以飞书为准"的原则。
   */
  @Get(':type')
  async read(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param('type') type: string, @Query('storeId') storeId?: string) {
    const user = (req as any).authUser as AuthUser;
    const visible = await resolveStoreIds(user);
    const { binding, sid } = await this.binding(storeId);
    const scope = sid || '__all__';
    const snapKey = `${type}_${scope}`;
    let tableId: string;
    if (type === 'performance') tableId = await this.feishu.resolvePerformanceTable(binding);
    else if (type === 'ledger') tableId = await this.feishu.resolveLedgerTable(binding);
    else if (type === 'store') tableId = await this.feishu.resolveStoreTable(binding);
    else if (type === 'price') tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    else throw new BadRequestException(`暂不支持的飞书模块：${type}`);

    let rows: any[];
    try {
      const records = await this.feishu.listRecords(binding, tableId, 500);
      rows = records.map((r) => this.feishu.normalizeRecord(r, type, sid));
      // 读成功写快照（整批一个 mapping，bizKey 固定 latest）。失败不影响主流程。
      this.saveSnapshot(binding, scope, snapKey, type, rows, tableId).catch(() => {});
    } catch (e: any) {
      const snap = await this.loadSnapshot(scope, snapKey);
      if (!snap) throw e; // 没有快照可降级：保持原报错
      rows = snap;
      res.setHeader('X-Data-Offline', '1');
      res.setHeader('X-Data-Snapshot-At', String((snap[0] as any)?.snapshotAt || ''));
      res.setHeader('X-Data-Error', String(e?.message || '飞书读取失败').slice(0, 200));
    }
    return rows.filter((r) => user.isSuper || r.storeId === '' || visible.includes(r.storeId));
  }

  /** 写只读降级快照：整批记录存一个 mapping 的 snapshotJson，附时间戳。 */
  private async saveSnapshot(binding: any, scope: string, bizKey: string, type: string, rows: any[], tableId: string) {
    const payload = JSON.stringify({ snapshotAt: Date.now(), bizType: type, rows });
    const where = [eq(schema.syncMappings.storeId, scope), eq(schema.syncMappings.bizType, 'read_snapshot'), eq(schema.syncMappings.bizKey, bizKey)] as const;
    const existing = (await db.select().from(schema.syncMappings).where(where as any).limit(1))[0];
    const patch: any = {
      snapshotJson: payload, lastSyncedAt: Date.now(), lastError: '', status: 'synced',
      feishuAppToken: binding.appToken || '', feishuTableId: tableId,
    };
    if (existing) await db.update(schema.syncMappings).set(patch).where(where as any);
    else await db.insert(schema.syncMappings).values({
      id: (await import('../../db/schema')).newId('sm'),
      tenantId: (binding as any).tenantId || '', storeId: scope, bizType: 'read_snapshot', bizKey,
      ...patch,
    } as any);
  }

  /** 读只读降级快照：解析 rows 并附带时间戳供前端标注。 */
  private async loadSnapshot(scope: string, bizKey: string): Promise<any[] | null> {
    try {
      const where = [eq(schema.syncMappings.storeId, scope), eq(schema.syncMappings.bizType, 'read_snapshot'), eq(schema.syncMappings.bizKey, bizKey)] as const;
      const row = (await db.select().from(schema.syncMappings).where(where as any).limit(1))[0];
      if (!row?.snapshotJson) return null;
      const obj = JSON.parse(row.snapshotJson);
      if (!Array.isArray(obj?.rows)) return null;
      const stamp = obj.snapshotAt || row.lastSyncedAt || 0;
      for (const r of obj.rows) r.snapshotAt = stamp; // 单行也带时间戳，便于逐条核对
      return obj.rows;
    } catch { return null; }
  }

  /**
   * 把编辑弹窗提交的「真实列名 → 值」规整成飞书可写的 fields：
   * ①只留表里存在且可写的列（自动编号/公式/附件/人员等系统字段一律跳过）；
   * ②按飞书类型转换（数字、日期时间戳、多选数组、复选框布尔）；
   * ③空值转 null，飞书据此清空该单元格，这样「清空某一列」也能保存。
   * 返回 skipped/cleared 供前端提示，绝不静默丢数据。
   */
  private normalizePriceFields(raw: Record<string, any>, types: Record<string, number>) {
    const fields: Record<string, any> = {};
    const skipped: string[] = [];
    const cleared: string[] = [];
    for (const [k, v] of Object.entries(raw || {})) {
      const t = types[k];
      if (t === undefined) { skipped.push(`${k}（表里已无此列）`); continue; }
      if (!this.feishu.isWritableFieldType(t) || Number(t) === 11) { skipped.push(`${k}（系统/人员列不可编辑）`); continue; }
      const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
      if (empty) { fields[k] = null; cleared.push(k); continue; }
      if (Number(t) === 2) { // 数字列：必须传数字类型，传 "62" 会报错
        const n = Number(v);
        if (!Number.isFinite(n)) { skipped.push(`${k}（不是有效数字）`); continue; }
        fields[k] = n;
      } else if (Number(t) === 5) { // 日期列：飞书只收时间戳，写字符串会报 DatetimeFieldConvFail(1254064)
        const ts = this.feishu.dateToTimestamp(String(v));
        if (!Number.isFinite(ts)) { skipped.push(`${k}（日期请用 YYYY-MM-DD）`); continue; }
        fields[k] = ts;
      } else if (Number(t) === 7) { // 复选框
        fields[k] = typeof v === 'boolean' ? v : (v === 'true' || v === '是' || v === 1 || v === '1');
      } else if (Number(t) === 4) { // 多选：文本按「、/,」拆成数组
        fields[k] = Array.isArray(v) ? v.map(String) : String(v).split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
      } else if (typeof v === 'object') {
        fields[k] = String((v as any).text ?? (v as any).value ?? JSON.stringify(v));
      } else {
        fields[k] = String(v);
      }
    }
    return { fields, skipped, cleared };
  }

  /**
   * 直接写飞书子表（price 项目价目表）：新增或按 record_id 更新。
   * 全字段模式（body.fields）：价目表编辑弹窗按飞书真实列提交全部可写字段，后端按类型规整后写入；
   * 旧模式（title/payload/status）保留给本地降级记录与其它调用方，行为不变。
   * 权限：独立 price 模块 EDIT 位——公司总管理员默认拥有，其它角色由超管在权限矩阵授权。
   */
  @RequirePerm('price', PERM.EDIT)
  @Post('price')
  async writePrice(@Req() req: Request, @Body() body: {
    recordId?: string; storeId?: string; title?: string; payload?: any; status?: string;
    fields?: Record<string, any>;
  }) {
    const user = (req as any).authUser as AuthUser;
    const { binding } = await this.binding(body.storeId);
    const tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    if (body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)) {
      const types = await this.feishu.listFieldTypes(binding, tableId);
      const { fields, skipped, cleared } = this.normalizePriceFields(body.fields, types);
      if (!Object.keys(fields).length) {
        throw new BadRequestException(`没有可写入的字段（表内字段：${Object.keys(types).join('、') || '无'}；跳过：${skipped.join('、') || '无'}）`);
      }
      // allowEmpty=true：让 null 通过，用于清空列；默认 false 的旧行为不受影响
      if (body.recordId) await this.feishu.updateRecord(binding, tableId, body.recordId, fields, true);
      else await this.feishu.createRecord(binding, tableId, fields, true);
      await this.audit.log(body.recordId ? '编辑项目价目表记录（全字段）' : '新增项目价目表记录（全字段）', 'price', {
        userId: user.id, ip: req.ip, targetId: body.recordId || undefined,
      });
      return { ok: true, source: 'feishu', updated: Object.keys(fields).length, skipped, cleared };
    }
    const p = body.payload || {};
    // 分店表格列名可能不同（如 service-name），一律按真实列名写，否则会被 createRecord 过滤掉。
    const existing = await this.feishu.listFields(binding, tableId);
    const col = (candidates: string[]) => this.pickPriceColumn(existing, candidates);
    const pairs: Array<[string, any]> = [
      [col(['service-name', 'service_name', '项目名称', '名称', 'name']), body.title || p.name || ''],
      [col(['类别', 'category']), p.category || ''],
      [col(['售价', 'price', '价格']), p.price ?? ''],
      [col(['耗卡价', 'cardPrice', 'card_price']), p.cardPrice ?? ''],
      [col(['时长', 'duration']), p.duration || ''],
      [col(['状态', 'status']), body.status === 'disabled' ? '下架' : '在售'],
    ];
    const fields: Record<string, any> = {};
    for (const [k, v] of pairs) if (k) fields[k] = v;
    if (!Object.keys(fields).length) throw new BadRequestException(`价目表没有可写入的匹配字段（现有字段：${existing.join('、') || '无'}）`);
    if (body.recordId) await this.feishu.updateRecord(binding, tableId, body.recordId, fields);
    else await this.feishu.createRecord(binding, tableId, fields);
    await this.audit.log(body.recordId ? '编辑项目价目表记录' : '新增项目价目表记录', 'price', {
      userId: user.id, ip: req.ip, targetId: body.recordId || undefined,
    });
    return { ok: true, source: 'feishu' };
  }

  /** 直接删除飞书子表记录（price）：用 record_id。 */
  @RequirePerm('price', PERM.EDIT)
  @Delete('price/:recordId')
  async deletePrice(@Req() req: Request, @Param('recordId') recordId: string, @Query('storeId') storeId?: string) {
    const user = (req as any).authUser as AuthUser;
    const { binding } = await this.binding(storeId);
    const tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    await this.feishu.deleteRecord(binding, tableId, recordId);
    await this.audit.log('删除项目价目表记录', 'price', { userId: user.id, ip: req.ip, targetId: recordId });
    return { ok: true, source: 'feishu' };
  }
}
