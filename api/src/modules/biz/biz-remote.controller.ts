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

  /** 按模块读取：type = performance(店铺业绩) / store(门店档案) / price(价目表)。 */
  @Get(':type')
  async read(@Req() req: Request, @Param('type') type: string, @Query('storeId') storeId?: string) {
    const user = (req as any).authUser as AuthUser;
    const visible = await resolveStoreIds(user);
    const { binding, sid } = await this.binding(storeId);
    let tableId: string;
    if (type === 'performance') tableId = await this.feishu.resolvePerformanceTable(binding);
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
