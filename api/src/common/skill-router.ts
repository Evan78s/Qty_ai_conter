/**
 * Agent 自动技能路由：用户发消息后，系统自己判断该用哪个已安装的 Skill，不需要手动选择。
 *
 * 两三级策略（兼顾速度和准确度，避免每次对话都多一次 AI 调用）：
 *  1) 本地语义匹配：用「名称 + 描述 + 提示词」与用户消息做中文 2-gram / 英文词重合打分，命中即用（零延迟、零成本）。
 *  2) 拿不准时才让 AI 判一次：把技能清单编号交给模型，只回一个数字（0=不用技能）；10 秒硬超时，失败静默降级。
 *  3) 仍无结论：素材创作场景回退「全局默认 Skill」，AI 助手这种通用对话则不套用技能（用通用 system）。
 * Skill 只是提示词文本，路由不会执行任何脚本。
 */
import { and, eq, or } from 'drizzle-orm';
import { db, schema } from '../db';
import { ensureBuiltinSkills } from './agent-skill-presets';
import { parseAiResponse, readAiText } from './openai-response';

export type RoutableSkill = {
  id: string; name: string; description: string; content: string;
  scope: string; isDefault: boolean; enabled: boolean;
};

/** 取该用户可见且已启用的 Skill：全局 + 自己安装的；首次调用会幂等补齐内置技能。 */
export async function loadVisibleSkills(userId: string): Promise<RoutableSkill[]> {
  await ensureBuiltinSkills();
  const rows = await db.select().from(schema.agentSkills).where(
    or(
      eq(schema.agentSkills.scope, 'global'),
      and(eq(schema.agentSkills.scope, 'user'), eq(schema.agentSkills.ownerUserId, userId)),
    ),
  );
  return rows.filter((r) => r.enabled).map((r) => ({
    id: r.id, name: r.name, description: r.description || '', content: r.content || '',
    scope: r.scope, isDefault: r.isDefault, enabled: r.enabled,
  }));
}

const STOP = new Set(['的', '了', '我', '你', '他', '它', '请', '帮', '给', '一', '个', '这', '那', '和', '与', '是', '在', '要', '有', '就', '也', '都', '把', '被', '对', '吗', '呢', '啊', '吧', '哦', '还', '再', '能', '会', '可', '以', '为', '从', '到', '说', '下', '上', '里', '中']);

/** 归一化并切成词元：英文/数字词 + 中文单字与 2-gram（短句也能命中）。 */
export function tokenize(s: string): string[] {
  const raw = String(s || '').toLowerCase();
  const compact = raw.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
  const out: string[] = [];
  for (const w of raw.match(/[a-z0-9]{2,}/g) || []) out.push(w);
  for (let i = 0; i < compact.length - 1; i++) {
    const a = compact[i], b = compact[i + 1];
    if (/[\u4e00-\u9fa5]/.test(a) && /[\u4e00-\u9fa5]/.test(b)) out.push(a + b);
  }
  for (const ch of compact) {
    if (/[\u4e00-\u9fa5]/.test(ch) && !STOP.has(ch)) out.push(ch);
  }
  return Array.from(new Set(out.filter(Boolean)));
}

const norm = (s: string) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

export type LocalPick = { skill: RoutableSkill | null; score: number; confident: boolean };

/** 本地打分：名称权重最高，描述次之，提示词只取前 400 字参与。 */
export function pickSkillLocal(text: string, skills: RoutableSkill[]): LocalPick {
  const q = tokenize(text);
  if (!q.length || !skills.length) return { skill: null, score: 0, confident: false };
  const qSet = new Set(q);
  const scored = skills.map((s) => {
    const nameTokens = tokenize(s.name);
    const hay = new Set(tokenize(`${s.name} ${s.name} ${s.name} ${s.description} ${s.description} ${(s.content || '').slice(0, 400)}`));
    const hits = q.filter((t) => hay.has(t)).length;
    const coverage = hits / q.length;
    const nameHit = nameTokens.length ? nameTokens.filter((t) => qSet.has(t)).length / nameTokens.length : 0;
    const exact = norm(s.name) && norm(text).includes(norm(s.name)) ? 0.3 : 0;
    // 用户消息里出现描述里的词（如「分镜」「日报」）也加权
    const descTokens = tokenize(s.description);
    const descHit = descTokens.length ? descTokens.filter((t) => qSet.has(t)).length / descTokens.length : 0;
    return { skill: s, score: coverage * 0.5 + nameHit * 0.35 + descHit * 0.25 + exact };
  }).sort((a, b) => b.score - a.score);
  const top = scored[0];
  const runner = scored[1]?.score || 0;
  // 有明确命中，或明显领先第二名，才直接定；否则交给 AI 判一次
  const confident = top.score >= 0.18 && (top.score >= 0.42 || top.score - runner >= 0.06);
  return { skill: top.skill, score: top.score, confident };
}

/** AI 路由：只回一个数字编号。decided=false 表示失败/超时，调用方应降级而不是当「不用技能」。 */
export async function aiPickSkill(
  text: string, skills: RoutableSkill[], cfg: { url: string; apiKey: string; model: string },
): Promise<{ skill: RoutableSkill | null; decided: boolean }> {
  // 支持安装多个 Skill：清单放宽到 20 个，描述截短避免清单过长拖慢路由
  const list = skills.slice(0, 20).map((s, i) => `${i + 1}. ${s.name}：${(s.description || '（无描述）').slice(0, 60)}`).join('\n');
  const system = `你是「技能路由器」。根据用户本条消息，从下面技能清单里选出最合适的一个来完成任务。\n${list}\n\n只输出一个数字：选中的编号；如果没有任何技能适用（例如闲聊、常识问答、与上面技能无关的问题），输出 0。禁止输出解释、标点或其它文字。`;
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, 'Accept-Encoding': 'identity' },
      body: JSON.stringify({
        model: cfg.model, stream: false, max_tokens: 16, temperature: 0,
        messages: [{ role: 'system', content: system }, { role: 'user', content: String(text || '').slice(0, 1000) }],
      }),
      signal: AbortSignal.timeout(10000),
    } as any);
    if (!res.ok) return { skill: null, decided: false };
    const raw = await readAiText(res);
    const content = parseAiResponse(raw).content || '';
    const m = content.match(/\d+/);
    if (!m) return { skill: null, decided: false };
    const idx = Number(m[0]) - 1;
    if (idx < 0) return { skill: null, decided: true }; // AI 明确判定「不用技能」
    return { skill: skills[idx] || null, decided: !!skills[idx] };
  } catch {
    return { skill: null, decided: false }; // 超时/网络抖动/网关异常：静默降级
  }
}
