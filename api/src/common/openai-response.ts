/** OpenAI 兼容调用的兼容层：请求体降级 + 响应体多格式解析。 */

/**
 * 构造 chat 消息。部分网关/代码模型通道不接受 system role，会直接回 502。
 * 兼容模式（degrade=true）把系统提示词并入首条 user 消息，并显式给 max_tokens。
 */
export function buildChatMessages(system: string, messages: { role: string; content: string }[], degrade: boolean) {
  const sys = (system || '').trim();
  if (!degrade) return sys ? [{ role: 'system', content: sys }, ...messages] : messages;
  const first = messages[0];
  const merged = `${sys}${sys && first?.content ? '\n\n' : ''}${first?.content || ''}`.trim();
  return [{ role: 'user', content: merged }, ...messages.slice(1)];
}

/**
 * 解析 OpenAI 兼容网关的响应。
 * 部分网关（如 Aiporto 的某些模型别名）返回的是纯文本而非标准 JSON，
 * 直接 res.json() 会抛 "Unexpected token ... is not valid JSON"。
 * 依次兼容：①标准 JSON ②SSE 流 data:{...} ③纯文本。
 */
export function parseAiResponse(raw: string): { content: string; format: 'json' | 'sse' | 'text' } {
  const text = (raw || '').trim();
  if (!text || /<html[\s>]/i.test(text)) return { content: '', format: 'text' };

  // ① 标准 OpenAI JSON
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object') {
      const v = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.content ?? '';
      return { content: typeof v === 'string' ? v : JSON.stringify(v), format: 'json' };
    }
  } catch { /* 继续尝试其他格式 */ }

  // ② SSE 流：逐行取 data: 里的 delta/message
  if (/^data:/m.test(text)) {
    let content = '';
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m || m[1] === '[DONE]') continue;
      try {
        const d = JSON.parse(m[1]);
        content += d?.choices?.[0]?.delta?.content || d?.choices?.[0]?.message?.content || '';
      } catch { /* 忽略非 JSON 数据行 */ }
    }
    if (content) return { content, format: 'sse' };
  }

  // ③ 纯文本：部分代码模型通道直接回生成内容（如「您好呀？」）
  // 但纯文本也可能是网关错误文案，识别后交给上层报错，不能当正常回复显示
  if (/upstream unavailable|bad gateway|service unavailable|too many requests|rate limit exceeded|invalid api key|not found \(request_id/i.test(text)) {
    return { content: '', format: 'text' };
  }
  return { content: text, format: 'text' };
}
