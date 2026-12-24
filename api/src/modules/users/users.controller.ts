import { Controller, Get, Post, Patch, Delete, Body, Param, Req, UseGuards, NotFoundException, BadRequestException } from '@nestjs/common';
import { Request } from 'express';
import { eq, and } from 'drizzle-orm';
import bcrypt from 'bcrypt';
import { db, schema } from '../../db';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthUser } from '../../common/context';
import { ROLES, PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { AuthService } from '../auth/auth.service';
import { AuditService } from '../../common/audit.service';
import { peppered } from '../../common/password';

@Controller('api/users')
@UseGuards(AuthGuard)
export class UsersController {
  constructor(private authService: AuthService, private audit: AuditService) {}

  @Get()
  async list(@Req() req: Request) {
    const user = (req as any).authUser as AuthUser;
    const all = await db.select().from(schema.users);
    const links = await db.select().from(schema.userStores);
    const withStores = (rows: any[]) => rows.map((u) => ({
      ...this.sanitize(u),
      storeIds: links.filter((l) => l.userId === u.id).map((l) => l.storeId),
    }));
    // 连锁店版部署：公司总管理员看全部用户；店长/员工只看与自己同门店的用户
    if (user.isPlatform) return withStores(all);
    const inScopeStores = links.filter((l) => user.visibleStoreIds.includes(l.storeId)).map((l) => l.userId);
    const rows = all.filter((u) => inScopeStores.includes(u.id) || u.id === user.id);
    return withStores(rows);
  }

  @Post()
  @RequirePerm('system', PERM.EDIT)
  async create(@Req() req: Request, @Body() body: { username: string; displayName: string; password: string; roleCode: string; storeIds?: string[]; email?: string; phone?: string }) {
    const user = (req as any).authUser as AuthUser;
    if (!body.password || body.password.length < 8) throw new BadRequestException('密码至少 8 位');
    // 连锁店版部署：tenantId 统一取公司内部占位，不接受前端传入
    const [company] = await db.select().from(schema.tenants).limit(1);
    const tenantId = company?.id || null;
    const id = await this.authService.createUser({ ...body, tenantId });
    await this.audit.log('新增用户', 'users', { userId: user.id, tenantId: user.tenantId, targetId: id, ip: req.ip });
    return { id, username: body.username };
  }

  /** 编辑用户：姓名/角色/状态/可访问门店；可选重置密码。 */
  @Patch(':id')
  @RequirePerm('system', PERM.EDIT)
  async update(@Req() req: Request, @Param('id') id: string, @Body() body: {
    displayName?: string; roleCode?: string; status?: string; password?: string; storeIds?: string[]; email?: string; phone?: string;
  }) {
    const user = (req as any).authUser as AuthUser;
    const [target] = await db.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    if (!target) throw new NotFoundException('用户不存在');

    // 护栏 1：不能停用/降级/重置自己，避免把自己锁在系统外（改自己姓名/门店允许）
    if (id === user.id) {
      if (body.status !== undefined && body.status !== 'active') throw new BadRequestException('不能停用当前登录账号');
      if (body.roleCode !== undefined && body.roleCode !== target.roleCode) throw new BadRequestException('不能修改自己的角色');
      if (body.password) throw new BadRequestException('重置自己的密码请使用右上角头像菜单的「修改密码」');
    }
    // 护栏 2：最后一个总管理员不可被降级或停用，防止全公司无人可管账号
    if (target.roleCode === 'super_admin') {
      const demoting = body.roleCode !== undefined && body.roleCode !== 'super_admin';
      const disabling = body.status !== undefined && body.status !== 'active';
      if (demoting || disabling) {
        const supers = await db.select({ id: schema.users.id }).from(schema.users)
          .where(and(eq(schema.users.roleCode, 'super_admin'), eq(schema.users.status, 'active')));
        if (supers.length <= 1) throw new BadRequestException('不能降级或停用最后一个总管理员，请先指定另一位总管理员');
      }
    }

    const patch: any = { displayName: body.displayName ?? target.displayName };
    if (body.roleCode !== undefined) patch.roleCode = body.roleCode;
    if (body.status !== undefined) patch.status = body.status;
    if (body.email !== undefined) patch.email = String(body.email).trim();
    if (body.phone !== undefined) patch.phone = String(body.phone).trim();
    let passwordReset = false;
    if (body.password) {
      if (body.password.length < 8) throw new BadRequestException('密码至少 8 位');
      // 与登录比对共用同一个 peppered()，杜绝两处口径漂移。
      patch.passwordHash = await bcrypt.hash(peppered(body.password), 12);
      patch.mustChangePassword = true;
      // 写入前自校验：哈希口径一旦有任何偏差，立刻报错，不再让「提示成功但登录不了」静默通过。
      if (!await bcrypt.compare(peppered(body.password), patch.passwordHash)) {
        throw new BadRequestException('密码写入校验失败，请重试或联系管理员');
      }
      passwordReset = true;
    }
    await db.update(schema.users).set(patch).where(eq(schema.users.id, id));
    // 护栏 3：管理员重置他人密码后吊销其全部会话，旧会话立即失效（前端会强制重新登录）
    if (body.password) {
      await db.update(schema.sessions).set({ revokedAt: Date.now() }).where(eq(schema.sessions.userId, id));
    }

    if (body.storeIds !== undefined) {
      await db.delete(schema.userStores).where(eq(schema.userStores.userId, id));
      for (const storeId of body.storeIds) {
        await db.insert(schema.userStores).values({
          id: (await import('../../db/schema')).newId('us'),
          tenantId: target.tenantId || '', userId: id, storeId,
          roleCode: body.roleCode || target.roleCode, createdAt: Date.now(),
        });
      }
    }
    await this.audit.log('编辑用户', 'users', { userId: user.id, tenantId: user.tenantId, targetId: id, ip: req.ip });
    // 带上账号名与是否真的重置了密码，前端据此给出明确反馈（登录账号不是姓名）。
    return { ok: true, id, passwordReset, username: target.username, mustChangePassword: !!patch.mustChangePassword };
  }

  /**
   * 只读校验某个账号的密码能否通过登录比对：不写库、不签发 token、不改会话。
   * 用途：管理员重置密码后在后台直接确认「这串密码到底能不能登」，
   * 不用去登录页反复猜账号名 / 临时密码 / 强制改密弹窗。审计只记动作，绝不记密码明文。
   */
  @Post(':id/verify-password')
  @RequirePerm('system', PERM.EDIT)
  async verifyPassword(@Req() req: Request, @Param('id') id: string, @Body() body: { password: string }) {
    const user = (req as any).authUser as AuthUser;
    const [target] = await db.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    if (!target) throw new NotFoundException('用户不存在');
    const password = String(body?.password || '');
    const match = password ? await bcrypt.compare(peppered(password), target.passwordHash) : false;
    await this.audit.log('校验账号密码', 'users', { userId: user.id, tenantId: user.tenantId, targetId: id, ip: req.ip });
    return {
      ok: true, match,
      username: target.username, displayName: target.displayName,
      status: target.status, mustChangePassword: target.mustChangePassword,
    };
  }

  /** 删除用户：不可删自己。 */
  @Delete(':id')
  @RequirePerm('system', PERM.EDIT)
  async remove(@Req() req: Request, @Param('id') id: string) {
    const user = (req as any).authUser as AuthUser;
    if (id === user.id) throw new BadRequestException('不能删除当前登录账号');
    const [target] = await db.select().from(schema.users).where(eq(schema.users.id, id)).limit(1);
    if (!target) throw new NotFoundException('用户不存在');
    if (target.roleCode === 'super_admin') {
      const supers = await db.select({ id: schema.users.id }).from(schema.users)
        .where(and(eq(schema.users.roleCode, 'super_admin'), eq(schema.users.status, 'active')));
      if (supers.length <= 1) throw new BadRequestException('不能删除最后一个总管理员');
    }
    await db.delete(schema.userStores).where(eq(schema.userStores.userId, id));
    await db.delete(schema.sessions).where(eq(schema.sessions.userId, id));
    await db.delete(schema.users).where(eq(schema.users.id, id));
    await this.audit.log('删除用户', 'users', { userId: user.id, tenantId: user.tenantId, targetId: id, ip: req.ip });
    return { ok: true, id };
  }

  @Get('roles')
  async roles() {
    return db.select().from(schema.roles);
  }

  /** 更新角色权限矩阵（permissions JSON）。系统内置角色也可调，便于按实际调整。 */
  @Patch('roles/:code')
  @RequirePerm('system', PERM.EDIT)
  async updateRole(@Req() req: Request, @Param('code') code: string, @Body() body: { permissions: Record<string, number> }) {
    const user = (req as any).authUser as AuthUser;
    if (!body.permissions || typeof body.permissions !== 'object') throw new BadRequestException('权限格式错误');
    const [role] = await db.select().from(schema.roles).where(eq(schema.roles.code, code)).limit(1);
    if (!role) throw new NotFoundException('角色不存在');
    await db.update(schema.roles).set({ permissions: JSON.stringify(body.permissions) }).where(eq(schema.roles.code, code));
    await this.audit.log('更新角色权限', 'system', { userId: user.id, targetId: role.id, ip: req.ip });
    return { ok: true, code };
  }

  private sanitize(u: any) {
    const { passwordHash, ...rest } = u;
    return rest;
  }
}
