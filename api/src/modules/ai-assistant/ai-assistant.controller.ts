import { Controller, Get, Post, Patch, Delete, Body, Param, Query, Req, UseGuards, HttpCode, BadRequestException, NotFoundException } from '@nestjs/common';
import { Request } from 'express';
import { eq, and, desc, asc, gte } from 'drizzle-orm';
import { db, schema } from '../../db';
import { newId } from '../../db/schema';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthUser } from '../../common/context';
import { AuditService } from '../../common/audit.service';
import { purgeIfDue, retentionCutoff, AI_CONV_RETENTION_DAYS } from '../../common/conversation-retention';

/**
 * AI 助手会话：每个登录用户的对话独立保存在服务器 MySQL，按 user_id 严格隔离。
 * 本控制器只负责会话/消息的存取，模型调用仍复用 ai-config/chat（前端编排：先问模型再落库）。
 */
@Controller('api/ai-assistant')
@UseGuards(AuthGuard)
export class AiAssistantController {
  constructor(private readonly audit: AuditService) {}

  private user(req: Request): AuthUser { return (req as any).authUser as AuthUser; }
  private scene(v: any): string { return v === 'reconcile' ? 'reconcile' : 'assistant'; }

  /** 媒体元数据只留同源签名路径，避免 append 接口被塞入任意外链。 */
  private cleanMedia(v: any): any[] {
    if (!Array.isArray(v)) return [];
    const okUrl = (s: any) => typeof s === 'string' && s.startsWith('/api/ai-media/file/');
    return v.slice(0, 6).map((m: any) => ({
      id: String(m?.id || ''), kind: m?.kind === 'video' ? 'video' : 'image',
      name: String(m?.name || '').slice(0, 60), filename: String(m?.filename || '').slice(0, 120),
      mime: String(m?.mime || '').slice(0, 80), size: Number(m?.size || 0), createdAt: Number(m?.createdAt || 0),
      previewUrl: okUrl(m?.previewUrl) ? m.previewUrl : '', downloadUrl: okUrl(m?.downloadUrl) ? m.downloadUrl : '',
    })).filter((m) => /^[a-f0-9]{32}$/.test(m.id) && m.previewUrl);
  }

  /** 当前用户的会话列表（按最近更新排序）。scene 区分 AI助手 / 对账Agent，互不串。 */
  @Get('conversations')
  async listConversations(@Req() req: Request, @Query('scene') scene?: string) {
    const user = this.user(req);
    const sc = this.scene(scene);
    // v2.8.82：惰性清理兜底（1 小时节流）+ 列表只返回 15 天内的会话。
    // 即使定时清理还没跑，界面也不会显示过期会话；消息正文仍按本人会话归属校验。
    await purgeIfDue();
    const cutoff = retentionCutoff();
    const rows = await db.select().from(schema.aiConversations)
      .where(and(
        eq(schema.aiConversations.userId, user.id),
        eq(schema.aiConversations.scene, sc),
        gte(schema.aiConversations.updatedAt, cutoff),
      ))
      .orderBy(desc(schema.aiConversations.updatedAt));
    return rows.map((r) => ({
      id: r.id, title: r.title, model: r.model,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      retentionDays: AI_CONV_RETENTION_DAYS,
    }));
  }

  /** 新建会话；可带首条用户消息一并落库。对账 Agent 场景最多保留 100 个，且全部会话统一保留 15 天，超出自动淘汰最旧的。 */
  @Post('conversations')
  @HttpCode(200)
  async createConversation(@Req() req: Request, @Body() body: { title?: string; firstMessage?: string; model?: string; scene?: string }) {
    const user = this.user(req);
    const sc = this.scene(body?.scene);
    await purgeIfDue();
    const now = Date.now();
    const id = newId('conv');
    if (sc === 'reconcile') {
      const existing = await db.select({ id: schema.aiConversations.id }).from(schema.aiConversations)
        .where(and(eq(schema.aiConversations.userId, user.id), eq(schema.aiConversations.scene, sc)))
        .orderBy(asc(schema.aiConversations.updatedAt));
      // 留 99 个位置给新会话；连同正在建的这个正好 100 个
      for (const old of existing.slice(0, Math.max(0, existing.length - 99))) {
        await db.delete(schema.aiMessages).where(eq(schema.aiMessages.conversationId, old.id));
        await db.delete(schema.aiConversations).where(eq(schema.aiConversations.id, old.id));
      }
    }
    await db.insert(schema.aiConversations).values({
      id, tenantId: user.tenantId || '', userId: user.id, scene: sc,
      title: (body?.title || '').trim() || '新对话',
      model: (body?.model || '').trim(),
      createdAt: now, updatedAt: now,
    });
    const first = (body?.firstMessage || '').trim();
    if (first) {
      await db.insert(schema.aiMessages).values({
        id: newId('msg'), tenantId: user.tenantId || '', conversationId: id, userId: user.id,
        role: 'user', content: first, model: (body?.model || '').trim(), createdAt: now,
      });
    }
    await this.audit.log('新建 AI 会话', 'social', { userId: user.id, ip: req.ip }, 'success', id);
    return { ok: true, id, title: (body?.title || '').trim() || '新对话' };
  }

