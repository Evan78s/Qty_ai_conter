import { Controller, Get, Post, Delete, Body, Param, Query, Req, UseGuards, BadRequestException } from '@nestjs/common';
import { Request } from 'express';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthUser } from '../../common/context';
import { resolveStoreIds } from '../../common/scoped-repo';
import { FeishuService } from '../../common/feishu.service';

/**
 * 业务模块的飞书直读：店铺业绩 / 门店档案 / 价目表各读自己配置的子表。
 * 配置优先、名称兜底；前端在失败时可降级到本地 biz_records，数据不丢。
 */
@Controller('api/biz-remote')
@UseGuards(AuthGuard)
export class BizRemoteController {
  constructor(private readonly feishu: FeishuService) {}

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

  /** 按模块读取：type = performance(店铺周月汇总) / ledger(门店每日台账) / store(门店档案) / price(价目表)。 */
  @Get(':type')
  async read(@Req() req: Request, @Param('type') type: string, @Query('storeId') storeId?: string) {
    const user = (req as any).authUser as AuthUser;
    const visible = await resolveStoreIds(user);
    const { binding, sid } = await this.binding(storeId);
    let tableId: string;
    if (type === 'performance') tableId = await this.feishu.resolvePerformanceTable(binding);
    else if (type === 'ledger') tableId = await this.feishu.resolveLedgerTable(binding);
    else if (type === 'store') tableId = await this.feishu.resolveStoreTable(binding);
    else if (type === 'price') tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    else throw new BadRequestException(`暂不支持的飞书模块：${type}`);
    const records = await this.feishu.listRecords(binding, tableId, 500);
    const rows = records.map((r) => this.feishu.normalizeRecord(r, type, sid));
    return rows.filter((r) => user.isSuper || r.storeId === '' || visible.includes(r.storeId));
  }

  /** 直接写飞书子表（price 项目价目表）：新增或按 record_id 更新。 */
  @Post('price')
  async writePrice(@Req() req: Request, @Body() body: { recordId?: string; storeId?: string; title?: string; payload?: any; status?: string }) {
    const { binding, sid } = await this.binding(body.storeId);
    const tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    const p = body.payload || {};
    const fields: Record<string, any> = {
      项目名称: body.title || p.name || '',
      类别: p.category || '',
      售价: p.price ?? '',
      耗卡价: p.cardPrice ?? '',
      时长: p.duration || '',
      状态: body.status === 'disabled' ? '下架' : '在售',
    };
    if (body.recordId) await this.feishu.updateRecord(binding, tableId, body.recordId, fields);
    else await this.feishu.createRecord(binding, tableId, fields);
    return { ok: true, source: 'feishu' };
  }

  /** 直接删除飞书子表记录（price）：用 record_id。 */
  @Delete('price/:recordId')
  async deletePrice(@Param('recordId') recordId: string, @Query('storeId') storeId?: string) {
    const { binding } = await this.binding(storeId);
    const tableId = await this.feishu.resolveTable(binding, 'price', '项目价目表', ['项目价目', '价目表', '价目', '价格']);
    await this.feishu.deleteRecord(binding, tableId, recordId);
    return { ok: true, source: 'feishu' };
  }
}
