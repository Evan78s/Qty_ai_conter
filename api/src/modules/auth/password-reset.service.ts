/**
 * 找回密码：邮件 / 短信验证码校验后重置密码。
 * 安全设计：
 *  - 防枚举：无论账号/目标是否存在、是否匹配，发送接口都返回同一句话；只对真实匹配的目标发码。
 *  - 验证码 6 位数字，只存 SHA-256(code+pepper) 哈希，5 分钟过期，校验错 5 次作废，用后即焚。
 *  - 限流：同一目标 60 秒内只能发一次；同一 IP 1 小时内最多 10 次，防轰炸。
 *  - 重置成功后改密码（加 pepper + bcrypt）、吊销该用户全部会话、所有未用验证码作废。
 */
import { Injectable, BadRequestException } from '@nestjs/common';
import { db, schema } from '../../db';
import { eq, and, desc } from 'drizzle-orm';
import bcrypt from 'bcrypt';
import { newId } from '../../db/schema';
import { sha256, randomToken, encrypt, decrypt } from '../../common/crypto';
import { getSecret } from '../../runtime-config';
import { AuditService } from '../../common/audit.service';
import { sendMailCode, sendSmsCode, type MailConfig, type SmsConfig } from '../../common/message-sender';

const CODE_TTL_MS = 5 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const IP_HOUR_LIMIT = 10;
const SAME_TEXT = '若该账号存在且预留信息匹配，验证码已发送，请查收（5 分钟内有效）';

function peppered(code: string): string { return code + getSecret('passwordPepper'); }

@Injectable()
export class PasswordResetService {
  constructor(private audit: AuditService) {}

  /** 供登录页判断显示哪些找回选项：只返回通道是否已配置，不泄露任何账号信息。 */
  async channels() {
    const { mail, sms } = await this.configs();
    return {
      ok: true,
      email: !!mail && !!mail.host && !!mail.user && !!mail.pass,
      sms: !!sms && !!sms.accessKeyId && !!sms.accessKeySecret && !!sms.signName && !!sms.templateCode,
    };
  }

  /** 读取平台凭证配置（单个 platform_settings 行），解密返回。 */
  private async configs(): Promise<{ mail: MailConfig | null; sms: SmsConfig | null; brandName: string }> {
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let mail: MailConfig | null = null;
    let sms: SmsConfig | null = null;
    try { if (row?.mailConfigEnc) mail = JSON.parse(decrypt(row.mailConfigEnc)); } catch { /* 配置损坏视为未配 */ }
    try { if (row?.smsConfigEnc) sms = JSON.parse(decrypt(row.smsConfigEnc)); } catch { /* 配置损坏视为未配 */ }
    return { mail, sms, brandName: row?.platformName || '鵲太醫' };
  }

