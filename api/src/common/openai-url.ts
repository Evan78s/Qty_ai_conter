/**
 * OpenAI 兼容端点拼接（全系统统一入口，避免各模块各拼一套导致漏改）。
 *
 * Aiporto 智港官方文档（https://www.aiporto.net/docs）明确：
 *   API Base URL = https://gw.aiporto.net/v1
 *   对话接口     = https://gw.aiporto.net/v1/chat/completions
 *   模型列表     = https://gw.aiporto.net/v1/models
 * 用户常把「模型列表」完整地址当成 Base URL 粘贴进来，旧逻辑会拼出
 * /v1/models/v1/chat/completions 导致 404，因此这里先剥掉误填的端点后缀。
 * 只填域名（不带 /v1）的旧配置会自动补上 /v1，与新官方文档保持一致。
 * 其他供应商（DeepSeek / 方舟 / 百炼 / 自定义）保持原有「base + path」行为。
 */

/**
 * 规范化 Base URL：剥掉末尾误填的接口路径；Aiporto 统一成 https://gw.aiporto.net/v1。
 * 版本段（如 /api/plan/v3、/compatible-mode/v1）保留不动。
 */
export function normalizeBaseUrl(baseUrl: string): string {
  let base = (baseUrl || '').trim().replace(/\/+$/, '');
  base = base.replace(/\/(?:chat\/completions|models)$/i, '').replace(/\/+$/, '');
  // 官方 Base URL 带 /v1：旧配置只填域名时自动补齐，已带版本段的保留。
  if (/aiporto\.net/i.test(base) && !/\/v\d+$/i.test(base)) base = `${base}/v1`;
  return base;
}

export function openAiUrl(baseUrl: string, path: '/chat/completions' | '/models'): string {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return '';
  if (base.endsWith(path)) return base;
  return `${base}${path}`;
}

/** 根据请求地址给出「重新生成 API Key」的控制台直达链接，避免用户不知道去哪弄 Key。 */
export function keyConsoleUrl(url: string): string {
  // 官方接入指南（2026-12 更新）：注册登录后到「API Key 页」领取或轮换 Key，明文只显示一次。
  // 一个账户只有一把 Key，升降级套餐沿用同一把；订单页只是购买记录，不再用于领 Key。
  // 模型名仍到 /workbench「模型配置」页一键复制，两者不要混。
  if (/aiporto\.net/i.test(url)) return 'https://www.aiporto.net/keys';
  if (/deepseek\.com/i.test(url)) return 'https://platform.deepseek.com/api_keys';
  if (/\/api\/plan\//i.test(url)) return 'https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan';
  if (/volces\.com|volcengine/i.test(url)) return 'https://console.volcengine.com/ark';
  if (/dashscope|aliyuncs\.com/i.test(url)) return 'https://dashscope.console.aliyun.com/apiKey';
  return '供应商控制台';
}
