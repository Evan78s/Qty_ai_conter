/** OpenAI 兼容调用的兼容层：请求体降级 + 响应体读取/解压 + 多格式解析。 */
import * as zlib from 'zlib';
import { decompress as fzstdDecompress } from 'fzstd';

/**
 * AI 调用软超时：默认 240 秒，可用环境变量 AI_SOFT_TIMEOUT_MS 调整。
 * 必须小于 Nginx 的 proxy_read_timeout（部署模板已设为 300s），留 60s 余量；
 * 场景提示词很长（如对账 Skill 几千字）时模型要做的推理多，单次可能要 60~150 秒，
 * 历史对话滚雪球会更慢——150 秒容易误伤，故放宽到 240 秒。
 * 这样模型慢时由后端先返回可读提示，而不是被网关掐断成裸 504。
 * 返回的 signal 同时交给 fetch；调用方务必在 finally 里 clear 掉 timer。
 */
function readTimeoutMs(): number {
  const raw = Number(process.env.AI_SOFT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 10_000 && raw <= 280_000 ? raw : 240_000;
}
export const AI_SOFT_TIMEOUT_MS = readTimeoutMs();
export const AI_TIMEOUT_SECONDS = Math.round(AI_SOFT_TIMEOUT_MS / 1000);
export function aiSoftTimeout(): { signal: AbortSignal; clear: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AI_SOFT_TIMEOUT_MS);
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}
/** 判断是否为我们主动触发的软超时（而非上游返回的错误状态）。 */
export function isAiTimeout(e: any): boolean {
  return !!e && (e.name === 'AbortError' || e.name === 'TimeoutError' || /aborted|abort error/i.test(String(e?.message || '')));
}

/**
 * 判断是否为「网关里没有这个模型名的路由」错误。
 * 典型：Aiporto 返回 404 + {"error":"no route for model"}；其他兼容网关可能返回
 * 404/400 + model not found / invalid model / unknown model 等。
 * 一旦命中，调用方应自动回退到全局模型重试——因为场景单独绑的模型名在网关切换
 * 或套餐调整后可能失效，而全局模型是管理员统一维护、通常可用。
 */
export function isNoRouteModelError(status: number, text: string): boolean {
  if (status < 400) return false;
  const t = String(text || '');
  // 「no route for model」是 Aiporto 的标准报错；其余必须与 model 关联，
  // 避免把纯 HTML 的 404 Not Found、或页面路由 404 误判成模型问题。
  return /no route|invalid.?model|unknown.?model|model.{0,30}not.{0,15}(found|exist)|(not found|does not exist).{0,30}model/i.test(t);
}
export const AI_TIMEOUT_HINT = `AI 响应超时（已等待 ${AI_TIMEOUT_SECONDS} 秒，服务端主动停止以免网关返回 504）。这不是额度用完或系统故障，而是模型在时限内没返回完整内容。按可能性排查：①到「AI 模型与密钥 → 场景模型绑定」看本场景「当前模型」是否被换成了思考版/大参数慢模型，清空可跟随全局（对账带图建议快速视觉模型）；②到「Agent Skill 提示词」看该场景提示词是否被改长（实测几千字单次就要 60 秒以上），精简到核心规则——日期、门店、台账列名这些系统会自动注入，不必重复写；③减少图片数量或把图片改为文字粘贴；④确认服务器 Nginx 的 proxy_read_timeout 已设为 300s（这是避免裸 504 的保险项，不是本次变慢的原因）。已保存的会话和数据不受影响`;