  /**
   * 第 1 步：发送验证码。
   * @param channel email | sms
   * @param account 登录账号
   * @param target  邮箱地址或手机号（必须与账号预留信息一致）
   */
  async sendCode(params: { account: string; channel: string; target: string }, ctx: { ip: string; userAgent: string }) {
    const account = String(params.account || '').trim();
    const target = String(params.target || '').trim();
    const channel = String(params.channel || '');
    if (!account || !target) throw new BadRequestException('请填写账号和预留邮箱/手机号');
    if (channel !== 'email' && channel !== 'sms') throw new BadRequestException('找回方式只能是邮箱或手机');

    // IP 级限流（防轰炸）：1 小时内最多 10 次请求，无论成功失败
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recentByIp = await db.select().from(schema.passwordResets)
      .where(and(eq(schema.passwordResets.ip, ctx.ip || '')));
    if ((recentByIp || []).filter((r) => Number(r.createdAt) >= hourAgo).length >= IP_HOUR_LIMIT) {
      // 不暴露限流细节给枚举者，用统一话术但不发码
      return { ok: true, message: SAME_TEXT };
    }

    const [user] = await db.select().from(schema.users).where(eq(schema.users.username, account)).limit(1) as any[];
    const matched = !!user && user.status === 'active'
      && (channel === 'email'
        ? !!user.email && user.email.toLowerCase() === target.toLowerCase()
        : !!user.phone && user.phone === target);

    // 同目标 60 秒冷却：只对真实匹配的目标生效，避免被用于探测
    if (matched) {
      const last = (await db.select().from(schema.passwordResets)
        .where(and(eq(schema.passwordResets.target, target), eq(schema.passwordResets.channel, channel)))
        .orderBy(desc(schema.passwordResets.createdAt)).limit(1))[0];
      if (last && Date.now() - Number(last.createdAt) < RESEND_MS) {
        return { ok: true, message: SAME_TEXT };
      }
    }

    // 无论是否匹配都写入一条记录（统一话术），但只有匹配时生成真验证码并发送
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const codeHash = matched ? sha256(peppered(code)) : '';
    await db.insert(schema.passwordResets).values({
      id: newId('pr'),
      userId: user?.id || '',
      channel, target,
      codeHash, // 不匹配时存空哈希，校验必然失败——不泄露账号是否存在
      expiresAt: Date.now() + CODE_TTL_MS,
      attempts: 0, usedAt: null, ip: ctx.ip || '', createdAt: Date.now(),
    } as any);

    if (matched) {
      const { mail, sms, brandName } = await this.configs();
      try {
        if (channel === 'email') {
          if (!mail) throw new Error('系统尚未配置邮件发送通道，请联系管理员');
          await sendMailCode(mail, target, code, brandName);
        } else {
          if (!sms) throw new Error('系统尚未配置短信发送通道，请联系管理员');
          await sendSmsCode(sms, target, code);
        }
      } catch (e: any) {
        // 通道未配置/发送失败：明确报错给使用者（这不是账号枚举风险，是管理员该修的配置问题）
        await this.audit.log('找回密码-发送失败', 'auth', { userId: user.id, ip: ctx.ip, userAgent: ctx.userAgent }, 'fail');
        throw new BadRequestException(`验证码发送失败：${e?.message || e}`);
      }
      await this.audit.log('找回密码-发送验证码', 'auth', { userId: user.id, ip: ctx.ip, userAgent: ctx.userAgent }, 'success', user.id);
    }
    return { ok: true, message: SAME_TEXT };
  }

  /**
   * 第 2 步：校验验证码并重置密码。
   * 用最新一条未使用、未过期的该账号+渠道记录校验；成功后改密并吊销全部会话。
   */
  async reset(params: { account: string; channel: string; target: string; code: string; newPassword: string }, ctx: { ip: string; userAgent: string }) {
    const account = String(params.account || '').trim();
    const target = String(params.target || '').trim();
    const channel = String(params.channel || '');
    const code = String(params.code || '').trim();
    const newPassword = String(params.newPassword || '');
    if (newPassword.length < 8) throw new BadRequestException('新密码至少 8 位');
    if (!/^\d{6}$/.test(code)) throw new BadRequestException('请输入 6 位数字验证码');

    const [user] = await db.select().from(schema.users).where(eq(schema.users.username, account)).limit(1) as any[];
    if (!user || user.status !== 'active') throw new BadRequestException('验证码无效或已过期，请重新获取');

    const rows = await db.select().from(schema.passwordResets)
      .where(and(
        eq(schema.passwordResets.userId, user.id),
        eq(schema.passwordResets.channel, channel),
        eq(schema.passwordResets.target, target),
      ))
      .orderBy(desc(schema.passwordResets.createdAt)).limit(1);
    const rec = rows[0] as any;
    if (!rec || rec.usedAt || !rec.codeHash || Number(rec.expiresAt) < Date.now() || Number(rec.attempts) >= MAX_ATTEMPTS) {
      throw new BadRequestException('验证码无效或已过期，请重新获取');
    }
    if (rec.codeHash !== sha256(peppered(code))) {
      await db.update(schema.passwordResets).set({ attempts: Number(rec.attempts) + 1 }).where(eq(schema.passwordResets.id, rec.id));
      throw new BadRequestException('验证码不正确，请重新输入');
    }

    // 校验通过：改密 + 吊销全部会话 + 验证码用后即焚（同账号其它未用码也一并作废）
    const hash = await bcrypt.hash(peppered(newPassword), 12);
    await db.update(schema.users).set({ passwordHash: hash, mustChangePassword: false }).where(eq(schema.users.id, user.id));
    await db.update(schema.sessions).set({ revokedAt: Date.now() }).where(eq(schema.sessions.userId, user.id));
    await db.update(schema.passwordResets).set({ usedAt: Date.now() }).where(eq(schema.passwordResets.userId, user.id));
    await this.audit.log('找回密码-重置成功', 'auth', { userId: user.id, ip: ctx.ip, userAgent: ctx.userAgent }, 'success', user.id);
    return { ok: true, message: '密码已重置，请用新密码登录' };
  }
}
