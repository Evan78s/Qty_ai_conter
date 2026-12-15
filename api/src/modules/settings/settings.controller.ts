import { Controller, Get, Post, Delete, Body, Param, Query, Req, UseGuards, HttpCode } from '@nestjs/common';
import { Request } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { SuperOnlyGuard } from '../../common/guards/super-only.guard';
import { SettingsService } from './settings.service';
import type { AuditCtx } from '../../common/audit.service';

@Controller('api/settings')
@UseGuards(AuthGuard, SuperOnlyGuard)
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  private ctx(req: Request): AuditCtx {
    const u = (req as any).authUser;
    return { userId: u?.id, tenantId: u?.tenantId, storeId: u?.storeId, ip: req.ip, userAgent: req.headers['user-agent'] };
  }
  private user(req: Request) { return (req as any).authUser; }

  /* 飞书凭证 */
  @Get('integrations/feishu')
  listIntegrations(@Req() req: Request) { return this.settings.listIntegrations(this.ctx(req)); }

  @Post('integrations/feishu')
  @HttpCode(200)
  saveCredential(@Req() req: Request, @Body() body: any) {
    return this.settings.saveFeishuCredential(body, this.user(req), this.ctx(req));
  }

  @Delete('integrations/feishu/:id')
  deleteCredential(@Req() req: Request, @Param('id') id: string) {
    return this.settings.deleteCredential(id, this.user(req), this.ctx(req));
  }

  /* 门店 base 绑定 */
  @Get('bindings')
  listBindings(@Req() req: Request) { return this.settings.listBindings(); }

  @Get('stores')
  listStores(@Req() req: Request) { return this.settings.listStores(); }

  /** 拉取门店多维表格的子表列表，后台逐模块选择绑定用。 */
  @Get('store-tables')
  listStoreTables(@Query('storeId') storeId?: string) { return this.settings.listStoreTables(storeId || ''); }

  @Post('bindings')
  @HttpCode(200)
  saveBinding(@Req() req: Request, @Body() body: any) {
    return this.settings.saveBinding(body, this.user(req), this.ctx(req));
  }

  @Delete('bindings/:id')
  deleteBinding(@Req() req: Request, @Param('id') id: string) {
    return this.settings.deleteBinding(id, this.user(req), this.ctx(req));
  }

  /* 品牌 */
  @Get('brand')
  getBrand() { return this.settings.getBrand(); }

  @Post('brand')
  @HttpCode(200)
  saveBrand(@Req() req: Request, @Body() body: any) {
    return this.settings.saveBrand(body, this.user(req), this.ctx(req));
  }

  /* 找回密码通道凭证 */
  @Get('recovery')
  getRecovery(@Req() req: Request) { return this.settings.getRecoveryConfig(this.user(req), this.ctx(req)); }

  @Post('recovery')
  @HttpCode(200)
  saveRecovery(@Req() req: Request, @Body() body: any) {
    return this.settings.saveRecoveryConfig(body, this.user(req), this.ctx(req));
  }

  @Post('recovery/test-mail')
  @HttpCode(200)
  testMail(@Req() req: Request, @Body() body: any) {
    return this.settings.testRecoveryMail(body, this.user(req), this.ctx(req));
  }

  /* AI 助手 / 自媒体 AI 统一知识库绑定（门店飞书子表，可多选） */
  @Get('ai-kb')
  getAiKnowledge() { return this.settings.getAiKnowledge(); }

  @Post('ai-kb')
  @HttpCode(200)
  saveAiKnowledge(@Req() req: Request, @Body() body: any) {
    return this.settings.saveAiKnowledge(body, this.user(req), this.ctx(req));
  }

  /* AI 生图/生视频：无水印要求（读取公开给已登录用户，保存仅超管） */
  @Get('ai-media')
  getAiMedia() { return this.settings.getAiMedia(); }

  @Post('ai-media')
  @HttpCode(200)
  saveAiMedia(@Req() req: Request, @Body() body: any) {
    return this.settings.saveAiMedia(body, this.user(req), this.ctx(req));
  }

  /* AI 客服接待：五个页签默认读取最新条数（20/50/100），仅超管可改 */
  @Get('service-view')
  getServiceView() { return this.settings.getServiceView(); }

  @Post('service-view')
  @HttpCode(200)
  saveServiceView(@Req() req: Request, @Body() body: any) {
    return this.settings.saveServiceView(body, this.user(req), this.ctx(req));
  }

  /* 数据库状态 */
  @Get('database')
  dbStatus() { return this.settings.dbStatus(); }
}
