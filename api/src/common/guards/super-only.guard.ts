import { CanActivate, ExecutionContext, Injectable, ForbiddenException } from '@nestjs/common';
import { Request } from 'express';
import { AuthUser } from '../context';

/**
 * 仅公司总管理员（super_admin）可访问。
 * 依赖全局 AuthGuard 注入的 req.authUser.isSuper；用于「系统设置」这类整块敏感模块，
 * 连读取（列表/下拉数据）也一并拦截，避免店长/员工/审计看到绑定与凭证信息。
 */
@Injectable()
export class SuperOnlyGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    const user = (req as any).authUser as AuthUser;
    if (!user) throw new ForbiddenException('无权限');
    if (!user.isSuper) throw new ForbiddenException('仅公司总管理员可访问系统设置');
    return true;
  }
}
