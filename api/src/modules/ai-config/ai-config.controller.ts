import {
  Controller, Get, Post, Patch, Param, Body, Query, Req, UseGuards, BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthUser } from '../../common/context';
import { PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { AuditService } from '../../common/audit.service';
import { newId } from '../../db/schema';
import { encrypt, decrypt, maskSecret } from '../../common/crypto';
import { getDefaultSkill } from '../../common/skill-presets';
import { loadVisibleSkills, pickSkillLocal, aiPickSkill } from '../../common/skill-router';
import { openAiUrl, normalizeBaseUrl, keyConsoleUrl } from '../../common/openai-url';
import { parseAiResponse, buildChatMessages, buildVisionMessages, readAiText, looksLikeGarbage, aiSoftTimeout, isAiTimeout, AI_TIMEOUT_HINT, aiTimeoutDiagnosis } from '../../common/openai-response';
import { AiKnowledgeService } from '../../common/ai-knowledge.service';
import { AiMediaService, extractMediaLinks } from '../../common/ai-media';
import { slimAssistantHistory } from '../../common/assistant-context';

/** 内置场景：全新安装由 seed 写入；老库升级时由 get() 幂等补齐，保证「AI 助手」可单独绑模型。 */
const BUILTIN_SCENES: Array<[string, string]> = [
  ['reconcile', '店铺对账核对'], ['ads', '投流数据分析'], ['social', '自媒体内容创作'],
  ['service', 'AI 客服回复'], ['video', '视频生成'], ['assistant', 'AI 助手'],
];

/** AI 模型与密钥：全局配置 + 场景绑定，Key 加密存储，测试连接走后端代理不暴露 Key。 */
@Controller('api/ai-config')
@UseGuards(AuthGuard)
export class AiConfigController {
  constructor(private audit: AuditService, private knowledge: AiKnowledgeService, private media: AiMediaService) {}

  @Get()
  async get(@Req() req: Request) {
    const user = (req as any).authUser as AuthUser;
    const all = await db.select().from(schema.aiConfigs);
    const global = all.find((c) => c.scope === 'platform') || all.find((c) => c.isDefault);
    const personal = all.find((c) => c.scope === 'user' && c.scopeId === user.id);
    let scenes = await db.select().from(schema.aiScenes);
    // 老库升级补齐缺失的内置场景（只补不覆盖，已有模型绑定/提示词不受影响）
    const missing = BUILTIN_SCENES.filter(([code]) => !scenes.some((s) => s.sceneCode === code));
    if (missing.length) {
      try {
        await db.insert(schema.aiScenes).values(missing.map(([sceneCode, name]) => ({
          id: newId('scn'), tenantId: user.tenantId || '', sceneCode, name,
          temperature: sceneCode === 'social' ? '0.8' : '0.3', enabled: true, createdAt: Date.now(),
        })));
      } catch { /* 并发补齐时唯一键冲突，忽略后重查 */ }
      scenes = await db.select().from(schema.aiScenes);
    }
    const mask = (c: any) => c ? ({
      provider: c.provider, baseUrl: normalizeBaseUrl(c.baseUrl), model: c.model, temperature: c.temperature,
      apiKeyMasked: c.apiKeyEnc ? maskSecret(decrypt(c.apiKeyEnc)) : '', hasKey: !!c.apiKeyEnc,
    }) : null;
    // AI 助手默认优先个人 Key：把「实际生效的是哪把」回显出来，避免用户改了全局却仍被旧个人 Key 顶掉
    const effectiveCfg = personal?.apiKeyEnc ? personal : (global?.apiKeyEnc ? global : null);
    const effectiveKey = effectiveCfg ? {
      source: effectiveCfg.scope === 'user' ? 'personal' : 'global',
      mask: maskSecret(decrypt(effectiveCfg.apiKeyEnc!)),
      provider: effectiveCfg.provider,
      baseUrl: normalizeBaseUrl(effectiveCfg.baseUrl || ''),
      model: effectiveCfg.model || '',
    } : null;
    return {
      ok: true,
      global: mask(global),
      personal: mask(personal),
      effectiveKey,
      scenes: scenes.map((s: any) => ({
        code: s.sceneCode, name: s.name, model: s.modelOverride,
        temperature: s.temperature, enabled: s.enabled,
        systemPrompt: s.systemPrompt || '',
      })),
      canEditGlobal: user.isSuper,
    };
  }

  /** 保存全局默认配置（仅超管）。 */
  @Post('global')
  @RequirePerm('system', PERM.EDIT)
  async saveGlobal(@Req() req: Request, @Body() body: {
    provider: string; baseUrl?: string; model: string; temperature?: string; apiKey?: string;
  }) {
    const user = (req as any).authUser as AuthUser;
    if (!user.isSuper) throw new BadRequestException('仅总管理员可修改全局配置');
    const all = await db.select().from(schema.aiConfigs);
    const existing = all.find((c) => c.scope === 'platform');
    const patch: any = {
      provider: body.provider, baseUrl: normalizeBaseUrl(body.baseUrl || ''), model: body.model,
      temperature: body.temperature || '0.3', isDefault: true,
    };
    if (body.apiKey?.trim()) patch.apiKeyEnc = encrypt(body.apiKey.trim());
    if (existing) await db.update(schema.aiConfigs).set(patch).where(eq(schema.aiConfigs.id, existing.id));
    else await db.insert(schema.aiConfigs).values({ id: newId('aic'), tenantId: user.tenantId || '', scope: 'platform', scopeId: '', ...patch, createdAt: Date.now() });
    await this.audit.log('保存全局 AI 配置', 'system', { userId: user.id, ip: req.ip });
    return { ok: true };
  }

  /** 保存个人自带 Key（优先级高于全局）。传空字符串清空。
   * 只影响本人，不改动公司全局配置，因此任何已登录成员都可保存/清空自己的 Key。 */
  @Post('personal')
  async savePersonal(@Req() req: Request, @Body() body: { apiKey: string; provider?: string; model?: string; baseUrl?: string }) {
    const user = (req as any).authUser as AuthUser;
    const all = await db.select().from(schema.aiConfigs);
    const existing = all.find((c) => c.scope === 'user' && c.scopeId === user.id);
    const patch: any = {
      provider: body.provider || 'deepseek', model: body.model || '', baseUrl: body.baseUrl || '',
      apiKeyEnc: body.apiKey?.trim() ? encrypt(body.apiKey.trim()) : null, isDefault: false,
    };
    if (existing) await db.update(schema.aiConfigs).set(patch).where(eq(schema.aiConfigs.id, existing.id));
    else await db.insert(schema.aiConfigs).values({ id: newId('aic'), tenantId: user.tenantId || '', scope: 'user', scopeId: user.id, ...patch, createdAt: Date.now() });
    await this.audit.log('保存个人 AI Key', 'system', { userId: user.id, ip: req.ip });
    return { ok: true };
  }

  /** 获取管理员可一键套用的 Skill 默认提示词（对账 Agent 仅负责对账核对）。 */
  @Get('default-skill')
  async defaultSkill(@Query('scene') scene?: string) {
    const code = scene || 'reconcile';
    return { ok: true, scene: code, systemPrompt: getDefaultSkill(code) };
  }

  /** 更新场景绑定。 */
  @Patch('scene/:code')
  @RequirePerm('system', PERM.EDIT)
  async updateScene(@Req() req: Request, @Param('code') code: string, @Body() body: { model?: string; temperature?: string; enabled?: boolean; systemPrompt?: string }) {
    const user = (req as any).authUser as AuthUser;
    const [scene] = await db.select().from(schema.aiScenes).where(eq(schema.aiScenes.sceneCode, code)).limit(1);
    if (!scene) throw new BadRequestException('场景不存在');
    await db.update(schema.aiScenes).set({
      modelOverride: body.model ?? scene.modelOverride,
      temperature: body.temperature ?? scene.temperature,
      enabled: body.enabled ?? scene.enabled,
      systemPrompt: body.systemPrompt ?? (scene as any).systemPrompt ?? '',
    }).where(eq(schema.aiScenes.sceneCode, code));
    await this.audit.log('更新 AI 场景绑定', 'system', { userId: user.id, ip: req.ip });
    return { ok: true, code };
  }

  /** 通用文本生成代理：用已保存的 Key 调 OpenAI 兼容 chat 接口（文案/脚本/解读/多轮对话）。 */
  @Post('chat')
  @RequirePerm('social', PERM.EDIT)
  async chat(@Req() req: Request, @Body() body: {
    prompt?: string; system?: string; scene?: string; preferGlobal?: boolean; images?: string[];
    autoSkill?: boolean; // 默认对素材工坊(social)/AI 助手(assistant)开启自动技能路由，传 false 可显式关闭
    useKnowledge?: boolean; // 默认按本轮用户提示检索调用统一知识库，前端开关传 false 可临时关闭
    /** v2.8.86：同一会话内锁定首轮自动选中的 Skill，避免每轮按本轮最后一句重选导致角色跳变。 */
    skillName?: string;
    messages?: { role: 'user' | 'assistant'; content: string }[];
  }) {
    const user = (req as any).authUser as AuthUser;
    // 历史瘦身：AI 助手是连续对话，窗口放大到约 10 轮并把更早历史压成要点；
    // 其它场景（多是一次性生成）仍保持 8 条 / 2000 字，避免长对话滚雪球撞软超时。
    const assistantCtx = body.scene === 'assistant' && Array.isArray(body.messages)
      ? slimAssistantHistory(body.messages) : null;
    const history = assistantCtx
      ? assistantCtx.messages
      : (Array.isArray(body.messages)
        ? body.messages.slice(-8).filter((m) => m && typeof m.content === 'string').map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }))
        : []);
    const prompt = body.prompt?.trim() || '';
    // 图片：仅接受 data:image/* base64，最多 9 张、单张 <= 6MB，与对账 Agent 一致
    const images = (Array.isArray(body.images) ? body.images : [])
      .filter((u: any) => typeof u === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(u))
      .filter((u: string) => u.length <= 6 * 1024 * 1024 * 1.4)
      .slice(0, 9);
    const hasImages = images.length > 0;
    if (!prompt && !history.length && !hasImages) throw new BadRequestException('提示词不能为空');
    const all = await db.select().from(schema.aiConfigs);
    // 默认优先个人 Key；preferGlobal 用于「必须用系统全局默认模型」的场景（如自媒体 AI 助手）。
    const globalCfg = all.find((c) => c.scope === 'platform' && c.apiKeyEnc) || all.find((c) => c.isDefault && c.apiKeyEnc);
    const personalCfg = all.find((c) => c.scope === 'user' && c.scopeId === user.id && c.apiKeyEnc);
    const cfg = body.preferGlobal ? globalCfg : (personalCfg || globalCfg);
    if (!cfg?.apiKeyEnc) throw new BadRequestException(body.preferGlobal
      ? '系统尚未配置全局 AI 模型，请先到「AI 模型与密钥」页配置全局 Key'
      : '尚未配置 AI Key，请先到「AI 模型与密钥」页配置全局或个人 Key');
    let apiKey: string;
    try { apiKey = decrypt(cfg.apiKeyEnc).trim(); } catch { throw new BadRequestException('密钥解密失败，请重新保存 Key'); }
    // 个人 Key 只提供密钥，供应商地址/模型一律跟随全局（个人保存时不会带这些字段，旧实现会退回写死 DeepSeek）
    const routeCfg = (cfg.scope === 'user' && globalCfg) ? globalCfg : cfg;
    const url = openAiUrl(routeCfg.baseUrl || 'https://api.deepseek.com', '/chat/completions');
    let model = routeCfg.model || 'deepseek-chat';
    if (body.scene) {
      const [scene] = await db.select().from(schema.aiScenes).where(eq(schema.aiScenes.sceneCode, body.scene)).limit(1);
      if (scene?.modelOverride) model = scene.modelOverride;
    }
    // 模型名直接透传给网关：Aiporto 的模型名通常与厂商官方名相同，不再按前缀猜测「真实模型名」提前拦截。
    // 模型是否有效由网关实际响应判定；失败时在下方给出可操作的诊断提示。
    // 多轮对话：传入历史时原样转发（只保留 user/assistant），否则退回单轮 prompt。
    const messages = history.length
      ? history
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }))
      : [{ role: 'user' as const, content: prompt }];
    // 图片必须附加到最后一条 user 消息；若调用方只传了图片没带文字，补一条占位 user。
    if (hasImages && (!messages.length || messages[messages.length - 1].role !== 'user')) {
      messages.push({ role: 'user' as const, content: '[图片] 请识别图中的内容' });
    }
    if (!messages.length) throw new BadRequestException('对话内容不能为空');
    // 软超时 < Nginx 部署模板的 300s：网关还没掐断，后端先给出人话提示。
    // 与对账 Agent 一样，signal 贯穿整个重试链，超时需回传轨迹才能定位卡点。
    const soft = aiSoftTimeout();
    const chatStartedAt = Date.now();
    const chatTrace: string[] = [];
    let systemText = '';
    try {
      // 5xx 时用「兼容模式」重试：把 system 提示词并入首条 user 消息并显式给 max_tokens。
      // 有图片时不做兼容降级——多模态网关普遍要求标准 system role，且降级会丢图片。
      // 用流式请求：带 reasoning 的模型在非流式下会先思考很久才返回响应头，容易触发 502；
      // 流式上游立刻返回响应头，parseAiResponse 会自动把 SSE delta 聚合成正文。
      // 自动技能路由：用户不用选 Skill，系统按本条消息自己挑（素材工坊 / AI 助手两处共用）。
      // 本地语义匹配 → 拿不准让 AI 判一次 → 仍无结论按场景兜底；任何异常都不影响正常生成。
      let routedSkill: { id: string; name: string; scope: string; reason: string } | null = null;
      let systemSkillContent = '';
      const autoScenes = body.scene === 'social' || body.scene === 'assistant';
      if (autoScenes && body.autoSkill !== false) {
        try {
          const skills = await loadVisibleSkills(user.id);
          const lastUser = [...history].reverse().find((m) => m.role === 'user')?.content || '';
          // v2.8.86：意图以「会话首条用户消息」为锚，不只看本轮最后一句，
          // 否则追问「再改一下」时会被当成一个全新意图，自动路由可能换掉 Skill 与角色设定。
          const firstUser = history.find((m) => m.role === 'user')?.content || '';
          // 调用方的 system 常含本次创作类型（图文/短视频），并入意图文本帮助匹配
          const intent = [body.system || '', prompt || firstUser, lastUser !== firstUser ? lastUser : '']
            .filter(Boolean).join(' ').trim().slice(0, 1200);
          // 会话锁定：前端把首轮选中的 Skill 名回传，整个会话沿用同一角色与输出结构。
          const lockedName = String(body.skillName || '').trim();
          const lockedSkill = lockedName ? skills.find((s) => s.name === lockedName) : null;
          if (lockedSkill) {
            routedSkill = { id: lockedSkill.id, name: lockedSkill.name, scope: lockedSkill.scope, reason: '会话锁定' };
          } else if (skills.length && intent) {
            const local = pickSkillLocal(intent, skills);
            if (local.confident && local.skill) {
              routedSkill = { id: local.skill.id, name: local.skill.name, scope: local.skill.scope, reason: '自动匹配' };
            } else {
              const ai = await aiPickSkill(intent, skills, { url, apiKey, model });
              if (ai.decided && ai.skill) {
                routedSkill = { id: ai.skill.id, name: ai.skill.name, scope: ai.skill.scope, reason: 'AI 判定' };
              } else if (!ai.decided && body.scene === 'social') {
                const def = skills.find((s) => s.isDefault && s.scope === 'global');
                if (def) routedSkill = { id: def.id, name: def.name, scope: def.scope, reason: '全局默认' };
              }
              // AI 助手是通用对话：AI 明确判定「无适用技能」或路由失败时不套用素材类 Skill
            }
          }
          // 无论「会话锁定」还是本轮自动路由，都要把选中 Skill 的全文放进 system，
          // 否则锁定只省了路由调用、角色设定仍会退回基础助手。
          const hit = routedSkill ? skills.find((s) => s.id === routedSkill?.id) : null;
          if (hit?.content) systemSkillContent = hit.content;
        } catch { /* 路由失败不影响生成：用调用方原本的 system */ }
      }
      const baseSystem = body.system || '你是养生馆连锁品牌的运营助手，输出专业、简洁、可直接使用的中文内容。';
      systemText = systemSkillContent
        ? `${systemSkillContent}\n\n【基础要求】${baseSystem}\n\n【本次任务】严格按上述技能设定的角色与输出结构，结合下方会话历史完成回答；用户最新消息是本次具体需求。`
        : baseSystem;
      // 所有 AI 对话统一注入当天日期：大模型内置的「当前时间」常停在训练时（如 2024），
      // 用户对话里一旦涉及「今天/昨天/上个月/今年」就会算错。这里由系统明确告诉它真实日期，
      // 追加在 system 末尾、权重最高；覆盖 AI 助手、运营顾问、投流、财务、自媒体、创作、各弹窗助手。
      {
        const bj = new Date(Date.now() + 8 * 3600 * 1000); // 北京时间 UTC+8
        const todayYMD = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
        const week = ['日', '一', '二', '三', '四', '五', '六'][bj.getUTCDay()];
        systemText += `\n\n【当前日期（系统提供，以此为准）】今天是 ${todayYMD}（北京时间，星期${week}），当前年份 ${bj.getUTCFullYear()} 年。对话中涉及「今天 / 昨天 / 前几天 / 本月 / 上个月 / 今年 / 去年」等相对时间时，一律以本日期为基准推算，不要使用模型内置的当前时间。`;
      }
      // v2.8.86：明确要求承接上文，放在 system 最末（权重最高）。
      // 旧版只有一句「用户消息是本次具体需求」，模型容易把追问当成全新任务重新开场。
      if (body.scene === 'assistant' && history.length > 1) {
        const rounds = assistantCtx?.rounds || history.filter((m) => m.role === 'user').length;
        systemText += `\n\n【会话上下文 · 必须遵守】下方 messages 是本会话的完整历史（最近 ${rounds} 轮），回答必须承接上文：用户说「刚才 / 上面 / 再改一下 / 继续 / 按之前那个 / 还是这个」时，直接基于历史里已经给过的内容修改或延续，不要重新开场、不要重复询问已提供的信息、不要擅自改变前面已经约定的口径与格式。${assistantCtx?.summary ? `\n${assistantCtx.summary}` : ''}`;
      }
      // 统一知识库（v2.8.61「按用户提示读取调用」）：管理员在「系统设置 → AI 知识库」
      // 绑定的门店飞书子表（可多选），覆盖 AI 助手(scene=assistant) 与自媒体 AI(scene=social)
      // 下的所有 Agent；各 Skill / 弹窗助手共用这一份，不用逐个配。
      // 拿本轮最后一条用户消息当检索词，只注入命中的片段；前端开关可传 useKnowledge=false 关掉。
      // 读飞书最多等 8 秒，失败静默降级，不影响生成。
      let knowledge: any = { tables: [], hitTables: [], rows: 0, total: 0, matched: 0, chars: 0, enabled: false };
      const kbEnabled = body.useKnowledge !== false && (body.scene === 'assistant' || body.scene === 'social');
      if (kbEnabled) {
        knowledge.enabled = true;
        const query = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
        let timer: any = null;
        try {
          const empty = { text: '', tables: [], hitTables: [], rows: 0, total: 0, matched: 0, chars: 0, cached: false, error: '读取超时' };
          const kb: any = await Promise.race([
            this.knowledge.context(query),
            new Promise<any>((resolve) => { timer = setTimeout(() => resolve(empty), 8000); }),
          ]).finally(() => { if (timer) clearTimeout(timer); });
          knowledge = {
            ...knowledge,
            tables: kb.tables || [], hitTables: kb.hitTables || [], rows: kb.rows || 0,
            total: kb.total || 0, matched: kb.matched || 0, chars: kb.chars || 0,
            cached: !!kb.cached, error: kb.error,
          };
          if (kb.text) {
            systemText += `\n\n【企业知识库 · 按本轮提问检索命中（管理员统一绑定，只读参考）】来源子表：${(kb.hitTables || []).join('、') || '—'}；本轮命中 ${kb.matched || 0} 条（候选共 ${kb.total || 0} 条）。回答涉及项目、价格、功效、话术、FAQ、品牌资料时，优先依据下面这些与用户提问相关的资料并说明依据；资料里没有的内容不要编造，可明确说明「知识库中暂无该资料」。没命中时只把下面少量概览当作线索，不要当作答案依据。\n${kb.text}`;
          }
        } catch { /* 知识库不可用不影响正常生成 */ }
      }
      // 生图/生视频的系统级要求：默认要求上游 watermark=false（无水印）+ markdown 链接回贴。
      // 只覆盖会生成媒体的 assistant / social 场景，失败不影响正常对话。
      if (body.scene === 'assistant' || body.scene === 'social') {
        try { systemText += await this.media.mediaHint(); } catch { /* 配置读取失败不注入 */ }
      }
      let res: any = null;
      let errText = '';
      let degraded = false;
      // 网络抖动 / 5xx 自动重试一次；有图重试仍保留图片不降级，软超时不重试。
      const attempts = 2;
      for (let attempt = 0; attempt < attempts; attempt++) {
        degraded = attempt === 1 && !hasImages;
        try {
          res = await fetch(url, {
            method: 'POST',
            // 显式要求网关回明文：Aiporto 部分模型会返回 zstd 字节却不声明编码，
            // 从源头禁压缩可绕开；网关若无视此头，readAiText 仍能按魔数解压。
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
            body: JSON.stringify({
              model,
              stream: true,
              messages: hasImages
                ? buildVisionMessages(systemText, messages, images, false)
                : buildChatMessages(systemText, messages, degraded),
              ...(degraded ? { max_tokens: 2048 } : {}),
            }),
            signal: soft.signal,
          } as any);
        } catch (netErr: any) {
          // 上游网关偶发瞬时 fetch failed：第一次自动重试；软超时不重试。
          if (attempt === 0 && !isAiTimeout(netErr)) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          throw netErr;
        }
        chatTrace.push(`${model} / 流式${degraded ? '兼容模式' : ''}：HTTP ${res.status}`);
        if (res.ok || res.status < 500 || res.status > 504) break;
        errText = await readAiText(res).catch(() => '');
        if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
      }
      if (!res.ok) {
        const err = errText || await readAiText(res).catch(() => '');
        const upstream = (res.status >= 500 && res.status <= 504) || /upstream unavailable|bad gateway/i.test(err);
        let hint = '';
        // 429 每日额度耗尽：不是系统故障，是供应商账号今天的调用额度用完了。给出明确的恢复路径。
        if (res.status === 429 || /quota|daily_credits|insufficient.*(credit|quota)|rate.?limit|额度|超限/i.test(err)) {
          hint = '；【今日额度已用完】服务商返回 429 / daily_credits，表示这个 Key 当天的调用额度已耗尽（不是系统故障，也不是 Key 填错）。可这样恢复：①等次日额度自动重置后再用；②到 ' + keyConsoleUrl(url) + ' 查看剩余额度/升级套餐；③在「AI 模型与密钥」换一个还有额度的模型或 Key。你已保存的会话和数据不受影响';
        }
        // 401 最常见是「切换供应商后 Key 没换」：Aiporto 的 sk-wb- 拿去问 DeepSeek 必被拒。
        else if (res.status === 401 || /authentication|invalid.*key|unauthorized/i.test(err)) {
          const looksAiportoKey = /^sk-wb-/i.test(apiKey);
          if (/aiporto\.net/i.test(url) && !looksAiportoKey) {
            hint = '；当前保存的 Key 不是 Aiporto 格式（sk-wb- 开头），请到 https://www.aiporto.net/keys 「API Key 页」领取或轮换 Key 并填入保存（明文只显示一次）';
          } else if (!/aiporto\.net/i.test(url) && looksAiportoKey) {
            hint = '；当前保存的 Key 是 Aiporto 格式（sk-wb- 开头），不能用于当前供应商。切换供应商后必须在「全局 API Key」框填入对应厂家的 Key 再保存——Key 框留空会沿用旧 Key';
          } else if (/\/api\/plan\//i.test(url) && !/^ak-/i.test(apiKey)) {
            hint = '；方舟 Agent Plan 必须用订阅页的「专属 API Key」（ak- 开头），不能用普通方舟 API Key。到 https://ark.volcengine.com/region:cn-beijing/subscription/agent-plan 领取后重新填入。若已用 ak- Key，请检查套餐是否生效、模型名是否为本套餐支持（如 doubao-seed-2.1-pro）';
          } else if (cfg.scope === 'user') {
            hint = '；当前用的是「个人自带 Key」（优先级高于全局）：它无效会顶住全局配置。到「AI 模型与密钥 → 个人自带密钥」点「清空个人 Key」改用全局，或填入正确的新 Key';
          } else {
            hint = `；当前生效的这把 Key 本身无效/已过期/余额不足，请到 ${keyConsoleUrl(url)} 重新生成一把新 Key，填入「全局 API Key」保存后重试`;
          }
        } else if (hasImages && (res.status === 400 || res.status === 422 || /image|vision|multimodal|不支持.*图|does not support/i.test(err))) {
          hint = `；图片发送失败：当前模型「${model}」可能不支持图片识别（纯文本模型会拒绝 image_url）。请到「AI 模型与密钥」把生效模型改为支持视觉的模型（如 deepseek-flash / gpt-4o / qwen-vl-plus 等，以供应商实际支持为准），保存后再试。原始错误：${err.slice(0, 160)}`;
        } else if (/aiporto\.net/i.test(url)) {
          if (res.status === 404 || /not found|no route/i.test(err)) {
            hint = '；Aiporto 报 no route for model 说明这个模型名未配置或厂商密钥未就绪：到 https://www.aiporto.net/workbench 模型配置页一键复制模型名，或点「拉取可用模型」重新选后保存；仍失败请点「接入指南」联系运营方核查';
          } else if (upstream) {
            hint = '；上游 502：网关没拿到上游的有效响应（通道不可达、长时间挂起或上游密钥失效），不是你的 Key 或模型名填错，系统已自动重试一次。请让 Aiporto 运营方更新网关到最新版（已内置非流式自动流式桥接）、检查 .env 是否残留 UPSTREAM_HEADER_TIMEOUT=15s 旧值，并用后台「测试连接」核查该模型通道的地址、密钥与配额；若返回 401 则是上游 Key 失效需更换';
          }
        }
        const keySrc = cfg.scope === 'user' ? '个人自带Key' : '全局Key';
        throw new Error(`HTTP ${res.status} ${err.slice(0, 200)}${hint}【请求地址 ${url}，模型 ${model}，生效密钥：${keySrc} ${maskSecret(apiKey)}】`);
      }
      const raw = await readAiText(res);
      const parsed = parseAiResponse(raw);
      if (!parsed.content) {
        const detail = looksLikeGarbage(raw)
          ? '网关返回的仍是二进制/乱码内容（系统已尝试 gzip/zstd/deflate/brotli 自动解压）'
          : `网关返回空内容（格式 ${parsed.format}）：${raw.slice(0, 120)}`;
        throw new Error(`${detail}【请求地址 ${url}，模型 ${model}】。该模型通道返回格式异常，请到「模型配置」页换一个通用对话模型名（如 deepseek-chat / ark-code-latest），或联系供应商核查该模型的响应格式`);
      }
      await this.audit.log('AI 内容生成', 'social', { userId: user.id, ip: req.ip });
      // 生图/生视频：上游 Agent 把结果写成 ![生成的图片](TOS临时签名URL)，24 小时就过期且跨域不能下载。
      // 这里统一解析、抓成服务器本地缓存，返回结构化 media 让所有对话框内联预览 + 无水印下载。
      // 缓存总预算 25 秒，超时不影响正文回复（后台仍会在落地，只是本次不带卡片）。
      const { text, links } = extractMediaLinks(parsed.content);
      let media: any[] = [];
      if (links.length) {
        let timer: any = null;
        try {
          media = await Promise.race([
            this.media.build(links),
            new Promise<any[]>((resolve) => { timer = setTimeout(() => resolve([]), 25000); }),
          ]);
        } finally { if (timer) clearTimeout(timer); }
      }
      // 链接没抓成功时退回原文，至少让用户还能看到并手动复制媒体链接，不静默丢内容。
      return { ok: true, content: links.length && !media.length ? parsed.content : text,
        model, degraded, format: parsed.format, skill: routedSkill, knowledge, media,
        contextRounds: assistantCtx?.rounds || 0, contextTruncated: !!assistantCtx?.truncated,
        skillLocked: routedSkill?.reason === '会话锁定' };
    } catch (e: any) {
      if (isAiTimeout(e)) throw new BadRequestException(`生成失败：${AI_TIMEOUT_HINT}\n\n${aiTimeoutDiagnosis({
        model, images: images.length, historyRounds: messages.length - 1, systemChars: systemText.length,
        waitedSeconds: Math.round((Date.now() - chatStartedAt) / 1000), trace: chatTrace,
      })}`);
      throw new BadRequestException(`生成失败：${e?.message || e}`);
    } finally {
      soft.clear();
    }
  }

  /** 拉取 OpenAI 兼容网关的可用模型名（Aiporto 的模型名通常与厂商官方名相同）。 */
  @Post('models')
  async models(@Req() req: Request, @Body() body: { which?: 'global' | 'personal'; apiKey?: string; baseUrl?: string }) {
    const user = (req as any).authUser as AuthUser;
    // 拉取全局模型列表需管理员权限；个人 Key 拉取只碰自己的 Key，任何成员可用
    if (body.which !== 'personal' && !user.isSuper && !(user.permissions?.system & PERM.EDIT)) {
      throw new BadRequestException('拉取公司全局模型需要管理员权限，请改用个人 Key 或联系管理员');
    }
    const all = await db.select().from(schema.aiConfigs);
    const cfg = body.which === 'personal'
      ? all.find((c) => c.scope === 'user' && c.scopeId === user.id)
      : (all.find((c) => c.scope === 'platform') || all.find((c) => c.isDefault));
    let apiKey = (body.apiKey || '').trim();
    if (!apiKey && cfg?.apiKeyEnc) { try { apiKey = decrypt(cfg.apiKeyEnc); } catch { /* 重新录入 */ } }
    if (!apiKey) throw new BadRequestException('请先保存 API Key 再拉取模型列表');
    const base = (body.baseUrl || '').trim() || (cfg?.baseUrl || '') || 'https://gw.aiporto.net/v1';
    const url = openAiUrl(base, '/models');
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
        signal: AbortSignal.timeout(15000),
      } as any);
      const text = await readAiText(res);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 200)}`);
      let data: any;
      try { data = JSON.parse(text); } catch { throw new Error(`网关返回的不是 JSON：${looksLikeGarbage(text) ? '压缩/二进制内容无法解析' : text.slice(0, 120)}`); }
      // 兼容 OpenAI 标准 {data:[{id}]} 与 Aiporto 控制台 {models:[{alias}]} 两种结构
      const items: any[] = Array.isArray(data) ? data
        : Array.isArray(data?.data) ? data.data
        : Array.isArray(data?.models) ? data.models
        : [];
      const models = items.map((m: any) => {
        if (typeof m === 'string') return m;
        return m?.id || m?.alias || m?.model || m?.name || '';
      }).filter((x: any) => typeof x === 'string' && x.trim());
      return {
        ok: true, models, url,
        hint: models.length ? '' : `网关已连通但未返回模型列表（返回字段：${Object.keys(data || {}).join(', ') || '空'}）。请确认已购买套餐、Key 有效；也可到 Aiporto「模型配置」页（https://www.aiporto.net/workbench）一键复制模型名。`,
      };
    } catch (e: any) {
      throw new BadRequestException(`拉取失败（${url}）：${e?.message || e}`);
    }
  }

  /** 测试连接：后端用已保存的 Key 调一次 OpenAI 兼容 chat 接口，不把 Key 返回前端。 */
  @Post('test')
  async test(@Req() req: Request, @Body() body: { which?: 'global' | 'personal' }) {
    const user = (req as any).authUser as AuthUser;
    const all = await db.select().from(schema.aiConfigs);
    const globalCfg = all.find((c) => c.scope === 'platform') || all.find((c) => c.isDefault);
    // 普通成员只能测试自己的 Key；测试全局需 system 编辑权限（仅回显脱敏结果，不泄露 Key 明文）
    if (body.which !== 'personal' && !user.isSuper && !(user.permissions?.system & PERM.EDIT)) {
      throw new BadRequestException('测试公司全局配置需要管理员权限，请改用「测试个人 Key」');
    }
    const cfg = body.which === 'personal'
      ? all.find((c) => c.scope === 'user' && c.scopeId === user.id)
      : globalCfg;
    if (!cfg?.apiKeyEnc) throw new BadRequestException('尚未配置 API Key，请先在上方保存 Key 后再测试');
    let apiKey: string;
    try { apiKey = decrypt(cfg.apiKeyEnc).trim(); } catch { throw new BadRequestException('密钥解密失败，请重新保存 Key'); }
    // 个人 Key 跟随全局的供应商地址与模型
    const routeCfg = (cfg.scope === 'user' && globalCfg) ? globalCfg : cfg;
    const url = openAiUrl(routeCfg.baseUrl || 'https://api.deepseek.com', '/chat/completions');
    const testModel = routeCfg.model || 'deepseek-chat';
    // 用真实中文对话测试，而不是 ping：ping 通但带 system 的文案请求 502 会让「测试通过」变成假象。
    const testSystem = '你是运营助手。请用中文输出一句简洁、专业、可直接使用的宣传语。';
    const testPrompt = '请写一句养生馆新店开业的宣传语。';
    const soft = aiSoftTimeout();
    try {
      let res: any = null;
      let errText = '';
      let degraded = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        degraded = attempt === 1;
        res = await fetch(url, {
          method: 'POST',
          // 显式要求网关回明文：Aiporto 部分模型会返回 zstd 字节却不声明编码，
          // 从源头禁压缩可绕开；网关若无视此头，readAiText 仍能按魔数解压。
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
          body: JSON.stringify({
            model: testModel,
            stream: true,
            messages: buildChatMessages(testSystem, [{ role: 'user', content: testPrompt }], degraded),
            ...(degraded ? { max_tokens: 64 } : {}),
          }),
          signal: soft.signal,
        } as any);
        if (res.ok || res.status < 500 || res.status > 504) break;
        errText = await readAiText(res).catch(() => '');
        if (attempt === 0) await new Promise((r) => setTimeout(r, 500));
      }
      if (!res.ok) {
        const err = errText || await readAiText(res).catch(() => '');
        const upstream = (res.status >= 500 && res.status <= 504) || /upstream unavailable|bad gateway/i.test(err);
        let hint = '';
        if (res.status === 401 || /authentication|invalid.*key|unauthorized/i.test(err)) {
          const looksAiportoKey = /^sk-wb-/i.test(apiKey);
          if (/aiporto\.net/i.test(url) && !looksAiportoKey) {
            hint = '；当前保存的 Key 不是 Aiporto 格式（sk-wb- 开头），请到 https://www.aiporto.net/keys 「API Key 页」领取或轮换 Key 并填入保存（明文只显示一次）';
          } else if (!/aiporto\.net/i.test(url) && looksAiportoKey) {
            hint = '；当前保存的 Key 是 Aiporto 格式（sk-wb- 开头），不能用于当前供应商。切换供应商后必须在「全局 API Key」框填入对应厂家的 Key 再保存——Key 框留空会沿用旧 Key';
          } else if (cfg.scope === 'user') {
            hint = '；当前用的是「个人自带 Key」（优先级高于全局）：它无效会顶住全局配置。到「AI 模型与密钥 → 个人自带密钥」点「清空个人 Key」改用全局，或填入正确的新 Key';
          } else {
            hint = `；当前生效的这把 Key 本身无效/已过期/余额不足，请到 ${keyConsoleUrl(url)} 重新生成一把新 Key，填入「全局 API Key」保存后重试`;
          }
        } else if (upstream) {
          hint = '；上游 502：网关没拿到上游的有效响应，不是地址或 Key 填错，系统已自动重试一次。请让 Aiporto 运营方更新网关到最新版并核查该模型通道的上游地址、密钥与配额；若返回 401 则是上游 Key 失效需更换';
        }
        const keySrc = cfg.scope === 'user' ? '个人自带Key' : '全局Key';
        throw new Error(`HTTP ${res.status} ${err.slice(0, 200)}${hint}【请求地址 ${url}，模型 ${testModel}，生效密钥：${keySrc} ${maskSecret(apiKey)}】`);
      }
      const raw = await readAiText(res);
      const parsed = parseAiResponse(raw);
      if (!parsed.content) {
        const detail = looksLikeGarbage(raw)
          ? '网关返回的仍是二进制/乱码内容（系统已尝试 gzip/zstd/deflate/brotli 自动解压）'
          : `网关返回空内容：${raw.slice(0, 120)}`;
        throw new Error(`${detail}【模型 ${testModel}】，该模型通道返回格式异常，请到「模型配置」页换一个通用对话模型名再试`);
      }
      // 仅作提示用，不拦截任何模型名：Aiporto 模型名按「模型配置」页原样填写即可。
      const codeLike = /code|coder|代码/i.test(testModel);
      const formatHint = parsed.format === 'text'
        ? '网关返回纯文本（非标准 JSON），系统已自动兼容，AI 助手可正常使用'
        : (degraded ? '已用兼容模式连通（该网关不接受 system role），AI 助手可正常使用' : '');
      return {
        ok: true, provider: cfg.provider, model: cfg.model, degraded, format: parsed.format,
        hint: codeLike
          ? '当前是代码模型名，写文案可能不稳定/效果差，建议换通用对话模型名'
          : formatHint,
      };
    } catch (e: any) {
      if (isAiTimeout(e)) throw new BadRequestException(`连接失败：${AI_TIMEOUT_HINT}`);
      throw new BadRequestException(`连接失败：${e?.message || e}`);
    } finally {
      soft.clear();
    }
  }
}
