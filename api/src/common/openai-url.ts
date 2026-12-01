/**
 * OpenAI 兼容端点拼接（全系统统一入口，避免各模块各拼一套导致漏改）。
 *
 * Aiporto 智港官方文档给的 baseUrl 是 https://gw.aiporto.net（不含 /v1），
 * 但实际接口是 /v1/chat/completions、/v1/models，所以只有它要智能补 /v1；
 * 其他供应商（DeepSeek / 方舟 / 百炼 / 自定义）保持原有「base + path」行为。
 */
export function openAiUrl(baseUrl: string, path: '/chat/completions' | '/models'): string {
  const base = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (base.endsWith(path)) return base;
  if (/aiporto\.net/i.test(base) && !/\/v\d+$/i.test(base)) return `${base}/v1${path}`;
  return `${base}${path}`;
}
