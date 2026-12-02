/**
 * OpenAI 兼容端点拼接（全系统统一入口，避免各模块各拼一套导致漏改）。
 *
 * Aiporto 智港官方文档给的 baseUrl 是 https://gw.aiporto.net（不含 /v1），
 * 实际接口是 /v1/chat/completions、/v1/models。
 * 用户常把「查看可用模型」示例里的完整地址 https://gw.aiporto.net/v1/models
 * 当成 Base URL 粘贴进来，旧逻辑会拼出 /v1/models/v1/chat/completions 导致 404。
 * 因此这里统一先剥掉误填的端点后缀，再做版本段处理。
 * 其他供应商（DeepSeek / 方舟 / 百炼 / 自定义）保持原有「base + path」行为。
 */

/** 只剥掉末尾的接口路径，不动版本段（如 /api/plan/v3 保留）。 */
export function normalizeBaseUrl(baseUrl: string): string {
  let base = (baseUrl || '').trim().replace(/\/+$/, '');
  base = base.replace(/\/(?:chat\/completions|models)$/i, '').replace(/\/+$/, '');
  // Aiporto 官方 Base URL 不带 /v1，剥掉后由 openAiUrl 统一补，避免 /v1/v1
  if (/aiporto\.net/i.test(base)) base = base.replace(/\/v\d+$/i, '');
  return base;
}

export function openAiUrl(baseUrl: string, path: '/chat/completions' | '/models'): string {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return '';
  if (/aiporto\.net/i.test(base)) return `${base}/v1${path}`;
  if (base.endsWith(path)) return base;
  return `${base}${path}`;
}

/** 根据请求地址给出「重新生成 API Key」的控制台直达链接，避免用户不知道去哪弄 Key。 */
export function keyConsoleUrl(url: string): string {
  if (/aiporto\.net/i.test(url)) return 'https://www.aiporto.net/orders';
  if (/deepseek\.com/i.test(url)) return 'https://platform.deepseek.com/api_keys';
  if (/\/api\/plan\//i.test(url)) return 'https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan';
  if (/volces\.com|volcengine/i.test(url)) return 'https://console.volcengine.com/ark';
  if (/dashscope|aliyuncs\.com/i.test(url)) return 'https://dashscope.console.aliyun.com/apiKey';
  return '供应商控制台';
}
