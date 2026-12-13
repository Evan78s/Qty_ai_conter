/**
 * 素材生成工坊「Skill 管理」：安装 / 修改 / 卸载 / 设全局默认。
 *
 * 权限分层（用户已确认）：
 * - 复用 social 模块的 EDIT 位控制「能不能装自己的 Skill」；超管在 RolesGuard 天然放行。
 * - 全局 Skill 与「全局默认」只允许超管增删改；普通用户对全局 Skill 只读。
 * - 用户只能增删改自己安装的 Skill；归属校验在后端二次执行，不依赖前端隐藏按钮。
 * Skill 只是提示词文本，不执行任何脚本或插件。
 */
import {
  Controller, Get, Post, Patch, Delete, Param, Body, Req, BadRequestException, ForbiddenException,
} from '@nestjs/common';
import { Request } from 'express';
import { and, eq, or } from 'drizzle-orm';
import { db, schema } from '../../db';
import { newId } from '../../db/schema';
import { AuthUser } from '../../common/context';
import { PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { AuditService } from '../../common/audit.service';
import { ensureBuiltinSkills } from '../../common/agent-skill-presets';

@Controller('api/agent-skills')
export class AgentSkillsController {
  constructor(private readonly audit: AuditService) {}

  private user(req: Request): AuthUser { return (req as any).authUser as AuthUser; }

  /** 归属校验：全局 Skill 仅超管可改；用户 Skill 仅本人（或超管）可改。 */
  private assertEditable(row: any, user: AuthUser) {
    if (row.scope === 'global') {
      if (!user.isSuper) throw new ForbiddenException('全局 Skill 由管理员设定，你不能修改或删除');
    } else if (row.ownerUserId !== user.id && !user.isSuper) {
      throw new ForbiddenException('只能修改自己安装的 Skill');
    }
  }

  private async rowOf(id: string) {
    const row = (await db.select().from(schema.agentSkills).where(eq(schema.agentSkills.id, id)).limit(1))[0];
    if (!row) throw new BadRequestException('Skill 不存在或已被卸载');
    return row;
  }

  /** 列表：全局 Skill + 自己安装的 Skill；首次打开时幂等补齐内置技能（老库升级平滑生效）。 */
  @Get()
  @RequirePerm('social', PERM.VIEW)
  async list(@Req() req: Request) {
    await ensureBuiltinSkills();
    const user = this.user(req);
    const rows = await db.select().from(schema.agentSkills).where(
      or(
        eq(schema.agentSkills.scope, 'global'),
        and(eq(schema.agentSkills.scope, 'user'), eq(schema.agentSkills.ownerUserId, user.id)),
      ),
    );
    // 全局在前、默认第一，其余按创建时间升序，保证前端下拉与列表顺序稳定
    rows.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'global' ? -1 : 1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.createdAt - b.createdAt;
    });
    const skills = rows.map((r) => ({
      id: r.id, scope: r.scope, code: r.code, name: r.name, description: r.description,
      content: r.content || '', isDefault: r.isDefault, enabled: r.enabled,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      builtin: !!r.code,
      canEdit: !!user.isSuper || (r.scope === 'user' && r.ownerUserId === user.id),
    }));
    return {
      skills,
      canManageGlobal: !!user.isSuper,
      defaultId: rows.find((r) => r.scope === 'global' && r.isDefault)?.id || '',
    };
  }

  /** 安装：填名称 + 描述 + 提示词。scope=global 仅超管可用。 */
  @Post()
  @RequirePerm('social', PERM.EDIT)
  async install(@Req() req: Request, @Body() body: { name?: string; description?: string; content?: string; scope?: string }) {
    const user = this.user(req);
    const name = String(body.name || '').trim();
    const content = String(body.content || '').trim();
    if (!name) throw new BadRequestException('请填写 Skill 名称');
    if (!content) throw new BadRequestException('请填写 Skill 提示词内容');
    const wantGlobal = body.scope === 'global';
    if (wantGlobal && !user.isSuper) throw new ForbiddenException('只有管理员可以设定全局 Skill');
    const scope = wantGlobal ? 'global' : 'user';
    const id = newId('skl');
    const now = Date.now();
    await db.insert(schema.agentSkills).values({
      id, scope, code: '', ownerUserId: scope === 'user' ? user.id : '',
      name: name.slice(0, 64),
      description: String(body.description || '').trim().slice(0, 255),
      content: content.slice(0, 20000),
      isDefault: false, enabled: true, createdAt: now, updatedAt: now,
    });
    await this.audit.log(`安装${scope === 'global' ? '全局' : '个人'} Skill：${name.slice(0, 64)}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
    return { ok: true, id };
  }

  /** 修改（名称 / 描述 / 提示词 / 启停）。 */
  @Patch(':id')
  @RequirePerm('social', PERM.EDIT)
  async update(@Req() req: Request, @Param('id') id: string, @Body() body: { name?: string; description?: string; content?: string; enabled?: boolean }) {
    const user = this.user(req);
    const row = await this.rowOf(id);
    this.assertEditable(row, user);
    const patch: Record<string, any> = { updatedAt: Date.now() };
    if (body.name !== undefined) {
      const v = String(body.name).trim();
      if (!v) throw new BadRequestException('Skill 名称不能为空');
      patch.name = v.slice(0, 64);
    }
    if (body.description !== undefined) patch.description = String(body.description).trim().slice(0, 255);
    if (body.content !== undefined) {
      const v = String(body.content).trim();
      if (!v) throw new BadRequestException('Skill 提示词内容不能为空');
      patch.content = v.slice(0, 20000);
    }
    if (body.enabled !== undefined) patch.enabled = !!body.enabled;
    await db.update(schema.agentSkills).set(patch).where(eq(schema.agentSkills.id, id));
    await this.audit.log(`修改 Skill：${row.name}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
    return { ok: true, id };
  }

  /** 卸载：内置全局技能不允许删除（可停用/编辑），避免下次打开又被补齐。 */
  @Delete(':id')
  @RequirePerm('social', PERM.EDIT)
  async remove(@Req() req: Request, @Param('id') id: string) {
    const user = this.user(req);
    const row = await this.rowOf(id);
    this.assertEditable(row, user);
    if (row.code) throw new BadRequestException('内置 Skill 不能卸载，可编辑内容或停用');
    await db.delete(schema.agentSkills).where(eq(schema.agentSkills.id, id));
    await this.audit.log(`卸载 Skill：${row.name}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
    return { ok: true, id };
  }

  /** 设定 / 取消全局默认：仅超管，目标必须是全局 Skill；全局默认同时只能有一个。 */
  @Post('default')
  @RequirePerm('social', PERM.EDIT)
  async setDefault(@Req() req: Request, @Body() body: { id?: string }) {
    const user = this.user(req);
    if (!user.isSuper) throw new ForbiddenException('只有管理员可以设定全局默认 Skill');
    const id = String(body.id || '').trim();
    if (id) {
      const row = await this.rowOf(id);
      if (row.scope !== 'global') throw new BadRequestException('只能把全局 Skill 设为默认');
      if (!row.enabled) throw new BadRequestException('请先启用该 Skill 再设为默认');
    }
    const now = Date.now();
    await db.update(schema.agentSkills).set({ isDefault: false, updatedAt: now })
      .where(eq(schema.agentSkills.scope, 'global'));
    if (id) {
      await db.update(schema.agentSkills).set({ isDefault: true, updatedAt: now })
        .where(eq(schema.agentSkills.id, id));
    }
    await this.audit.log(id ? '设定全局默认 Skill' : '取消全局默认 Skill', 'social', { userId: user.id, ip: req.ip, targetId: id || undefined });
    return { ok: true, defaultId: id };
  }
}
