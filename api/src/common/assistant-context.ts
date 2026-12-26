/**
 * AI 助手「上下文记忆」构造（v2.8.86）。
 *
 * 旧实现 /ai-config/chat 只取 body.messages 的最后 8 条（约 4 轮）、每条 2000 字，
 * 文案迭代聊到第 5 轮就丢掉最早的需求；再加上自动 Skill 路由每轮按「本轮最后一句」
 * 重新选 Skill 并把整段 Skill 当 system，角色设定与输出结构每轮跳变，用户感觉 AI 不记事。
 *
 * 这里只做确定性裁剪，不额外调模型（零延迟、不增加成本）：
 *  - assistant 场景窗口放大到 20 条（约 10 轮）、每条 4000 字；
 *  - 用总字数预算从旧到新裁，避免长对话撞网关/软超时；
 *  - 被裁掉的历史把「用户原文」压成一段要点注入 system，超出窗口的早期需求仍有线索。
 */
export interface AssistantMessage { role: 'user' | 'assistant'; content: string }
export interface AssistantContext {
  messages: AssistantMessage[];
  /** 实际带进请求的对话轮数（按 user 消息数计）。 */
  rounds: number;
  /** 更早被裁掉的历史要点；没有则空串。 */
  summary: string;
  /** 是否发生了裁剪（前端可提示「更早内容已压缩为要点」）。 */
  truncated: boolean;
}

const DEFAULTS = { maxItems: 20, perItem: 4000, budget: 24000, summaryItems: 6, summaryChars: 100 };

/** 去掉代码块、连续空白，取前 n 字作为要点（避免把 AI 长文案整段塞进 system）。 */
function brief(content: string, n: number): string {
  return String(content || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
}

export function slimAssistantHistory(
  raw: any[],
  opts: Partial<typeof DEFAULTS> = {},
): AssistantContext {
  const o = { ...DEFAULTS, ...opts };
  const all: AssistantMessage[] = (Array.isArray(raw) ? raw : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: String(m.content).slice(0, o.perItem) }));
  if (!all.length) return { messages: [], rounds: 0, summary: '', truncated: false };

  // 先按条数取窗口，再按总预算从旧到新裁掉最旧的（保证最新一轮一定在）。
  let window = all.slice(-o.maxItems);
  let dropped = all.slice(0, all.length - window.length);
  let total = window.reduce((n, m) => n + m.content.length, 0);
  while (total > o.budget && window.length > 2) {
    const old = window.shift()!;
    dropped.push(old);
    total -= old.content.length;
  }
  // 更早历史只保留「用户说过什么」，最多 6 条、每条 100 字。
  const points = dropped
    .filter((m) => m.role === 'user' && brief(m.content, o.summaryChars))
    .slice(-o.summaryItems)
    .map((m) => `· ${brief(m.content, o.summaryChars)}`);
  return {
    messages: window,
    rounds: window.filter((m) => m.role === 'user').length,
    summary: points.length ? `更早的对话要点（已压缩，供承接上文参考）：\n${points.join('\n')}` : '',
    truncated: dropped.length > 0,
  };
}
