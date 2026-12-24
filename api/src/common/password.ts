import { getSecret } from '../runtime-config';

/**
 * 全系统唯一的「密码 + 胡椒」口径。
 * 登录比对、管理员重置密码、找回密码、创建用户必须共用这一个函数：
 * 历史上三处各自写 `password + getSecret('passwordPepper')`，一旦某处漂移，
 * 表现就是「后台提示重置成功，但用新密码登录不了」，且日志里看不出任何异常。
 */
export function peppered(password: string): string {
  return password + getSecret('passwordPepper');
}