/** 软超时时拼出本次调用的可读诊断，避免用户只看到通用话术、每次都要靠猜。 */
export function aiTimeoutDiagnosis(info: {
  model: string; images: number; historyRounds: number; systemChars: number;
  waitedSeconds: number; trace?: string[];
}): string {
  const trace = (info.trace || []).filter(Boolean);
  const lines: string[] = [
    `【本次诊断】模型「${info.model}」；${info.images ? `带 ${info.images} 张图片` : '纯文本'}；历史 ${info.historyRounds} 轮；系统提示词 ${info.systemChars} 字；已等待 ${info.waitedSeconds} 秒。`,
    trace.length ? `尝试轨迹：\n${trace.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}` : '尝试轨迹：第一次请求就未在时限内返回，没有触发任何重试。',
  ];
  const advice: string[] = [];
  if (!trace.length) advice.push('第一次调用就跑满时限 → 优先查场景绑定的模型是不是慢模型、以及 Agent Skill 提示词是否被改长');
  else if (trace.length >= 3 || /空内容|无路由|重试/.test(trace.join(''))) advice.push('耗时主要花在多次兜底重试上 → 优先查带图流式通道与场景模型是否在网关稳定可用');
  if (info.systemChars > 1500) advice.push(`系统提示词已 ${info.systemChars} 字（后台 Skill + 系统自动注入的台账列名/门店/日期规则），建议精简后台 Skill`);
  if (info.images) advice.push('本次带图，可先试把工单图内容改成文字粘贴，最快也最稳');
  if (advice.length) lines.push(`据此判断：${advice.join('；')}。`);
  return lines.join('\n');
}

/**
 * 从 fetch Response 读取文本，兼容网关返回但未被自动解压的压缩内容。
 * 部分 OpenAI 兼容网关用 zstd/gzip 压缩响应却没有正确声明 Content-Encoding，
 * 或声明了但运行时不自动解压；直接 res.text() 会把二进制当 UTF-8 解出乱码。
 *
 * zstd 必须特别处理：Node 内置 zlib.zstdDecompressSync 仅 22.15+ 才有，
 * 服务器若是 Node 20 就取不到该函数，旧实现只能把 zstd 字节当文本 → 乱码。
 * 这里用纯 JS 的 fzstd 兜底，解压能力不再依赖 Node 版本。
 * 读原始字节按魔数解压（最多三层），魔数没命中再按 Content-Encoding 兜底。
 */
export async function readAiText(res: any): Promise<string> {
  const buf = Buffer.from(await res.arrayBuffer());
  let data = buf;
  const enc = String(res?.headers?.get?.('content-encoding') || '').toLowerCase();
  for (let i = 0; i < 3; i++) {
    const m = data.subarray(0, 4);
    let next: Buffer | null = null;
    // ① 魔数识别：网关常常不声明 Content-Encoding，只能靠字节头判断
    if (m[0] === 0x1f && m[1] === 0x8b) {
      try { next = zlib.gunzipSync(data); } catch { /* 交给下方兜底 */ }
    } else if (m[0] === 0x78 && [0x01, 0x5e, 0x9c, 0xda].includes(m[1])) {
      try { next = zlib.inflateSync(data); } catch { /* 交给下方兜底 */ }
    } else if (m[0] === 0x28 && m[1] === 0xb5 && m[2] === 0x2f && m[3] === 0xfd) {
      // zstd 帧魔数：先走 Node 原生（快），失败或版本不支持时用纯 JS fzstd
      const native = (zlib as any).zstdDecompressSync;
      try {
        if (typeof native === 'function') next = Buffer.from(native(data));
      } catch { /* 原生失败，回退纯 JS */ }
      if (!next) {
        try { next = Buffer.from(fzstdDecompress(data)); } catch { /* 仍失败则按原字节解码，由上层报错 */ }
      }
    }
    // ② 魔数没命中但响应头声明了压缩，按头再试（兼容声明不规范但数据正常的网关）
    if (!next) {
      try {
        if (/(?:^|[\s,])gzip(?:[\s,]|$)/.test(enc)) next = zlib.gunzipSync(data);
        else if (/(?:^|[\s,])br(?:[\s,]|$)/.test(enc)) next = zlib.brotliDecompressSync(data);
        else if (/(?:^|[\s,])deflate(?:[\s,]|$)/.test(enc)) next = zlib.inflateSync(data);
      } catch { /* 解压失败按原字节解码 */ }
    }
    if (!next || (next.length === data.length && next.equals(data))) break;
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

/** 多模态消息片段：文本或图片（OpenAI chat/completions 标准 content 数组格式）。 */
export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail?: string } };