  /** 重命名会话（仅本人）。 */
  @Patch('conversations/:id')
  async renameConversation(@Req() req: Request, @Param('id') id: string, @Body() body: { title: string }) {
    const user = this.user(req);
    const title = (body?.title || '').trim();
    if (!title) throw new BadRequestException('标题不能为空');
    const own = await this.ownConversation(user.id, id);
    await db.update(schema.aiConversations).set({ title: title.slice(0, 128), updatedAt: Date.now() })
      .where(eq(schema.aiConversations.id, own.id));
    return { ok: true, id, title };
  }

  /** 删除会话及其全部消息（仅本人）。 */
  @Delete('conversations/:id')
  async deleteConversation(@Req() req: Request, @Param('id') id: string) {
    const user = this.user(req);
    const own = await this.ownConversation(user.id, id);
    await db.delete(schema.aiMessages).where(eq(schema.aiMessages.conversationId, own.id));
    await db.delete(schema.aiConversations).where(eq(schema.aiConversations.id, own.id));
    await this.audit.log('删除 AI 会话', 'social', { userId: user.id, ip: req.ip }, 'success', id);
    return { ok: true, id };
  }

  /** 读取某会话的全部消息（仅本人）。 */
  @Get('conversations/:id/messages')
  async listMessages(@Req() req: Request, @Param('id') id: string) {
    const user = this.user(req);
    const own = await this.ownConversation(user.id, id);
    const rows = await db.select().from(schema.aiMessages)
      .where(eq(schema.aiMessages.conversationId, own.id))
      .orderBy(asc(schema.aiMessages.createdAt));
    return rows.map((r) => {
      let media: any[] = [];
      try { media = this.cleanMedia(JSON.parse((r as any).media || '[]')); } catch { /* 老数据无此列/坏 JSON */ }
      return { id: r.id, role: r.role, content: r.content || '', model: r.model, createdAt: r.createdAt, media };
    });
  }

  /**
   * 追加消息（批量）。前端编排：用户消息 + 模型回复一起提交落库。
   * 每条消息都二次校验会话归属，防止越权写别人的会话。
   */
  @Post('conversations/:id/messages')
  @HttpCode(200)
  async appendMessages(@Req() req: Request, @Param('id') id: string, @Body() body: {
    messages: { role: 'user' | 'assistant' | 'error'; content: string; model?: string; media?: any[] }[];
  }) {
    const user = this.user(req);
    const own = await this.ownConversation(user.id, id);
    const list = Array.isArray(body?.messages) ? body.messages : [];
    if (!list.length) throw new BadRequestException('消息不能为空');
    const now = Date.now();
    const rows = list.slice(0, 50).map((m, i) => {
      const media = this.cleanMedia(m.media);
      return {
        id: newId('msg'), tenantId: user.tenantId || '', conversationId: own.id, userId: user.id,
        role: ['user', 'assistant', 'error'].includes(m.role) ? m.role : 'assistant',
        content: String(m.content ?? '').slice(0, 20000),
        model: String(m.model || '').slice(0, 64),
        media: media.length ? JSON.stringify(media).slice(0, 8000) : null,
        createdAt: now + i,
      };
    });
    await db.insert(schema.aiMessages).values(rows);
    await db.update(schema.aiConversations).set({ updatedAt: now + rows.length })
      .where(eq(schema.aiConversations.id, own.id));
    return { ok: true, count: rows.length };
  }

  /** 校验会话属于当前用户且未过 15 天保留期，否则 404（不泄露他人/过期会话是否存在）。 */
  private async ownConversation(userId: string, id: string) {
    const [row] = await db.select().from(schema.aiConversations)
      .where(and(
        eq(schema.aiConversations.id, id),
        eq(schema.aiConversations.userId, userId),
        gte(schema.aiConversations.updatedAt, retentionCutoff()),
      ))
      .limit(1);
    if (!row) throw new NotFoundException('会话不存在或已超过 15 天保留期');
    return row;
  }
}
