/**
 * 素材生成工坊「Skill 管理」：安装 / 修改 / 卸载 / 设全局默认。
 *
 * 权限分层（用户已确认）：
 * - 复用 social 模块的 EDIT 位控制「能不能装自己的 Skill」；超管在 RolesGuard 天然放行。
 * - 全局 Skill 与「全局默认」只允许超管增删改；普通用户对全局 Skill 只读。
 * - 用户只能增删改自己安装的 Skill；归属校验在后端二次执行，不依赖前端隐藏按钮。
 * Skill 只是提示词文本，不执行任何脚本或插件。
 */
import {
  Controller, Get, Post, Patch, Delete, Param, Body, Req, BadRequestException, ForbiddenException,
} from '@nestjs/common';
import { Request } from 'express';
import { and, eq, or } from 'drizzle-orm';
import { db, schema } from '../../db';
import { newId } from '../../db/schema';
import { AuthUser } from '../../common/context';
import { PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { AuditService } from '../../common/audit.service';
import { ensureBuiltinSkills } from '../../common/agent-skill-presets';
import { getDefaultSkill } from '../../common/skill-presets';
import { decrypt } from '../../common/crypto';
import { openAiUrl } from '../../common/openai-url';
import { parseAiResponse, readAiText } from '../../common/openai-response';
import { pickSkillLocal } from '../../common/skill-router';

/** 对话式 Skill 指令允许的操作；任何其它 op 一律当作普通对话，不执行。 */
const SKILL_OPS = new Set(['install', 'update', 'enable', 'disable', 'remove']);
const OP_LABEL: Record<string, string> = {
  install: '安装', update: '修改', enable: '启用', disable: '停用', remove: '卸载',
};
/**
 * 「改规则」判定（v2.8.85 收紧，与前端 skill-command.ts 同口径）。
 *
 * v2.8.81 的旧版只要求「名词 + 动作」，把「暖宫项目流程已经更新，请再出一版」这种创作请求
 * 也当成规则更新，解析器判 none 后又被强行整句塞进 scene:assistant 提示词 —— 用户没提 skill，
 * 提示词却被污染，真正要的「再出一版」也没生成。现在的原则：
 *   没有明确说「写进 / 更新到 / 加进 skill（技能 / 提示词 / 规则库）」，就绝不落库。
 *  - assistant 等普通场景：必须点名 skill / 技能 / 提示词 + 写入类动作。
 *  - reconcile 场景：额外允许「以后…都要把…写进预约表」这类口语规则补充，但收紧领域名词。
 *  - 创作 / 询问 / 单纯陈述句式一律放行到正常对话；对账营业数据同样排除。
 */
const SKILL_NOUN = /(skill|技能|提示词)/i;
const WRITE_VERB = /(写进|写入|加进|加到|追加|更新到|存到|补到|记到|纳入|收录|放进|安装|新增|添加|修改|更新|改成|改为|重写|精简|压缩|删掉|删除|卸载|停用|启用|设为|调整为|调整|补充|加上|加一条)/;
const RULE_NOUN = /(规则|口径|标准)/;
const PERSIST = /(以后|今后|从今以后|下次|每次|一律|必须|记住|别再|不要再|都要|都按|统一按)/;
const ACTION = /(都|一律|必须|要|不要|别|改成|改为|加上|加一条|新增|删除|删掉|按|照|每次)/;
const RULE_DOMAIN = /(规则|口径|标准|skill|技能|提示词|台账|预约表|汇总|回写|核对|字段|列|赋值)/i;
const CONTENT_REQUEST = /(请再出|再出一版|再给|再写|帮我写|帮我出|帮我改|生成一|写一版|出一份|给一版|是什么|怎么回事|怎么|如何|吗[？?]?$|已经更新|已更新|更新了|看一下|查一下|告诉我|解释一下)/;
const RULE_DATA = /(总营业额|实操总金额|卡扣金额|耗卡|充值金额|到店人数|好评|美团|收款码|POS|pos机|现金收入)/;
export function looksLikeRuleCommand(text: string, sceneCode = ''): boolean {
  const t = String(text || '').trim();
  if (!t || t.length > 1200 || RULE_DATA.test(t) || CONTENT_REQUEST.test(t)) return false;
  if (SKILL_NOUN.test(t) && WRITE_VERB.test(t)) return true;
  if (sceneCode !== 'reconcile') return false;
  if (RULE_NOUN.test(t) && WRITE_VERB.test(t)) return true;
  return t.length <= 300 && PERSIST.test(t) && ACTION.test(t) && RULE_DOMAIN.test(t);
}
/** 解析结果里若混入整句原话或创作请求，拒绝落库（防止解析模型自己把内容请求写进提示词）。 */
const INJECTION_MARK = /【管理员追加规则】|请再出|再出一版|帮我写|帮我出|帮我改|生成一|写一版|出一份|给一版/;
export function isContentRequestInjection(cmd: any): boolean {
  const s = [cmd?.append, cmd?.content, ...(Array.isArray(cmd?.replace) ? cmd.replace.map((x: any) => x?.to) : [])]
    .filter(Boolean).join('\n');
  return INJECTION_MARK.test(String(s));
}

@Controller('api/agent-skills')
export class AgentSkillsController {
  constructor(private readonly audit: AuditService) {}

  private user(req: Request): AuthUser { return (req as any).authUser as AuthUser; }

  /** 归属校验：全局 Skill 仅超管可改；用户 Skill 仅本人（或超管）可改。 */
  private assertEditable(row: any, user: AuthUser) {
    if (row.scope === 'global') {
      if (!user.isSuper) throw new ForbiddenException('全局 Skill 由管理员设定，你不能修改或删除');
    } else if (row.ownerUserId !== user.id && !user.isSuper) {
      throw new ForbiddenException('只能修改自己安装的 Skill');
    }
  }

  private async rowOf(id: string) {
    const row = (await db.select().from(schema.agentSkills).where(eq(schema.agentSkills.id, id)).limit(1))[0];
    if (!row) throw new BadRequestException('Skill 不存在或已被卸载');
    return row;
  }

  /** 列表：全局 Skill + 自己安装的 Skill；首次打开时幂等补齐内置技能（老库升级平滑生效）。 */
  @Get()
  @RequirePerm('social', PERM.VIEW)
  async list(@Req() req: Request) {
    await ensureBuiltinSkills();
    const user = this.user(req);
    const rows = await db.select().from(schema.agentSkills).where(
      or(
        eq(schema.agentSkills.scope, 'global'),
        and(eq(schema.agentSkills.scope, 'user'), eq(schema.agentSkills.ownerUserId, user.id)),
      ),
    );
    // 全局在前、默认第一，其余按创建时间升序，保证前端下拉与列表顺序稳定
    rows.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'global' ? -1 : 1;
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.createdAt - b.createdAt;
    });
    const skills = rows.map((r) => ({
      id: r.id, scope: r.scope, code: r.code, name: r.name, description: r.description,
      content: r.content || '', isDefault: r.isDefault, enabled: r.enabled,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
      builtin: !!r.code,
      canEdit: !!user.isSuper || (r.scope === 'user' && r.ownerUserId === user.id),
    }));
    return {
      skills,
      canManageGlobal: !!user.isSuper,
      defaultId: rows.find((r) => r.scope === 'global' && r.isDefault)?.id || '',
    };
  }

  /** 安装：填名称 + 描述 + 提示词。scope=global 仅超管可用。 */
  @Post()
  @RequirePerm('social', PERM.EDIT)
  async install(@Req() req: Request, @Body() body: { name?: string; description?: string; content?: string; scope?: string }) {
    const user = this.user(req);
    const name = String(body.name || '').trim();
    const content = String(body.content || '').trim();
    if (!name) throw new BadRequestException('请填写 Skill 名称');
    if (!content) throw new BadRequestException('请填写 Skill 提示词内容');
    const wantGlobal = body.scope === 'global';
    if (wantGlobal && !user.isSuper) throw new ForbiddenException('只有管理员可以设定全局 Skill');
    const scope = wantGlobal ? 'global' : 'user';
    const id = newId('skl');
    const now = Date.now();
    await db.insert(schema.agentSkills).values({
      id, scope, code: '', ownerUserId: scope === 'user' ? user.id : '',
      name: name.slice(0, 64),
      description: String(body.description || '').trim().slice(0, 255),
      content: content.slice(0, 20000),
      isDefault: false, enabled: true, createdAt: now, updatedAt: now,
    });
    await this.audit.log(`安装${scope === 'global' ? '全局' : '个人'} Skill：${name.slice(0, 64)}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
    return { ok: true, id };
  }

  /** 修改（名称 / 描述 / 提示词 / 启停）。 */
  @Patch(':id')
  @RequirePerm('social', PERM.EDIT)
  async update(@Req() req: Request, @Param('id') id: string, @Body() body: { name?: string; description?: string; content?: string; enabled?: boolean }) {
    const user = this.user(req);
    const row = await this.rowOf(id);
    this.assertEditable(row, user);
    const patch: Record<string, any> = { updatedAt: Date.now() };
    if (body.name !== undefined) {
      const v = String(body.name).trim();
      if (!v) throw new BadRequestException('Skill 名称不能为空');
      patch.name = v.slice(0, 64);
    }
    if (body.description !== undefined) patch.description = String(body.description).trim().slice(0, 255);
    if (body.content !== undefined) {
      const v = String(body.content).trim();
      if (!v) throw new BadRequestException('Skill 提示词内容不能为空');
      patch.content = v.slice(0, 20000);
    }
    if (body.enabled !== undefined) patch.enabled = !!body.enabled;
    await db.update(schema.agentSkills).set(patch).where(eq(schema.agentSkills.id, id));
    await this.audit.log(`修改 Skill：${row.name}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
    return { ok: true, id };
  }

  /** 卸载：内置全局技能不允许删除（可停用/编辑），避免下次打开又被补齐。 */
  @Delete(':id')
  @RequirePerm('social', PERM.EDIT)
  async remove(@Req() req: Request, @Param('id') id: string) {
    const user = this.user(req);
    const row = await this.rowOf(id);
    this.assertEditable(row, user);
    if (row.code) throw new BadRequestException('内置 Skill 不能卸载，可编辑内容或停用');
    await db.delete(schema.agentSkills).where(eq(schema.agentSkills.id, id));
    await this.audit.log(`卸载 Skill：${row.name}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
    return { ok: true, id };
  }

  /** 设定 / 取消全局默认：仅超管，目标必须是全局 Skill；全局默认同时只能有一个。 */
  @Post('default')
  @RequirePerm('social', PERM.EDIT)
  async setDefault(@Req() req: Request, @Body() body: { id?: string }) {
    const user = this.user(req);
    if (!user.isSuper) throw new ForbiddenException('只有管理员可以设定全局默认 Skill');
    const id = String(body.id || '').trim();
    if (id) {
      const row = await this.rowOf(id);
      if (row.scope !== 'global') throw new BadRequestException('只能把全局 Skill 设为默认');
      if (!row.enabled) throw new BadRequestException('请先启用该 Skill 再设为默认');
    }
    const now = Date.now();
    await db.update(schema.agentSkills).set({ isDefault: false, updatedAt: now })
      .where(eq(schema.agentSkills.scope, 'global'));
    if (id) {
      await db.update(schema.agentSkills).set({ isDefault: true, updatedAt: now })
        .where(eq(schema.agentSkills.id, id));
    }
    await this.audit.log(id ? '设定全局默认 Skill' : '取消全局默认 Skill', 'social', { userId: user.id, ip: req.ip, targetId: id || undefined });
    return { ok: true, defaultId: id };
  }

  /** 取该用户可见的原始行（全局 + 自己安装的），含 content / code / ownerUserId 用于归属校验。 */
  private async visibleRows(user: AuthUser) {
    await ensureBuiltinSkills();
    return db.select().from(schema.agentSkills).where(
      or(
        eq(schema.agentSkills.scope, 'global'),
        and(eq(schema.agentSkills.scope, 'user'), eq(schema.agentSkills.ownerUserId, user.id)),
      ),
    );
  }

  /** 按解析结果编辑一段提示词文本：优先精确替换 / 追加，只有明确重写才整体替换，并防丢规则。 */
  private applyContentEdit(current: string, cmd: any, label: string): { content: string; how: string } {
    let content = current || '';
    const reps = Array.isArray(cmd.replace) ? cmd.replace : [];
    let how = '';
    if (reps.length) {
      let n = 0;
      for (const r of reps) {
        const from = String(r?.from ?? ''); const to = String(r?.to ?? '');
        if (!from || !content.includes(from)) throw new BadRequestException(`要改的片段在「${label}」原文中没找到：${from.slice(0, 40)}。请说得更具体一点`);
        content = content.split(from).join(to); n++;
      }
      how = `替换 ${n} 处`;
    } else if (String(cmd.append || '').trim()) {
      const base = content.trimEnd();
      content = base ? base + '\n\n' + String(cmd.append).trim() : String(cmd.append).trim();
      how = '追加 1 段规则';
    } else if (String(cmd.content || '').trim()) {
      const nc = String(cmd.content).trim();
      if (nc.length < (current || '').length * 0.5) throw new BadRequestException('整体重写后提示词不足原文一半，疑似丢规则；请改用「把 X 改成 Y」这种精确说法');
      content = nc; how = '整体重写';
    } else { how = '仅改名称/描述'; }
    return { content: content.slice(0, 20000), how };
  }

  /** 用系统全局模型把自然语言指令解析成结构化操作；Skill 只是提示词文本，不执行任何脚本。 */
  private async parseCommand(text: string, rows: any[], scenes: { code: string; name: string; prompt: string }[], sceneCode = ''): Promise<any> {
    const all = await db.select().from(schema.aiConfigs);
    const cfg = all.find((c) => c.scope === 'platform' && c.apiKeyEnc) || all.find((c) => c.isDefault && c.apiKeyEnc);
    if (!cfg?.apiKeyEnc) throw new BadRequestException('系统尚未配置全局 AI 模型，无法解析 Skill 指令');
    let apiKey: string;
    try { apiKey = decrypt(cfg.apiKeyEnc).trim(); } catch { throw new BadRequestException('密钥解密失败，请到「AI 模型与密钥」重新保存 Key'); }
    const url = openAiUrl(cfg.baseUrl || 'https://api.deepseek.com', '/chat/completions');
    const model = cfg.model || 'deepseek-chat';
    const list = [
      ...rows.map((r, i) => `${i + 1}. [${r.id}] ${r.name}（${r.scope === 'global' ? '全局' : '我的'}${r.code ? '·内置' : ''}${r.enabled ? '' : '·已停用'}）：${r.description || '（无描述）'}`),
      ...scenes.map((s) => `[scene:${s.code}] ${s.name}（场景系统提示词·仅管理员可改）：${String(s.prompt || '').slice(0, 40)}…`),
    ].join('\n');
    // 只把最可能被修改的那一个 Skill 的全文给解析模型，控制输入长度；其余只给名称+描述。
    const routable = rows.map((r) => ({
      id: r.id, name: r.name, description: r.description || '', content: r.content || '',
      scope: r.scope, isDefault: r.isDefault, enabled: r.enabled,
    }));
    const local = pickSkillLocal(text, routable);
    // 只有本地路由「有信心」时才把某个素材 Skill 的原文当目标；否则交给模型按清单与场景原文自己选，
    // 避免用户说「改对账规则」却把某个素材 Skill 的全文塞进来、误导目标。
    const target = local.confident && local.skill ? rows.find((r) => r.id === local.skill?.id) : null;
    const currentScene = sceneCode ? scenes.find((s) => s.code === sceneCode) : undefined;
    const original = [
      target ? `【Skill 原文】${target.name}\n${String(target.content || '').slice(0, 20000)}` : '',
      // 当前对话场景的提示词给全文（对账 Skill 线上约 1.3 万字，旧版截 12000 会把尾部规则切掉，
      // 模型按尾部片段做 replace 必然「找不到片段」）；其它场景只列名字，避免多个场景全文一起塞爆上下文。
      currentScene?.prompt ? `【场景提示词原文·当前对话场景】${currentScene.name} [scene:${currentScene.code}]\n${String(currentScene.prompt).slice(0, 20000)}` : '',
    ].filter(Boolean).join('\n\n') || '（本次未定位到要修改的现有 Skill）';
    const otherScenes = scenes.filter((s) => s.prompt && s.code !== sceneCode)
      .map((s) => `[scene:${s.code}] ${s.name}：${String(s.prompt).slice(0, 60).replace(/\s+/g, ' ')}…`).join('\n');
    // v2.8.85：口语规则补充的例外只对「对账 Agent」场景开放；AI 助手等普通聊天场景必须点名 skill，
    // 否则「流程已经更新，请再出一版」这类创作请求会被误判成改提示词。
    const sceneRules = sceneCode === 'reconcile'
      ? `1.5 例外（仅对账 Agent 场景）：用户的话即使没出现 skill/技能/提示词，只要是在要求以后长期按某种方式做（如「以后…都…」「记住：…」「不要再…」「把…改成…」「新增一条规则…」），也视为修改本场景提示词：targetId="scene:${sceneCode}"、op="update"。口语规则补充优先用 append 在末尾追加一段整理好的中文条款，或用 replace 精确替换原文片段；不要判成 none。
1.6 若用户明确说「把…规则/口径更新（加入/写进/记到/补到）skill / 技能 / 提示词里」或「以后按…做」，一律视为修改本场景提示词：op="update"、targetId="scene:${sceneCode}"，并把要长期生效的规则整理成一条明确可执行的中文条款放进 append（不允许 append 留空、不允许用 content 整体重写、不允许把用户整句原话原样塞进 append），reason 写清改了什么。`
      : `1.5 当前场景是普通助手对话（不是对账 Agent）：只有用户明确说「写进 / 更新到 / 加进 / 追加到 skill / 技能 / 提示词 / 规则库」才算管理指令。像「暖宫项目流程已经更新，请再出一版」「帮我写一条小红书笔记」「帮我改一下文案」「这个规则是什么意思」「以后每周都发周报」都是普通创作 / 问答 / 闲聊，一律 op=none，绝不能判成修改场景提示词。`;
    const system = `你是「Skill 指令解析器」。用户会在对话里用自然语言要求安装、修改、启停或卸载 Skill（Skill 只是一段提示词文本，不是插件或脚本）。
现有 Skill 清单：
${list}
${currentScene ? `\n当前对话场景：${currentScene.name}（scene:${currentScene.code}）。用户就是在这个场景的对话框里说的；若是在补充或修改本场景的识别、核对、写入规则，targetId 填 "scene:${currentScene.code}"、op 填 "update"。\n` : ''}${otherScenes ? `其它场景提示词（仅列名，如需修改也可作目标）：\n${otherScenes}\n` : ''}
<候选Skill原文>
${original}
</候选Skill原文>

只输出一个 JSON 对象，不要代码块、不要解释，字段：
{"op":"install|update|enable|disable|remove|none","targetId":"","name":"","description":"","scope":"user|global","append":"","replace":[{"from":"","to":""}],"content":"","reason":""}
规则：
1. op=none 表示这不是 Skill 管理指令（普通创作/问答/闲聊），其余字段全部留空。判断要保守：只有明确提到安装/新增/修改/更新/停用/启用/卸载/删除某个 Skill 或「提示词」，或明确要求把规则写进 skill，才算管理指令。「已经更新」「请再出一版」「帮我写」等创作请求一律 none。
${sceneRules}
2. op 非 install/none 时 targetId 必须是清单里存在的 id，也可以是 scene:xxx 形式的场景系统提示词（仅管理员可改，且只允许 op=update）；也可用名称匹配后填对应 id。找不到目标就 op=none 并在 reason 说明。
3. op=update 修改提示词时优先用 replace（from 必须是候选原文里逐字存在的片段，to 是改后的文字）或 append（在末尾追加一段规则）；只有用户明确要求「重写/整体替换/精简/压缩」才用 content 返回完整新文本，且必须保留与本次改动无关的全部原文规则。
4. op=install 时 name 必填，content 是一段完整提示词（角色设定 + 输出结构 + 约束），description 一句话说明做什么；scope 默认 user，只有用户明确说「全局/全公司」且是管理员才填 global。可以安装多个 Skill，每次指令安装一个。
5. 一次只处理一个 Skill。禁止编造清单里没有的 id，禁止输出与指令无关的内容。`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
      body: JSON.stringify({
        model, stream: false, temperature: 0, max_tokens: 4096,
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }],
      }),
      signal: AbortSignal.timeout(30000),
    } as any);
    if (!res.ok) throw new BadRequestException(`指令解析失败(${res.status})`);
    const content = parseAiResponse(await readAiText(res)).content || '';
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) return { op: 'none' };
    try { return JSON.parse(m[0]); } catch { return { op: 'none' }; }
  }

  /**
   * 对话式 Skill 指令：用户下自然语言指令，Agent 直接修改/更新/安装自己的 Skill。
   * 模型只负责「解析意图」，归属校验与落库全部由后端执行；handled=false 表示按普通对话继续。
   */
  @Post('command')
  @RequirePerm('social', PERM.EDIT)
  async command(@Req() req: Request, @Body() body: { text?: string; scene?: string }) {
    const user = this.user(req);
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) return { ok: true, handled: false };
    // 当前对话场景（对账页传 reconcile、AI 助手传 assistant）：用于把口语化规则补充落到本场景提示词。
    const sceneCode = String(body.scene || '').trim();
    const rows = await this.visibleRows(user);
    // 「AI 模型与密钥 → Agent Skill 提示词」那套场景系统提示词也纳入可选目标（仅管理员可改）。
    const sceneRows = await db.select().from(schema.aiScenes);
    const scenes = sceneRows
      .map((s: any) => {
        const code = String(s.sceneCode || '');
        // 场景从未保存过提示词时用内置默认兜底：否则「改对账规则」会找不到 scene:reconcile，
        // 改完写回库即成为该场景的自定义提示词。
        const prompt = String(s.systemPrompt || '') || getDefaultSkill(code);
        return { code, name: String(s.name || code || ''), prompt };
      })
      // 当前对话场景即使从没保存过提示词也要留在目标清单里，否则「把规则更新到助手 skill」
      // 会因目标不存在而失败；此时 append 就是该场景的第一段自定义提示词。
      .filter((s) => !!s.code && (!!s.prompt || s.code === sceneCode));
    const looksRule = sceneCode && looksLikeRuleCommand(text, sceneCode);
    let cmd: any;
    try { cmd = await this.parseCommand(text, rows, scenes, sceneCode); }
    catch (e: any) {
      // 解析模型不可用：绝不把用户原话整句塞进提示词（v2.8.85）。
      // 明显是改规则意图时返回可见提示，让前端明确告知「没写进去」，而不是静默降级或污染提示词。
      if (looksRule) return { ok: true, handled: false, reason: `指令解析失败（${e?.message || '模型不可用'}），本次没有写入 Skill 提示词。请稍后重试或到「AI 模型与密钥 → Agent Skill 提示词」手动修改。` };
      throw new BadRequestException(e?.message || 'Skill 指令解析失败');
    }
    let op = String(cmd?.op || 'none');
    if (op === 'none' || !SKILL_OPS.has(op)) {
      // 解析器判 none 时不再强制落库；明显改规则意图就给一条明确的「未写入」原因，
      // 前端据此显示 ⚠️ 提示（不会静默当普通对话），普通输入则正常放行。
      const reason = looksRule
        ? '未识别出要长期写入的规则，本次没有改动 Skill 提示词。请说明确一些，例如「把……规则写进对账 skill 里」；若这其实是普通内容请求，直接再发一次即可。'
        : String(cmd?.reason || '');
      return { ok: true, handled: false, reason };
    }
    // 落库前守卫：解析模型把创作请求/整句原话塞进 append/content 时，拒绝写入并给出可见原因。
    if (isContentRequestInjection(cmd)) {
      return { ok: true, handled: false, reason: '识别到这次指令像普通内容请求而不是规则条款，为避免污染提示词，本次没有写入。请明确说「把……规则写进 skill 里」。' };
    }

    const now = Date.now();
    let target: any = null;
    let sceneTarget: { code: string; name: string; prompt: string } | null = null;
    if (op !== 'install') {
      const tid = String(cmd.targetId || '').trim();
      if (tid.startsWith('scene:')) {
        sceneTarget = scenes.find((s) => s.code === tid.slice(6)) || null;
        if (!sceneTarget) throw new BadRequestException(`找不到场景系统提示词：${tid}`);
        if (!user.isSuper) throw new ForbiddenException('场景系统提示词只有管理员可以通过指令修改');
        if (op !== 'update') throw new BadRequestException('场景系统提示词只支持修改内容，不能启停或卸载');
      } else {
        target = rows.find((r) => r.id === tid) || null;
        if (!target) {
          const nm = String(cmd.name || '').trim();
          if (nm) target = rows.find((r) => r.name === nm) || rows.find((r) => r.name.includes(nm)) || null;
        }
        if (!target) throw new BadRequestException(`找不到要${OP_LABEL[op]}的 Skill：${tid || cmd.name || '（未指定）'}。可先说「装一个叫…的 Skill」`);
        this.assertEditable(target, user);
      }
    }

    let message = ''; let resultSkill: any = null;
    if (op === 'install') {
      const name = String(cmd.name || '').trim().slice(0, 64);
      const content = String(cmd.content || '').trim().slice(0, 20000);
      if (!name || !content) throw new BadRequestException('安装 Skill 需要名称与完整提示词，请把要求说清楚');
      if (rows.some((r) => r.name === name)) throw new BadRequestException(`已存在同名 Skill「${name}」，请改说「更新 ${name} 的提示词…」`);
      const wantGlobal = cmd.scope === 'global';
      if (wantGlobal && !user.isSuper) throw new ForbiddenException('只有管理员可以设定全局 Skill');
      const scope = wantGlobal ? 'global' : 'user';
      const id = newId('skl');
      await db.insert(schema.agentSkills).values({
        id, scope, code: '', ownerUserId: scope === 'user' ? user.id : '',
        name, description: String(cmd.description || '').trim().slice(0, 255), content,
        isDefault: false, enabled: true, createdAt: now, updatedAt: now,
      });
      await this.audit.log(`对话指令安装${scope === 'global' ? '全局' : '个人'} Skill：${name}`, 'social', { userId: user.id, ip: req.ip, targetId: id });
      message = `已安装 Skill「${name}」（${scope === 'global' ? '全公司可用' : '我的'}，提示词 ${content.length} 字）。可以继续安装更多 Skill，或直接说需求，系统会自动选用。`;
      resultSkill = { id, name, scope, enabled: true };
    } else if (op === 'update' && sceneTarget) {
      const edited = this.applyContentEdit(sceneTarget.prompt, cmd, sceneTarget.name);
      await db.update(schema.aiScenes).set({ systemPrompt: edited.content })
        .where(eq(schema.aiScenes.sceneCode, sceneTarget.code));
      await this.audit.log(`对话指令修改场景提示词：${sceneTarget.name}（${edited.how}）`, 'system', { userId: user.id, ip: req.ip, targetId: sceneTarget.code });
      message = `已把规则写入「${sceneTarget.name}」场景系统提示词：${edited.how}，现 ${edited.content.length} 字。后台「AI 模型与密钥 → Agent Skill 提示词」是同一份内容（打开页面或点「刷新提示词」即可看到、可直接复制），下次对话立即生效。`;
      resultSkill = { id: `scene:${sceneTarget.code}`, name: sceneTarget.name, scope: 'global', enabled: true, promptChars: edited.content.length };
    } else if (op === 'update') {
      const edited = this.applyContentEdit(target.content || '', cmd, target.name);
      const content = edited.content;
      const patch: Record<string, any> = { content, updatedAt: now };
      if (String(cmd.name || '').trim()) patch.name = String(cmd.name).trim().slice(0, 64);
      if (cmd.description !== undefined && cmd.description !== null && String(cmd.description).trim()) patch.description = String(cmd.description).trim().slice(0, 255);
      await db.update(schema.agentSkills).set(patch).where(eq(schema.agentSkills.id, target.id));
      await this.audit.log(`对话指令修改 Skill：${target.name}（${edited.how}）`, 'social', { userId: user.id, ip: req.ip, targetId: target.id });
      message = `已更新 Skill「${patch.name || target.name}」：${edited.how}，现 ${content.length} 字。下次对话立即生效，不需要重启或升级。`;
      resultSkill = { id: target.id, name: patch.name || target.name, scope: target.scope, enabled: target.enabled };
    } else if (op === 'enable' || op === 'disable') {
      await db.update(schema.agentSkills).set({ enabled: op === 'enable', updatedAt: now }).where(eq(schema.agentSkills.id, target.id));
      await this.audit.log(`对话指令${OP_LABEL[op]} Skill：${target.name}`, 'social', { userId: user.id, ip: req.ip, targetId: target.id });
      message = `已${OP_LABEL[op]} Skill「${target.name}」。${op === 'disable' ? '停用后自动路由不会再选它；' : ''}立即生效。`;
      resultSkill = { id: target.id, name: target.name, scope: target.scope, enabled: op === 'enable' };
    } else { // remove
      if (target.code) throw new BadRequestException('内置 Skill 不能卸载，可停用或改写内容');
      await db.delete(schema.agentSkills).where(eq(schema.agentSkills.id, target.id));
      await this.audit.log(`对话指令卸载 Skill：${target.name}`, 'social', { userId: user.id, ip: req.ip, targetId: target.id });
      message = `已卸载 Skill「${target.name}」。已生成的素材与历史会话不受影响。`;
      resultSkill = { id: target.id, name: target.name, scope: target.scope, enabled: false };
    }
    return { ok: true, handled: true, op, message, skill: resultSkill };
  }
}