/**
 * 构造支持图片的多模态消息。系统提示词始终单独作为 system role；
 * 兼容模式（degrade=true）下把 system 并入首条 user 的文本片段，供不认 system role 的网关。
 * images 只附加到最后一条 user 消息上，历史消息仍为纯文本，避免历史图片反复传输。
 */
export function buildVisionMessages(system: string, messages: { role: string; content: string }[], images: string[], degrade: boolean): any[] {
  const sys = (system || '').trim();
  const imgs = Array.isArray(images) ? images.filter((u) => typeof u === 'string' && u.startsWith('data:image/')) : [];
  const out: any[] = messages.map((m) => ({ role: m.role, content: m.content }));
  if (out.length && imgs.length && out[out.length - 1].role === 'user') {
    const parts: ContentPart[] = [{ type: 'text', text: out[out.length - 1].content || '请识别这张图片中的内容' }];
    for (const url of imgs) parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
    out[out.length - 1] = { role: 'user', content: parts };
  }
  if (!degrade) return sys ? [{ role: 'system', content: sys }, ...out] : out;
  // 兼容模式：system 并入首条 user（若首条是多模态数组，并入其文本片段）
  const first = out[0];
  if (first && first.role === 'user') {
    if (Array.isArray(first.content)) {
      const textIdx = first.content.findIndex((p: ContentPart) => p.type === 'text');
      if (textIdx >= 0) first.content[textIdx].text = `${sys}\n\n${(first.content[textIdx] as any).text || ''}`.trim();
      else first.content.unshift({ type: 'text', text: sys });
    } else {
      first.content = `${sys}${sys && first.content ? '\n\n' : ''}${first.content || ''}`.trim();
    }
  } else if (sys) {
    out.unshift({ role: 'user', content: sys });
  }
  return out;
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

  // 推理模型（如 doubao-seed 思考版）会把正文放进 reasoning_content / reasoning / content 数组，
  // 取正文时统一兼容，避免「明明返回了内容却显示模型未返回内容」。
  const pickText = (v: any): string => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('');
    return '';
  };

  // ① 标准 OpenAI JSON
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object') {
      const ch = data?.choices?.[0];
      const v = ch?.message?.content ?? ch?.text ?? data?.content;
      const main = pickText(v);
      // content 为空时退回 reasoning_content（思考模型的正文有时只在这里）
      const fallback = pickText(ch?.message?.reasoning_content ?? ch?.delta?.reasoning_content ?? data?.reasoning_content);
      const out = main || fallback;
      return { content: out, format: 'json' };
    }
  } catch { /* 继续尝试其他格式 */ }

  // ② SSE 流：逐行取 data: 里的 delta/message，兼容 reasoning_content
  if (/^data:/m.test(text)) {
    let content = '';
    let reasoning = '';
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m || m[1] === '[DONE]') continue;
      try {
        const d = JSON.parse(m[1]);
        const ch = d?.choices?.[0];
        content += pickText(ch?.delta?.content ?? ch?.message?.content);
        reasoning += pickText(ch?.delta?.reasoning_content ?? ch?.message?.reasoning_content);
      } catch { /* 忽略非 JSON 数据行 */ }
    }
    if (content) return { content, format: 'sse' };
    if (reasoning) return { content: reasoning, format: 'sse' };
  }

  // ③ 纯文本：部分代码模型通道直接回生成内容（如「您好呀？」）
  // 但纯文本也可能是网关错误文案，识别后交给上层报错，不能当正常回复显示
  if (/upstream unavailable|bad gateway|service unavailable|too many requests|rate limit exceeded|invalid api key|not found \(request_id/i.test(text)) {
    return { content: '', format: 'text' };
  }
  return { content: text, format: 'text' };
}
