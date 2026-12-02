/** OpenAI 兼容调用的兼容层：请求体降级 + 响应体读取/解压 + 多格式解析。 */
import * as zlib from 'zlib';

/**
 * 从 fetch Response 读取文本，兼容网关返回但未被自动解压的压缩内容。
 * 部分 OpenAI 兼容网关用 zstd/gzip 压缩响应却没有正确声明 Content-Encoding，
 * 或声明了但运行时不自动解压；直接 res.text() 会把二进制当 UTF-8 解出乱码。
 * 这里读原始字节，按魔数解压（最多两层）后再解码。
 */
export async function readAiText(res: any): Promise<string> {
  const buf = Buffer.from(await res.arrayBuffer());
  let data = buf;
  for (let i = 0; i < 2; i++) {
    const m = data.subarray(0, 4);
    let next: Buffer | null = null;
    try {
      if (m[0] === 0x1f && m[1] === 0x8b) next = zlib.gunzipSync(data);
      else if (m[0] === 0x78 && [0x01, 0x5e, 0x9c, 0xda].includes(m[1])) next = zlib.inflateSync(data);
      else if (m[0] === 0x28 && m[1] === 0xb5 && m[2] === 0x2f && m[3] === 0xfd) {
        const zstd = (zlib as any).zstdDecompressSync;
        if (typeof zstd === 'function') next = zstd(data);
      } else if (i === 0 && /(?:^|\s)br(?:\s|$)/i.test(String(res?.headers?.get?.('content-encoding') || ''))) {
        next = zlib.brotliDecompressSync(data);
      }
    } catch { /* 解压失败则按原字节解码，后续由 parseAiResponse 兜底 */ }
    if (!next || next.length === data.length && next.equals(data)) break;
    data = next;
  }
  return data.toString('utf8');
}

/** 检测解码结果是否仍是二进制乱码（含替换字符/控制字符），避免把乱码当正常回复显示。 */
export function looksLikeGarbage(text: string): boolean {
  const sample = (text || '').slice(0, 400);
  if (!sample) return false;
  let bad = 0;
  for (const ch of sample) {
    const code = ch.codePointAt(0) || 0;
    if (code === 0xfffd || (code < 0x20 && !/\s/.test(ch))) bad++;
  }
  return bad / sample.length > 0.04;
}

/**
 * 构造 chat 消息。兼容模式（degrade=true）把系统提示词并入首条 user 消息，
 * 并显式给 max_tokens，用于上游对 system role 或默认参数不兼容的场景。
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
 * 部分网关（如 Aiporto 的某些模型）返回的是纯文本而非标准 JSON，
 * 直接 res.json() 会抛 "Unexpected token ... is not valid JSON"。
 * 依次兼容：①标准 JSON ②SSE 流 data:{...} ③纯文本。
 */
export function parseAiResponse(raw: string): { content: string; format: 'json' | 'sse' | 'text' } {
  const text = (raw || '').trim();
  if (!text || /<html[\s>]/i.test(text) || looksLikeGarbage(text)) return { content: '', format: 'text' };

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
