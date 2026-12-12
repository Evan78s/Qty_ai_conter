import { Controller, Post, Body, Req, HttpCode } from '@nestjs/common';
import { Request } from 'express';
import { PasswordResetService } from './password-reset.service';

function ctx(req: Request) {
  return {
    ip: (req.headers['x-real-ip'] as string) || req.ip || '',
    userAgent: req.headers['user-agent'] || '',
  };
}

/** 找回密码：公开接口（无需登录），纳入 AuthModule。 */
@Controller('api/auth')
export class PasswordResetController {
  constructor(private readonly svc: PasswordResetService) {}

  @Post('forgot/send-code')
  @HttpCode(200)
  sendCode(@Req() req: Request, @Body() body: { account: string; channel: string; target: string }) {
    return this.svc.sendCode(body, ctx(req));
  }

  @Post('forgot/reset')
  @HttpCode(200)
  reset(@Req() req: Request, @Body() body: { account: string; channel: string; target: string; code: string; newPassword: string }) {
    return this.svc.reset(body, ctx(req));
  }

  /** 查询系统是否开启了对应找回通道（供登录页决定是否显示「手机」选项，不泄露账号信息）。 */
  @Post('forgot/channels')
  @HttpCode(200)
  channels() {
    return this.svc.channels();
  }
}
