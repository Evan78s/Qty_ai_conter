/**
 * 找回密码的验证码发送通道：邮件（SMTP / nodemailer）+ 短信（阿里云 dysmsapi RPC 签名）。
 * 不引阿里云官方 SDK（体积大、拖慢后台一键升级），用 Node 内置 https + HMAC-SHA1 手写 RPC 签名，
 * 只覆盖 SendSms 一个接口，稳定且零额外依赖。
 */
import * as https from 'https';
import { createHmac } from 'crypto';
import * as nodemailer from 'nodemailer';

export interface MailConfig {
  host: string; port: number; secure: boolean;
  user: string; pass: string;
  from: string; fromName: string;
}
export interface SmsConfig {
  accessKeyId: string; accessKeySecret: string;
  signName: string; templateCode: string; regionId: string;
}

/** 发送邮件验证码。配置缺项时抛错，由上层转成可读提示。 */
export async function sendMailCode(cfg: MailConfig, to: string, code: string, brandName: string): Promise<void> {
  if (!cfg?.host || !cfg?.user || !cfg?.pass) throw new Error('邮件通道未配置完整（主机/账号/授权码）');
  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: Number(cfg.port) || (cfg.secure ? 465 : 587),
    secure: !!cfg.secure,
    auth: { user: cfg.user, pass: cfg.pass },
  });
  const minutes = 5;
  await transporter.sendMail({
    from: cfg.from ? { address: cfg.from, name: cfg.fromName || brandName } : cfg.user,
    to,
    subject: `【${brandName}】找回密码验证码`,
    text: `你的${brandName}账号正在找回密码，验证码是：${code}\n\n验证码 ${minutes} 分钟内有效，请勿转发给他人。若非本人操作，请忽略本邮件。`,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.8;color:#333">
      <p>你的 <b>${brandName}</b> 账号正在找回密码。</p>
      <p>验证码：<b style="font-size:24px;letter-spacing:4px;color:#c62828">${code}</b></p>
      <p style="color:#888">验证码 ${minutes} 分钟内有效，请勿转发给他人。若非本人操作，请忽略本邮件。</p>
    </div>`,
  });
}

/** 阿里云短信 API 的 RPC 签名（签名方法 HMAC-SHA1，签名版本 1.0）。 */
function aliSign(params: Record<string, string>, secret: string): string {
  // 公共参数与业务参数一起，按参数名 ASCII 升序排序后拼成 CanonicalizedQueryString
  const sorted = Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== null)
    .sort((a, b) => a.localeCompare(b, 'en'));
  const canonical = sorted.map((k) => `${percentEncode(k)}=${percentEncode(String(params[k]))}`).join('&');
  const stringToSign = `GET&${percentEncode('/')}&${percentEncode(canonical)}`;
  return createHmac('sha1', secret).update(stringToSign).digest('base64');
}
function percentEncode(str: string): string {
  return encodeURIComponent(str)
    .replace(/!/g, '%21').replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A');
}

/** 发送短信验证码（阿里云 dysmsapi SendSms）。模板变量固定为 code，模板内容形如：验证码 ${code}，5分钟内有效。 */
export async function sendSmsCode(cfg: SmsConfig, phone: string, code: string): Promise<void> {
  if (!cfg?.accessKeyId || !cfg?.accessKeySecret || !cfg?.signName || !cfg?.templateCode) {
    throw new Error('短信通道未配置完整（AccessKey/签名/模板）');
  }
  const params: Record<string, string> = {
    Action: 'SendSms',
    Version: '2017-05-25',
    Format: 'JSON',
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    Timestamp: new Date().toISOString(),
    AccessKeyId: cfg.accessKeyId,
    RegionId: cfg.regionId || 'cn-hangzhou',
    PhoneNumbers: phone,
    SignName: cfg.signName,
    TemplateCode: cfg.templateCode,
    TemplateParam: JSON.stringify({ code }),
  };
  params.Signature = aliSign(params, cfg.accessKeySecret);
  const query = Object.keys(params).map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`).join('&');
  const url = `https://dysmsapi.aliyuncs.com/?${query}`;
  const body = await new Promise<string>((resolve, reject) => {
    const req = https.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    });
    req.setTimeout(10000, () => { req.destroy(new Error('短信接口请求超时')); });
    req.on('error', reject);
  });
  let result: any;
  try { result = JSON.parse(body); } catch { throw new Error(`短信接口返回异常：${body.slice(0, 120)}`); }
  if (result?.Code !== 'OK') {
    throw new Error(`短信发送失败：${result?.Message || result?.Code || '未知错误'}（${result?.Code || ''}）`);
  }
}

/** 测试邮件配置连通性（不真发验证码，用 nodemailer verify）。 */
export async function verifyMailConfig(cfg: MailConfig): Promise<void> {
  if (!cfg?.host || !cfg?.user || !cfg?.pass) throw new Error('请填写主机、账号和授权码');
  const transporter = nodemailer.createTransport({
    host: cfg.host, port: Number(cfg.port) || (cfg.secure ? 465 : 587),
    secure: !!cfg.secure, auth: { user: cfg.user, pass: cfg.pass },
  });
  await transporter.verify();
}
