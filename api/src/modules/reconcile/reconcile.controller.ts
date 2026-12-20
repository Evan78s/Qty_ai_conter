import * as fs from 'fs';
import * as path from 'path';
import {
  Controller, Get, Post, Body, Query, Req, UseGuards, BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { eq, and } from 'drizzle-orm';
import { db, schema } from '../../db';
import { AuthGuard } from '../../common/guards/auth.guard';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { PERM } from '../../common/constants';
import { AuthUser } from '../../common/context';
import { resolveStoreIds } from '../../common/scoped-repo';
import { FeishuService } from '../../common/feishu.service';
import { normalizeFeishuFields } from '../../common/feishu-fields';
import { decrypt } from '../../common/crypto';
import { newId } from '../../db/schema';
import { AuditService } from '../../common/audit.service';
import { getDefaultSkill } from '../../common/skill-presets';
import { openAiUrl, keyConsoleUrl } from '../../common/openai-url';
import { parseAiResponse, buildChatMessages, buildVisionMessages, readAiText, looksLikeGarbage, aiSoftTimeout, isAiTimeout, isNoRouteModelError, AI_TIMEOUT_HINT, aiTimeoutDiagnosis } from '../../common/openai-response';

const DEFAULT_SKILL = getDefaultSkill('reconcile');

/** AI 常用简称 → 真实列候选，写入前把字段对齐到各目标表的真实列（各表列名可能不同）。 */
const FIELD_ALIASES: Record<string, string[]> = {
  日期: ['日期', 'date', '对账日期', '对账日', '业务日期', '开始日期'],
  门店: ['门店', '门店名称', '店铺', '店名', 'store'],
  总营业额: ['总营业额', '营业额', '营收', '营业额合计', 'revenue'],
  耗卡: ['耗卡', '耗卡金额', '卡扣', '卡扣金额', '卡扣合计', '耗卡合计'],
  充值: ['充值', '充值金额', '充值合计', '充值收入'],
  核对结果: ['核对结果', '结果', '核对状态', '对账结果'],
  备注: ['备注', '说明', 'remark', 'note'],
};

/** 从字段里取业务日期（YYYY-MM-DD），支持中文/斜杠/时间戳。 */
function extractDate(fields: Record<string, any>): string {
  if (!fields) return '';
  let raw: any = '';
  for (const a of (FIELD_ALIASES['日期'] || [])) {
    if (fields[a] !== undefined && fields[a] !== null && fields[a] !== '') { raw = fields[a]; break; }
  }
  if (!raw) {
    for (const v of Object.values(fields)) {
      if (typeof v === 'string' && /(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/.test(v)) { raw = v; break; }
    }
  }
  const s = String(raw || '').trim();
  if (!s || s === '未提供' || s === '未知') return '';
  const m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}

/** 对账：读取/写入飞书「门店每日台账」，并提供调用管理员配置 Skill 的 Agent 对话。 */
@Controller('api/reconcile')
@UseGuards(AuthGuard)
export class ReconcileController {
  constructor(private readonly feishu: FeishuService, private readonly audit: AuditService) {}

  private async binding(storeId?: string) {
    const sid = !storeId || storeId === 'all' ? '' : String(storeId);
    const rows = await db.select().from(schema.storeFeishuBindings);
    if (sid) {
      const hit = rows.find((r) => r.storeId === sid);
      if (!hit) throw new BadRequestException('当前门店尚未绑定飞书多维表格，请先在「系统设置 → 门店表格绑定」中添加');
      return hit;
    }
    const hit = rows.find((r) => r.status === 'active');
    if (!hit) throw new BadRequestException('尚未绑定任何飞书多维表格，请先在「系统设置 → 门店表格绑定」中添加');
    return hit;
  }

  /** 列出该门店多维表格的子表，供后台选择「门店每日台账」。 */
  @Get('tables')
  @RequirePerm('reconcile', PERM.VIEW)
  async tables(@Query('storeId') storeId?: string) {
    const binding = await this.binding(storeId);
    const tables = await this.feishu.listTables(binding);
    const ids = (() => { try { return JSON.parse(binding.tableIds || '{}'); } catch { return {}; } })();
    return {
      ok: true,
      appToken: binding.appToken,
      suggestedId: ids.ledger || tables.find((t) => t.name.includes('门店每日台账'))?.tableId || '',
      tables,
    };
  }

  /** 读取「门店每日台账」内容。 */
  @Get('remote')
  @RequirePerm('reconcile', PERM.VIEW)
  async remote(@Query('storeId') storeId?: string) {
    const binding = await this.binding(storeId);
    const tableId = await this.feishu.resolveLedgerTable(binding);
    const items = await this.feishu.listRecords(binding, tableId);
    return {
      ok: true,
      appToken: binding.appToken,
      tableId,
      // 保留飞书记录的写入/修改时间（毫秒戳）：前端据此把 Agent 刚写入/覆盖的记录置顶。
      // 飞书 list records 返回字符串毫秒戳，统一转成数字，缺失置 0。
      records: items.map((r: any) => ({
        recordId: r.record_id,
        fields: r.fields || {},
        createdTime: Number(r.created_time || 0) || 0,
        modifiedTime: Number(r.last_modified_time || 0) || 0,
      })),
    };
  }

  /** Agent 对话：使用管理员在「AI 模型与密钥 → 场景」里配置的「对账核对」Skill 提示词。 */
  @Post('agent')
  @RequirePerm('reconcile', PERM.EDIT)
  async agent(@Req() req: Request, @Body() body: {
    storeId?: string; messages?: { role: 'user' | 'assistant'; content: string }[]; text?: string; images?: string[];
  }) {
    const user = (req as any).authUser as AuthUser;
    // 历史瘦身：对账多为单轮任务，追问也只需最近几轮上下文。
    // 旧实现带最近 20 轮、每条 8000 字，Agent 自身的长回复又被带回上下文，
    // 越聊越慢、滚到软超时；收紧到 6 轮 / 2000 字，显著降低输入 token 与推理耗时。
    const history = (body.messages || []).slice(-6)
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
    const text = (body.text || '').trim();
    // 图片：仅接受 data:image/* base64，最多 9 张、单张 <= 6MB，防止超大请求/误传文件
    const images = (Array.isArray(body.images) ? body.images : [])
      .filter((u: any) => typeof u === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(u))
      .filter((u: string) => u.length <= 6 * 1024 * 1024 * 1.4)
      .slice(0, 9);
    if (!history.length && !text && !images.length) throw new BadRequestException('请粘贴对账文本、输入问题或上传图片');

    // 管理员统一配置的 Skill：场景 reconcile 的 system_prompt，未配置则用内置默认。
    const [scene] = await db.select().from(schema.aiScenes).where(eq(schema.aiScenes.sceneCode, 'reconcile')).limit(1);
    let system = (scene as any)?.systemPrompt || DEFAULT_SKILL;

    // 读取台账真实列名，作为「标准输出格式」的硬约束追加到提示词末尾。
    // 用户后台 Skill 常只列了「耗卡/充值」等简称，与台账真实列（卡扣金额/充值金额…）对不上，
    // 导致 createRecord 过滤掉不匹配字段 → 写入不完整。这里把真实列名强塞给 AI，并随响应
    // 返回给前端做别名映射。失败时降级：仅用后台 Skill，不阻断对话。
    let ledgerFields: string[] = [];
    try {
      const binding = await this.binding(body.storeId);
      // 对账可能写入多张目标表：合并所有目标表的可写列并去重，让 AI 一次输出覆盖全部表。
      const targetIds = await this.feishu.reconcileTargetTables(binding);
      const allTypes: Record<string, number> = {};
      for (const tid of targetIds) {
        try { Object.assign(allTypes, await this.feishu.listFieldTypes(binding, tid)); } catch { /* 单表读不到不影响其它表 */ }
      }
      // 只把"可写"列交给 AI：附件(17)/关联/公式/创建时间等列写文字会触发
      // AttachFieldConvFail(1254069) 等错误，且这些列本就不该由对账文本填充。
      ledgerFields = Object.keys(allTypes).filter((k) => this.feishu.isWritableFieldType(allTypes[k]));
    } catch { /* 台账读不到时降级：仅依赖后台 Skill 的格式要求 */ }
    // 门店由系统注入：对账文本里往往没有门店名，让 AI 猜只会得到「未提供」或编造。
    // 这里查当前选中门店名，作为硬约束塞进提示词，AI 只需照抄到 JSON 的门店字段。
    let currentStoreName = '';
    if (body.storeId && body.storeId !== 'all') {
      try {
        const [s] = await db.select().from(schema.stores).where(eq(schema.stores.id, body.storeId)).limit(1);
        currentStoreName = String((s as any)?.name || '').trim();
      } catch { /* 门店名读不到时不注入，交由写入层兜底 */ }
    }
    if (ledgerFields.length) {
      const cols = ledgerFields.join('、');
      system += `\n\n【输出格式硬性要求（写入台账，必须严格遵守）】\n` +
        `回答末尾必须输出一个 \`\`\`json 代码块，键名严格使用台账实际列名：${cols}。\n` +
        `- 这是【当前所选门店】绑定的表格字段；不同分店字段可能不同，务必只用上面这些列，不要套用其它门店的字段、不要自造列名。\n` +
        `- 若下方管理员 Skill 明确指定了要统计/写入的字段，以 Skill 的字段要求为准，但仍须对齐到上面列出的真实列名。\n` +
        `- 只输出上面这些列名作为键；能识别到的字段全部输出，确实没有的该键写 null，禁止写「未提供」「待补」「未知」等文字（数字列尤其不能填文字）。\n` +
        `- 周月汇总类列（周期/类型/开始日期/结束日期/营业天数/各合计/日均）识别不到就写 null，系统会在确认写入后按台账自动重算，不要编造数字。\n` +
        `- 「日期」从对账文本/图片提取真实月/日，格式 YYYY-MM-DD，年份按末尾「日期与年份」规则补全，不要留空。\n` +
        `- 金额只填数字（不带 ¥ 和千分位）；门店、核对结果按原文填写。\n` +
        `- JSON 必须是语法完整、可被解析的对象，不要有注释或多余文字。`;
    }
    if (currentStoreName) {
      system += `\n\n【门店硬约束】本次对账的门店是「${currentStoreName}」。JSON 里的「门店」字段必须固定填写「${currentStoreName}」，不要从对账文本里猜测、不要改写、不要写「未提供」。门店由系统按当前选择自动提供，你只需原样填入。`;
    }
    // 日期与年份由系统注入：大模型内置的「当前时间」多是训练时间（如 2024），
    // 只靠后台 Skill 说「按发送当天补年份」会被它带偏，补成训练年份。这里明确告诉它真实今天。
    {
      const bj = new Date(Date.now() + 8 * 3600 * 1000); // 北京时间 UTC+8
      const todayYMD = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
      system += `\n\n【日期与年份（系统提供，以此为准，优先于其它任何日期说法）】今天是 ${todayYMD}（北京时间），当前年份 ${bj.getUTCFullYear()} 年。` +
        `「日期」先从对账文本/图片提取真实业务月/日，格式 YYYY-MM-DD。` +
        `原文没写年份时按此补全：默认用今年 ${bj.getUTCFullYear()}；若该月/日相对今天属于「前几天」（含跨月，如今天 1 月而单据是 12 月），则在今天往前 7 天范围内、按单据月份推断最近且合理的年份，绝不写成未来日期。` +
        `严禁用今天替换业务日期——今天只用于补年份，业务月/日一律照对账原文；确实提取不到日期才写「未提供」。`;
    }
    // 与个人 Key 的全局策略一致：优先本人自带 Key，没配才用公司全局；地址/模型仍跟随全局。
    const allCfg = await db.select().from(schema.aiConfigs);
    const globalCfg = allCfg.find((c: any) => c.scope === 'platform' && c.apiKeyEnc)
      || allCfg.find((c: any) => c.isDefault && c.apiKeyEnc);
    const personalCfg = allCfg.find((c: any) => c.scope === 'user' && c.scopeId === user.id && c.apiKeyEnc);
    const cfg = personalCfg || globalCfg;
    if (!cfg?.apiKeyEnc) throw new BadRequestException('尚未配置 AI Key，请到「AI 模型与密钥」页配置全局 Key 或个人自带 Key');
    let apiKey: string;
    try { apiKey = decrypt(cfg.apiKeyEnc); } catch { throw new BadRequestException('密钥解密失败，请重新保存 Key'); }
    const routeCfg = (cfg.scope === 'user' && globalCfg) ? globalCfg : cfg;
    const url = openAiUrl(routeCfg.baseUrl || 'https://api.deepseek.com', '/chat/completions');
    // 历史 + 本轮输入拼成完整对话：本轮文字/图片必须作为最后一条 user 消息。
    // 旧实现 `history.length ? history : [text]` 会在追问时丢掉本轮输入，图片也就附不上，这里修正。
    const baseMessages = [...history, { role: 'user', content: text || (images.length ? '[图片] 请识别图中的对账信息' : '') }];
    const sceneModel = String((scene as any)?.modelOverride || '').trim();
    const globalModel = String(routeCfg.model || '').trim() || 'deepseek-chat';
    let model = sceneModel || globalModel;
    // 场景单独绑的模型在网关切换/套餐调整后可能没有路由。允许在「无路由」时自愈回退到全局模型。
    const canFallbackModel = !!sceneModel && sceneModel !== globalModel;
    let modelFellBack = false;
    const hasImages = images.length > 0;
    // 软超时 < Nginx 默认超时：网关还没掐断，后端先给出人话提示。
    // 注意：这个 signal 贯穿下面整个重试链，240 秒是「本次对账总预算」而非单次请求预算，
    // 网络抖动/无路由回退/带图空正文兜底等重试都会消耗它，因此超时必须把轨迹一并回传，
    // 否则用户只看到通用话术，无法知道卡在第几步。
    const soft = aiSoftTimeout();
    const startedAt = Date.now();
    const trace: string[] = [];
    try {
      // 与 AI 助手一致：网络抖动 / 5xx 自动重试一次，响应兼容 JSON / SSE / 纯文本。
      // 有图片时重试仍保留图片、不降级——多模态网关普遍要求标准 system role，降级会丢图。
      // 关键修复（v2.8.34）：Aiporto 等网关对「带图 + 流式(stream:true)」的桥接会返回 HTTP 200 但空 body，
      // 此时换模型往往也一样空（网关侧问题），必须再试一次非流式(stream:false)——走网关另一条解析路径，
      // 实测能拿到标准 JSON。每一次尝试的结果写入 trace，最终报错一并带出，一次定位不再靠猜。
      let res: any = null;
      let lastText = '';
      let netRetried = false;
      let useStream = true;
      let triedNonStream = false;
      const maxAttempts = 5;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const degrade = attempt === maxAttempts - 1 && !hasImages && !modelFellBack && useStream;
        try {
          res = await fetch(url, {
            method: 'POST',
            // 与 AI 助手一致：要求网关回明文，避免网关压缩/二进制字节被误当文本
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
            body: JSON.stringify({
              model,
              stream: useStream,
              messages: hasImages
                ? buildVisionMessages(system, baseMessages as any, images, false)
                : buildChatMessages(system, baseMessages as any, degrade),
              ...(degrade ? { max_tokens: 2048 } : {}),
            }),
            signal: soft.signal,
          } as any);
        } catch (netErr: any) {
          // 网络层瞬时失败（fetch failed / ECONNRESET）第一次自动重试；软超时不重试（否则更久）。
          if (!netRetried && !isAiTimeout(netErr)) {
            netRetried = true;
            trace.push(`${model} / ${useStream ? '流式' : '非流式'}：网络抖动，重试一次`);
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          throw netErr;
        }
        lastText = await readAiText(res).catch(() => '');
        const parsedNow = parseAiResponse(lastText);
        trace.push(`${model} / ${useStream ? '流式' : '非流式'}：HTTP ${res.status}，正文 ${parsedNow.content.length} 字，原始 ${lastText.length} 字节`);
        // 自愈①：当前模型在网关无路由（场景绑的模型名在新网关下失效），回退到全局模型重试。
        if (!res.ok && canFallbackModel && !modelFellBack && isNoRouteModelError(res.status, lastText)) {
          modelFellBack = true;
          model = globalModel;
          trace.push(`该模型在当前网关无路由，已回退全局模型 ${globalModel}`);
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        // 自愈②：HTTP 200 但正文为空 —— 分层兜底（带图是重灾区）
        if (res.ok && !parsedNow.content) {
          if (hasImages && useStream) {
            // 先换全局模型流式（场景单独绑的模型可能带图不稳）
            if (canFallbackModel && !modelFellBack) {
              modelFellBack = true;
              model = globalModel;
              trace.push('流式返回空内容，已改全局模型重试');
              await new Promise((r) => setTimeout(r, 300));
              continue;
            }
            // 再试非流式：网关对流式桥接出问题时，这条路径通常能拿到标准 JSON
            if (!triedNonStream) {
              triedNonStream = true;
              useStream = false;
              trace.push('流式始终空内容，改用非流式(stream:false)重试');
              await new Promise((r) => setTimeout(r, 300));
              continue;
            }
          }
          // 无图也试一次非流式（部分网关流式支持差）
          if (!hasImages && useStream && !triedNonStream) {
            triedNonStream = true;
            useStream = false;
            trace.push('流式空内容，改用非流式重试');
            await new Promise((r) => setTimeout(r, 300));
            continue;
          }
          // 流式、非流式都已试过仍空：再试只是空转，直接落到报错
          if (!useStream) break;
        }
        if (res.ok || res.status < 500 || res.status > 504) break;
        // 5xx 上游抖动：重试一次（兼容降级）
        if (!netRetried && attempt < maxAttempts - 1) {
          netRetried = true;
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        break;
      }
      const raw = lastText;
      const parsed = parseAiResponse(raw);
      if (!res?.ok) {
        const detail = raw.slice(0, 200);
        // 已回退全局模型仍无路由：给出可操作提示（后台改绑或清空场景模型）
        if (isNoRouteModelError(res?.status || 0, detail)) {
          throw new Error(`模型「${model}」在当前网关没有路由（no route for model）。系统已自动尝试改用全局模型仍失败。请到「AI 模型与密钥 → 场景模型绑定」把「对账核对」场景的模型清空（跟随全局默认），或改成网关实际支持的模型名后重试。原始错误：${detail.slice(0, 160)}`);
        }
        if (res.status === 429 || /quota|daily_credits|insufficient.*(credit|quota)|rate.?limit|额度|超限/i.test(detail)) {
          throw new Error(`今日 AI 额度已用完（服务商 429 / daily_credits，非系统故障）。等次日额度重置、到 ${keyConsoleUrl(url)} 查看额度/升级套餐，或到「AI 模型与密钥」换有额度的模型/Key 后重试；已保存数据不受影响`);
        }
        // 图片解读失败：当前模型不支持视觉是最常见原因（DeepSeek/deepseek-chat 纯文本模型不认 image_url）。
        if (hasImages && (res.status === 400 || res.status === 422 || /image|vision|multimodal|不支持.*图|does not support/i.test(detail))) {
          throw new Error(`图片发送失败：当前模型「${model}」可能不支持图片识别（纯文本模型会拒绝 image_url）。请到「AI 模型与密钥 → 对账核对场景」把模型改为支持视觉的模型（如 gpt-4o / qwen-vl-plus / doubao-vision 等，具体以你供应商支持的为准），保存后再试。原始错误：${detail.slice(0, 160)}`);
        }
        throw new Error(`HTTP ${res.status} ${detail}`);
      }
      const content = parsed.content || (looksLikeGarbage(raw)
        ? '（网关返回二进制/乱码内容，已尝试 gzip/zstd/deflate/brotli 自动解压；请换通用对话模型名或联系供应商核查该模型的响应格式）'
        : `⚠️ 网关返回成功但正文为空。系统已自动逐级尝试（流式→全局模型→非流式），仍未能解析出内容：\n${trace.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}\n` +
          (hasImages
            ? `这通常不是「模型不支持图片」，而是当前网关对「带图 + 流式」的桥接返回了空响应——换模型也常一样空。\n` +
              `建议按顺序试：①把对账图片内容改成文字粘贴（最稳、最快）；②到「AI 模型与密钥 → 对账核对场景」把模型清空跟随全局，或改绑网关实际支持视觉且带图稳定的模型；③若换模型仍空，联系网关运营方核查带图多模态通道。`
            : `请重试，或到「AI 模型与密钥」换一个通用对话模型名。`) +
          `\n网关原始响应（前 160 字）：${(looksLikeGarbage(raw) ? '[二进制/乱码]' : raw).slice(0, 160) || '[空]'}`);
      await this.audit.log('对账 Agent 对话', 'reconcile', { userId: user.id, storeId: body.storeId, ip: req.ip });
      return { ok: true, content, model, ledgerFields };
    } catch (e: any) {
      if (isAiTimeout(e)) throw new BadRequestException(`AI 处理失败：${AI_TIMEOUT_HINT}\n\n${aiTimeoutDiagnosis({
        model, images: images.length, historyRounds: history.length, systemChars: system.length,
        waitedSeconds: Math.round((Date.now() - startedAt) / 1000), trace,
      })}`);
      throw new BadRequestException(`AI 处理失败：${e?.message || e}`);
    } finally {
      soft.clear();
    }
  }

  /** 取当前门店名（用于门店列强制写入）。 */
  private async storeName(storeId: string): Promise<string> {
    if (!storeId) return '全部门店';
    const [s] = await db.select().from(schema.stores).where(eq(schema.stores.id, storeId)).limit(1);
    return (s as any)?.name || '全部门店';
  }

  /**
   * 生成某张目标表真正可写的 fields：预览与确认写入共用同一口径，避免两处漂移。
   *
   * 关键：飞书只按列类型收货，AI 输出的 JSON 常混入周月汇总列、把数字列写成
   * 「未提供」、把文本列写成数字 12、把日期列写成 'YYYY-MM-DD'，会分别触发
   * TextFieldConvFail(1254060) / DatetimeFieldConvFail(1254064) 等错误。
   * 这里在 prepareReconcileFields 对齐列名之后，再按真实列类型归一化一次。
   */
  private async buildReconcileFields(
    binding: any, tid: string, rawFields: Record<string, any>,
    date: string, storeLabel: string,
    extras: { revenue?: string | number; result?: string; text?: string },
    role: 'primary' | 'secondary' = 'primary',
  ) {
    const [types, sampleRows] = await Promise.all([
      this.feishu.listFieldTypes(binding, tid),
      this.feishu.listRecords(binding, tid, 500),
    ]);
    // 对账 Skill 是「分表格写入」：一张扁平 JSON 里同时含台账字段、汇总字段、预约回写字段。
    // primary(每日台账) 收全量字段；secondary(其它目标表) 只收「本表真实存在、精确同名、有值」
    // 的字段，禁用别名跨表命中与固定列覆盖，避免把台账口径串到别的表。
    // 不做台账列差集：Skill 的港客回写字段（如「充值金额」）本来就在两张表都有同名列。
    const isPrimary = role === 'primary';
    const scoped = isPrimary ? (rawFields || {}) : Object.fromEntries(
      Object.entries(rawFields || {}).filter(([k, v]) => k in types && v !== undefined && v !== null && v !== ''),
    );
    // secondary 不走别名（别名会跨表命中）、不强制写日期/门店（那是台账口径）。
    const p = this.feishu.prepareReconcileFields(scoped, types,
      isPrimary ? date : '', isPrimary ? storeLabel : '', isPrimary ? FIELD_ALIASES : {});
    // 日期列用现有记录的秒/毫秒写法（老表用 10 位秒），读不到样本默认毫秒。
    const sample = sampleRows.find((r: any) => r?.fields?.[p.dateKey] !== undefined)?.fields?.[p.dateKey];
    const dateSeconds = typeof sample === 'number' && /^\d{10}$/.test(String(sample).trim());
    if (isPrimary && p.dateKey && types[p.dateKey] === 5) {
      const ts = this.feishu.dateToTimestamp(date, dateSeconds);
      if (!Number.isNaN(ts)) p.fields[p.dateKey] = ts;
    }
    // 固定列只补给 primary：旧版对每张有同名列的表都覆盖，导致 AI 的完整回复文本
    // 通过 extras.text 被写进预约表的「备注」列。
    const extra: Record<string, any> = {};
    if (isPrimary) {
      if ('总营业额' in types && this.feishu.isWritableFieldType(types['总营业额']) && extras.revenue) extra['总营业额'] = extras.revenue;
      if ('核对结果' in types && this.feishu.isWritableFieldType(types['核对结果'])) extra['核对结果'] = extras.result || '通过';
      if ('备注' in types && this.feishu.isWritableFieldType(types['备注']) && extras.text) extra['备注'] = String(extras.text).slice(0, 2000);
    }
    // 归一化：数字列收数字、文本列收字符串、所有日期列收时间戳、非数值占位跳过；
    // 空值只跳过不清空（避免自动写入误清已有单元格）；附件列由调用方在之后单独挂 file_token。
    const norm = normalizeFeishuFields(this.feishu, { ...p.fields, ...extra }, types, null,
      { seconds: dateSeconds, skipEmpty: true });
    return {
      types, fields: norm.fields,
      dateKey: isPrimary ? p.dateKey : (['日期', 'date', '对账日期', '开始日期'].find((k) => k in types) || ''),
      storeKey: p.storeKey,
      matched: p.matched, skipped: [...p.skipped, ...norm.skipped],
      // 附件列本身按真实类型识别，是否使用由调用方按 imageAttachTable 定向
      // （管理员可把工单图写入表改到非台账表）。
      attachKey: this.feishu.attachmentColumn(types),
    };
  }

  /**
   * 写入前预览：拼出每张目标表将要写入的 fields、对齐到的真实列、跳过的列。
   * 供前端「反馈确认」展示——全自动纠错后先给用户看一眼，确认才真正写入。
   */
  @Post('preview')
  @RequirePerm('reconcile', PERM.EDIT)
  async preview(@Req() req: Request, @Body() body: {
    storeId?: string; date: string; revenue?: string | number;
    fields?: Record<string, any>; result?: string; text?: string; images?: string[]; imageCount?: number;
  }) {
    const imageCount = Math.max(0, Math.min(9, Number(body.imageCount ?? (Array.isArray(body.images) ? body.images.length : 0)) || 0));
    const storeId = !body.storeId || body.storeId === 'all' ? '' : body.storeId;
    const binding = await this.binding(storeId);
    const targetIds = await this.feishu.reconcileTargetTables(binding);
    const date = body.date || extractDate(body.fields || {});
    const storeLabel = await this.storeName(storeId);
    // 取子表名称映射，供"反馈确认"里显示可读的表名
    let tableNameById: Record<string, string> = {};
    try {
      const tables = await this.feishu.listTables(binding);
      tableNameById = Object.fromEntries(tables.map((t) => [t.tableId, t.name]));
    } catch { /* 读不到表名就显示 tableId */ }
    const ledgerId = await this.feishu.resolveLedgerTable(binding).catch(() => '');
    const attachTable = this.feishu.imageAttachTable(binding, targetIds, ledgerId);
    const plans: any[] = [];
    for (const tid of targetIds) {
      try {
        const role = tid === ledgerId ? 'primary' : 'secondary';
        const built = await this.buildReconcileFields(binding, tid, body.fields || {}, date, storeLabel,
          { revenue: body.revenue, result: body.result, text: body.text }, role);
        const { types } = built;
        // 工单图按 Skill 只写「附件目标表」，其它表不检查、不提示缺附件列。
        const isAttach = tid === attachTable;
        const attachKey = isAttach ? built.attachKey : '';
        plans.push({
          tableId: tid, tableName: tableNameById[tid] || '', ok: true, role, fields: built.fields,
          matched: built.matched, skipped: built.skipped, dateKey: built.dateKey, storeKey: built.storeKey,
          attachKey, imageCount: attachKey ? imageCount : 0,
          attachColumns: isAttach ? this.feishu.attachmentColumns(types) : [],
          attachSkipReason: isAttach && !attachKey ? this.feishu.attachmentSkipReason(types) : '',
          // secondary 没有任何专属字段时不写这张表（避免插入空壳行）
          skippedWhole: role === 'secondary' && !Object.keys(built.fields).length,
          reason: role === 'secondary' && !Object.keys(built.fields).length
            ? '按分表口径本表没有专属字段（台账字段不跨表写入），本次不写入' : '',
        });
      } catch (e: any) {
        plans.push({ tableId: tid, tableName: tableNameById[tid] || '', ok: false, error: e?.message || '读取子表字段失败' });
      }
    }
    return {
      ok: true, date, storeName: storeLabel, plans,
      imageAttachTable: attachTable, imageAttachTableName: tableNameById[attachTable] || '',
      imageAttachMissing: !!attachTable && !plans.find((p) => p.tableId === attachTable)?.attachKey,
    };
  }

  /** 确认保存：写本地 MySQL + 按预览方案写入全部目标表；同一日期覆盖而非叠加。 */
  @Post('sync')
  @RequirePerm('reconcile', PERM.EDIT)
  async sync(@Req() req: Request, @Body() body: {
    storeId?: string; date: string; revenue?: string | number;
    fields?: Record<string, any>; result?: string; text?: string; hasImage?: boolean;
    images?: string[]; autoRollup?: boolean;
  }) {
    const user = (req as any).authUser as AuthUser;
    if (!body.date) throw new BadRequestException('请填写对账日期');
    const storeId = !body.storeId || body.storeId === 'all' ? '' : body.storeId;
    const ymd = this.feishu.dateCellToYMD(body.date) || body.date;
    const payload: any = {
      date: body.date,
      revenue: body.revenue || '',
      fields: body.fields || {},
      result: body.result || '通过',
      text: (body.text || '').slice(0, 20000),
      hasImage: !!body.hasImage,
    };
    // 本地留痕幂等：同门店 + 同日期只留一条，重复确认覆盖旧记录，不堆叠。
    let id = newId('rec');
    try {
      const dup = await db.select().from(schema.bizRecords)
        .where(and(
          eq(schema.bizRecords.bizType, 'reconcile'),
          eq(schema.bizRecords.storeId, storeId),
        )).limit(500);
      const hit = dup.find((r: any) => {
        try { return this.feishu.dateCellToYMD(JSON.parse(r.payload || '{}').date) === ymd; } catch { return false; }
      });
      if (hit) id = hit.id;
    } catch { /* 查询失败则退回新增，不阻断保存 */ }
    const existed = await db.select().from(schema.bizRecords).where(eq(schema.bizRecords.id, id)).limit(1);
    if (existed.length) {
      await db.update(schema.bizRecords)
        .set({ title: `对账 ${body.date}`, payload: JSON.stringify(payload), updatedAt: Date.now() })
        .where(eq(schema.bizRecords.id, id));
    } else {
      await db.insert(schema.bizRecords).values({
        id, tenantId: user.tenantId || '', storeId, bizType: 'reconcile',
        title: `对账 ${body.date}`, payload: JSON.stringify(payload),
        status: 'active', createdAt: Date.now(), updatedAt: Date.now(),
      });
    }

    const results: any[] = [];
    let syncError = '';
    // 本次对账上传的手抄工单图：base64 dataURL，只上传一次并只挂到「附件目标表」的
    // 「原始工单图」列；对账 Skill 的分表口径里，预约表 / 周月汇总表不存图。
    const images = Array.isArray(body.images) ? body.images.slice(0, 9) : [];
    let imageTokens: { file_token: string }[] | null = null;
    let imageErrors: string[] = [];
    let imageUploaded = 0;
    const attachSkipReasons: string[] = [];
    let imageAttachTable = '';
    try {
      const binding = await this.binding(storeId);
      const targetIds = await this.feishu.reconcileTargetTables(binding);
      const storeLabel = await this.storeName(storeId);
      const ledgerId = await this.feishu.resolveLedgerTable(binding).catch(() => '');
      imageAttachTable = this.feishu.imageAttachTable(binding, targetIds, ledgerId);
      // 附件目标表未勾进写入目标表：一条明确原因，不再逐表报「缺附件列」
      if (!imageAttachTable && images.length) {
        attachSkipReasons.push('工单图未写入：附件目标表（默认「门店每日台账」）不在「对账写入目标表」里，请到「系统设置 → 门店表格绑定」勾选，或改「工单图写入表」。');
      }
      for (const tid of targetIds) {
        let recordId = '';
        let action = '';
        let error = '';
        let reason = '';
        let skipped: string[] = [];
        try {
          // 与预览共用同一套字段生成（含按真实列类型归一化 + 分表角色），避免预览说能写、真写却写乱。
          const role = tid === ledgerId ? 'primary' : 'secondary';
          const built = await this.buildReconcileFields(binding, tid, body.fields || {}, body.date, storeLabel,
            { revenue: body.revenue, result: body.result, text: body.text }, role);
          const fields: Record<string, any> = built.fields;
          skipped = built.skipped;
          // secondary 没有专属字段：不写入，也不插入空壳行
          if (role === 'secondary' && !Object.keys(fields).length) {
            action = 'skipped';
            reason = '按分表口径本表没有专属字段（台账字段不跨表写入），本次不写入';
            results.push({ tableId: tid, ok: true, recordId: '', action, error: '', reason, skipped, imageUploaded });
            continue;
          }
          // 附件只在这一张表检查/写入，其它表不再产生「该表没有附件列」的误报
          const attachKey = tid === imageAttachTable ? built.attachKey : '';
          if (tid === imageAttachTable && !attachKey && images.length) {
            attachSkipReasons.push(`【${tid}】${this.feishu.attachmentSkipReason(built.types)}`);
          }
          if (attachKey && images.length) {
            if (imageTokens === null) {
              const up = await this.feishu.uploadReconcileImages(binding, images);
              imageTokens = up.tokens;
              imageUploaded = up.uploaded;
              imageErrors = up.errors;
              if (imageErrors.length) console.warn('[reconcile] 工单图上传部分失败：', imageErrors.join('；'));
            }
            if (imageTokens.length) fields[attachKey] = imageTokens;
          }
          // 幂等核心：同一日期覆盖原行。primary 找不到才新增；
          // secondary 只允许更新已有行，绝不新增（否则预约表会被插入一条带备注全文的空壳行）。
          const existId = await this.feishu.findRecordIdByDate(binding, tid, built.dateKey, ymd);
          if (existId) {
            await this.feishu.updateRecord(binding, tid, existId, fields);
            recordId = existId;
            action = 'updated';
          } else if (role === 'primary') {
            recordId = await this.feishu.createRecord(binding, tid, fields);
            action = 'created';
          } else {
            action = 'skipped';
            reason = `按分表口径有 ${Object.keys(fields).length} 个专属字段可写，但没找到对账日期对应的已有行；为防插入空壳行已跳过（可先在飞书里补好该行）`;
          }
        } catch (e: any) {
          error = e?.message || '写入失败';
        }
        results.push({ tableId: tid, ok: !!recordId || action === 'updated' || action === 'skipped', recordId, action, error, reason, skipped, imageUploaded });
      }
      if (results.some((r) => !r.ok)) {
        syncError = results.filter((r) => !r.ok).map((r) => `${r.tableId}：${r.error}`).join('；');
      }
    } catch (e: any) {
      syncError = e?.message || '飞书写入失败';
    }
    // 一次确认即写两表 + 自动重算「本次业务日期所属月」的周/月汇总：
    // 复用 rollup 的当月范围（只覆盖/新增该月及覆盖该月的 ISO 周，绝不删其它周期），
    // 失败不影响已完成的飞书写入与本地留痕，只把结果回传给前端提示。
    let rollupResult: any = null;
    if (body.autoRollup !== false) {
      try {
        const month = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? ymd.slice(0, 7) : '';
        rollupResult = await this.rollup(req, { storeId, month });
        payload.rollupSummary = {
          month: rollupResult.month || month, ok: rollupResult.ok,
          created: rollupResult.created || 0, updated: rollupResult.updated || 0,
          total: rollupResult.total || 0,
        };
      } catch (e: any) {
        rollupResult = { ok: false, error: e?.message || '当月汇总重算失败' };
      }
    }
    payload.feishuResults = results;
    payload.syncError = syncError;
    // 留痕只存图片数量与失败原因，绝不存 base64（太大，会拖垮本地库）。
    payload.imageCount = images.length;
    payload.imageUploaded = imageUploaded;
    payload.imageErrors = imageErrors;
    payload.attachSkipReasons = attachSkipReasons;
    payload.imageAttachTable = imageAttachTable;
    await db.update(schema.bizRecords).set({ payload: JSON.stringify(payload) }).where(eq(schema.bizRecords.id, id));
    await this.audit.log('保存对账并同步飞书', 'reconcile', { userId: user.id, storeId, ip: req.ip }, syncError ? 'failed' : 'success', id);
    return {
      ok: true, id, results, feishuRecordId: results.find((r) => r.ok)?.recordId || '', syncError,
      imageCount: images.length, imageUploaded, imageErrors, attachSkipReasons, imageAttachTable,
      rollup: rollupResult ? {
        ok: rollupResult.ok !== false, month: rollupResult.month || '', created: rollupResult.created || 0,
        updated: rollupResult.updated || 0, total: rollupResult.total || 0,
        error: rollupResult.error || rollupResult.errors?.[0] || '',
      } : null,
    };
  }

  /**
   * 清理本地对账留痕的历史重复：v2.8.29 之前每次确认都新建一条，同门店同日会叠加。
   * 按「门店 + 归一化业务日期」分组，每组保留 updatedAt 最新的一条，删除其余。
   * 只动 biz_records 里 biz_type=reconcile 的本地留痕，绝不触碰飞书/看板数据。
   * 门店隔离：仅处理当前用户可见门店；公司级记录（storeId=''）仅超管可清理。
   */
  @Post('dedupe-local')
  @RequirePerm('reconcile', PERM.EDIT)
  async dedupeLocal(@Req() req: Request) {
    const user = (req as any).authUser as AuthUser;
    const visible = await resolveStoreIds(user);
    const rows = await db.select().from(schema.bizRecords);
    const scoped = rows.filter((r: any) => {
      if (r.bizType !== 'reconcile') return false;
      const sid = r.storeId || '';
      if (sid === '') return !!user.isSuper; // 公司级留痕仅超管清理
      return user.isSuper || visible.includes(sid);
    });

    // 归一化日期：与 sync 幂等同样的口径；日期解析不到时按记录 id 单独成组（绝不误删无日期记录）。
    const keyOf = (r: any): string => {
      let date = '';
      try { date = this.feishu.dateCellToYMD(JSON.parse(r.payload || '{}').date) || ''; } catch { /* 脏数据 */ }
      return `${(r.storeId || '')}|${date || `nodate:${r.id}`}`;
    };
    const groups = new Map<string, any[]>();
    for (const r of scoped) {
      const k = keyOf(r);
      const arr = groups.get(k) || [];
      arr.push(r);
      groups.set(k, arr);
    }

    const toDelete: string[] = [];
    const kept: any[] = [];
    for (const arr of groups.values()) {
      if (arr.length <= 1) { kept.push(arr[0]); continue; }
      // 保留最新：updatedAt 优先，其次 createdAt，最后 id 兜底保证确定性。
      arr.sort((a: any, b: any) => {
        const ua = Number(a.updatedAt) || 0, ub = Number(b.updatedAt) || 0;
        if (ua !== ub) return ub - ua;
        const ca = Number(a.createdAt) || 0, cb = Number(b.createdAt) || 0;
        if (ca !== cb) return cb - ca;
        return String(b.id).localeCompare(String(a.id));
      });
      kept.push(arr[0]);
      for (const r of arr.slice(1)) toDelete.push(r.id);
    }

    // 逐条删除（用主键精确匹配，避免条件误伤其它业务留痕）。
    let deleted = 0;
    for (const id of toDelete) {
      try {
        await db.delete(schema.bizRecords)
          .where(and(eq(schema.bizRecords.id, id), eq(schema.bizRecords.bizType, 'reconcile')));
        deleted++;
      } catch { /* 单条失败不影响其余 */ }
    }
    await this.audit.log('清理本地对账重复留痕', 'reconcile', { userId: user.id }, 'success', `${deleted}/${scoped.length}`);
    return { ok: true, deleted, scanned: scoped.length, remaining: scoped.length - deleted, groups: groups.size };
  }

  /**
   * 周月汇总重算（派生表整表对账）：日表是唯一事实源，每次从日表全量重算、整表覆盖。
   * - 周期从日表实际日期推导（ISO 周 / 自然月），不预生成空周期；
   * - 聚合：营业天数 = 命中行数，各合计列求和（金额 2 位、人数取整），日均 = 营业额 ÷ 天数，人均 = 营业额 ÷ 人数；
   * - 写入按「周期」整表对账：新周期新增、已存在整条覆盖、日表已无的残留行删除；
   * - 403（bot 被移出/降权协作者）不重试，待写数据落本地 JSON 待管理员处理后重跑。
   */
  @Post('rollup')
  @RequirePerm('reconcile', PERM.EDIT)
  async rollup(@Req() req: Request, @Body() body: {
    storeId?: string; preview?: boolean; month?: string; scope?: 'month' | 'all';
    check?: boolean; // preview 时附带「现有汇总行 vs 应有值」的确定性差异（供看板核对，AI 不参与计算）
  }) {
    const user = (req as any).authUser as AuthUser;
    const sid = !body.storeId || body.storeId === 'all' ? '' : String(body.storeId);
    // 重算范围：给了 month 就只算该自然月（含跨月但覆盖该月的 ISO 周），否则按 scope 决定。
    // 「只算当月」时绝不删除其它周期的行，避免日表读不全时把历史汇总误判成残留删掉。
    const month = /^\d{4}-\d{2}/.test(String(body.month || '')) ? String(body.month).slice(0, 7) : '';
    const scope: 'month' | 'all' = month ? 'month' : (body.scope === 'all' ? 'all' : 'month');
    const monthStart = month ? `${month}-01` : '';
    const monthLast = month ? new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate() : 0;
    const monthEnd = month ? `${month}-${String(monthLast).padStart(2, '0')}` : '';
    const inMonth = (start: string, end: string) => !month || (start <= monthEnd && end >= monthStart);
    const binding = await this.binding(sid);
    const [ledgerTable, summaryTable] = await Promise.all([
      this.feishu.resolveLedgerTable(binding),
      this.feishu.resolvePerformanceTable(binding),
    ]);
    const [summaryFields, ledgerRaw, summaryRaw] = await Promise.all([
      this.feishu.listFields(binding, summaryTable),
      this.feishu.listRecords(binding, ledgerTable, 500),
      this.feishu.listRecords(binding, summaryTable, 500),
    ]);

    // 列名匹配：精确名优先、包含兜底；excludes 排除易混淆列（如「后台好评数」）
    const pickCol = (fields: string[], aliases: string[], excludes: string[] = []): string => {
      const pool = fields.filter((f) => !excludes.some((x) => f.includes(x)));
      for (const a of aliases) { const hit = pool.find((f) => f.trim() === a); if (hit) return hit; }
      for (const a of aliases) { const hit = pool.find((f) => f.includes(a)); if (hit) return hit; }
      return '';
    };
    const num = (v: any): number => {
      const n = Number(String(v ?? '').replace(/[,，¥\s]/g, ''));
      return Number.isFinite(n) ? n : 0;
    };
    const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

    // 汇总表目标列（只写真列，缺失列跳过）
    const colType = pickCol(summaryFields, ['类型', '周期类型', '统计类型', '汇总类型']);
    const colStart = pickCol(summaryFields, ['开始日期', '周期开始', '开始']);
    const colEnd = pickCol(summaryFields, ['结束日期', '周期结束', '结束']);
    const colPeriod = pickCol(summaryFields, ['周期', '统计周期', '周期文本']);
    const colStore = pickCol(summaryFields, ['门店', '门店名称', '店铺', '店名']);
    if (!colType || !colStart) {
      throw new BadRequestException(`「门店周月汇总」缺少必要列「类型 / 开始日期」，无法做整表对账。现有字段：${summaryFields.join('、') || '无'}`);
    }
    // 开始/结束日期写法跟随汇总表现有值：老表 10 位秒戳就写秒，否则写北京零点毫秒戳。
    // 按全表多数样本判定而非只看第一条——第一条为空/格式不同会让整批日期写错、匹配不到旧行反复新增。
    const startCells = summaryRaw.map((r: any) => r?.fields?.[colStart])
      .filter((v: any) => v !== undefined && v !== null && v !== '');
    const secCells = startCells.filter((v: any) => typeof v === 'number' && /^\d{10}$/.test(String(v).trim()));
    const dateSeconds = startCells.length > 0 && secCells.length > startCells.length / 2;
    const bjTs = (ymd: string): number => this.feishu.dateToTimestamp(ymd, dateSeconds);

    // 指标定义：日表候选列 → 汇总候选列；金额 2 位、人数取整；天数/派生列单独算
    const METRICS: { key: string; daily: string[]; summary: string[]; kind: 'money' | 'int'; excludes?: string[] }[] = [
      { key: 'practical', daily: ['实操总金额', '实操金额', '实操'], summary: ['实操合计', '实操总金额合计'], kind: 'money' },
      { key: 'card', daily: ['卡扣金额', '耗卡金额', '卡扣', '耗卡'], summary: ['卡扣合计', '耗卡合计'], kind: 'money' },
      { key: 'revenue', daily: ['总营业额', '营业额', '营收'], summary: ['营业额合计', '总营业额合计'], kind: 'money' },
      { key: 'recharge', daily: ['充值金额', '充值'], summary: ['充值合计', '充值金额合计'], kind: 'money' },
      { key: 'visit', daily: ['总到店人数', '到店人数', '到店客数'], summary: ['到店人数合计', '总到店人数合计'], kind: 'int' },
      { key: 'good', daily: ['好评总数', '好评数', '好评'], summary: ['好评合计', '好评总数合计'], kind: 'int', excludes: ['后台'] },
      { key: 'overseas', daily: ['境外充值新增人数', '境外新增充值人数', '境外充值新增', '境外新增'], summary: ['境外充值新增人数合计', '境外新增充值人数合计'], kind: 'int' },
      { key: 'meituan', daily: ['美团充值新增人数', '美团新增充值人数', '美团充值新增', '美团新增'], summary: ['美团充值新增人数合计', '美团新增充值人数合计'], kind: 'int' },
      { key: 'renew', daily: ['老客续卡人数', '老客续卡', '续卡人数'], summary: ['老客续卡人数合计', '老客续卡合计'], kind: 'int' },
      { key: 'elevator', daily: ['电梯新增充值', '电梯新增', '电梯充值'], summary: ['电梯新增充值合计', '电梯新增合计'], kind: 'int' },
      { key: 'referral', daily: ['转介绍新增充值', '转介绍新增', '转介绍充值'], summary: ['转介绍新增充值合计', '转介绍新增合计'], kind: 'int' },
      { key: 'days', daily: [], summary: ['营业天数', '记录天数', '天数'], kind: 'int' },
      { key: 'avgRevenue', daily: [], summary: ['日均营业额', '平均日营业额'], kind: 'money' },
      { key: 'avgSpend', daily: [], summary: ['人均消费', '人均消费金额'], kind: 'money' },
    ];
    const ledgerFields = Array.from(new Set(ledgerRaw.flatMap((r) => Object.keys(r.fields || {}))));
    const metricPlan = METRICS.map((m) => ({
      key: m.key, kind: m.kind,
      dayCol: m.daily.length ? pickCol(ledgerFields, m.daily, m.excludes) : '',
      sumCol: pickCol(summaryFields, m.summary, m.excludes),
    })).filter((m) => !!m.sumCol); // 汇总表没有该列就不写，避免写错位置

    // ISO 周：周一起点，跨年按 ISO 年；周期文本严格套用 {ISO年}年第{周数}周（{周一MM/DD}-{周日MM/DD}）
    const isoWeek = (ymd: string) => {
      const [y, mo, d] = ymd.split('-').map(Number);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      const dow = dt.getUTCDay() || 7; // 周一=1…周日=7
      const mon = new Date(dt); mon.setUTCDate(dt.getUTCDate() - (dow - 1));
      const thu = new Date(mon); thu.setUTCDate(mon.getUTCDate() + 3);
      const isoY = thu.getUTCFullYear();
      const ys = new Date(Date.UTC(isoY, 0, 1));
      const wk = Math.ceil(((thu.getTime() - ys.getTime()) / 86400000 + 1) / 7);
      const sun = new Date(mon); sun.setUTCDate(mon.getUTCDate() + 6);
      const mmdd = (x: Date) => `${String(x.getUTCMonth() + 1).padStart(2, '0')}/${String(x.getUTCDate()).padStart(2, '0')}`;
      return { text: `${isoY}年第${wk}周（${mmdd(mon)}-${mmdd(sun)}）`, start: mon.toISOString().slice(0, 10), end: sun.toISOString().slice(0, 10) };
    };
    const monthPeriod = (ymd: string) => {
      const [y, mo] = ymd.split('-').map(Number);
      const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      const p2 = (n: number) => String(n).padStart(2, '0');
      return { text: `${y}年${mo}月`, start: `${y}-${p2(mo)}-01`, end: `${y}-${p2(mo)}-${p2(last)}` };
    };

    // 只取有有效日期的行，按北京时间归入所属周/月（从实际日期推导，不预生成空周期）
    const dateCol = pickCol(ledgerFields, ['日期', 'date', '对账日期']);
    const ledger = ledgerRaw
      .map((r) => ({ f: r.fields || {}, ymd: this.feishu.dateCellToYMD(r?.fields?.[dateCol]) }))
      .filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.ymd));
    type Bucket = { type: '周' | '月'; text: string; start: string; end: string; rows: any[] };
    const buckets = new Map<string, Bucket>();
    for (const row of ledger) {
      for (const info of [
        { type: '周' as const, ...isoWeek(row.ymd) },
        { type: '月' as const, ...monthPeriod(row.ymd) },
      ]) {
        const key = `${info.type}|${info.start}`;
        let b = buckets.get(key);
        if (!b) { b = { type: info.type, text: info.text, start: info.start, end: info.end, rows: [] }; buckets.set(key, b); }
        b.rows.push(row);
      }
    }

    let storeLabel = '全部门店';
    if (sid) {
      const [s] = await db.select().from(schema.stores).where(eq(schema.stores.id, sid)).limit(1);
      storeLabel = (s as any)?.name || sid;
    }

    // 现有汇总行建两套索引：按「周期文本 + 门店」、按「类型|开始日期 + 门店」，兼容脚本建表与系统建表两种口径。
    // 必须带门店：多店共用一张汇总表时同一周期会有多行，不带门店只会映射到最后一条，
    // 把 A 店的合计写到 B 店行上；汇总行没填门店时回退到当前门店，兼容老数据。
    type SumMeta = { recordId: string; periodText: string; typeStart: string; isSummary: boolean };
    const indexByPeriod = new Map<string, string>();
    const indexByStart = new Map<string, string>();
    const summaryMeta: SumMeta[] = [];
    for (const r of summaryRaw) {
      const f = r.fields || {};
      const typeRaw = String(f[colType] ?? '').trim();
      const type = typeRaw.includes('月') ? '月' : typeRaw.includes('周') ? '周' : '';
      const startYmd = this.feishu.dateCellToYMD(f[colStart]);
      const periodText = colPeriod ? String(f[colPeriod] ?? '').trim() : '';
      const typeStart = type && startYmd ? `${type}|${startYmd}` : '';
      const isSummary = !!(periodText || typeStart) && (!!type || /第\d+周|\d{4}年\d{1,2}月/.test(periodText));
      const recordId = String(r.record_id || '');
      const storeKey = colStore ? (String(f[colStore] ?? '').trim() || storeLabel) : storeLabel;
      summaryMeta.push({ recordId, periodText, typeStart, isSummary });
      if (isSummary) {
        if (periodText) indexByPeriod.set(`${periodText}|${storeKey}`, recordId);
        if (typeStart) indexByStart.set(`${typeStart}|${storeKey}`, recordId);
      }
    }

    // 计算每个周期的写入 fields 与复核统计
    const writes: { key: string; period: string; start: string; type: string; recordId: string; fields: Record<string, any>; stat: any }[] = [];
    for (const b of buckets.values()) {
      // 只算当月：月周期必须落在该月，ISO 周只要区间与该月相交就一起算（跨月周本来就该整周统计）
      if (!inMonth(b.start, b.end)) continue;
      const rows = b.rows.filter((r) => r.ymd >= b.start && r.ymd <= b.end); // 闭区间
      if (!rows.length) continue; // 无日行不出汇总行
      const fields: Record<string, any> = {};
      if (colStore) fields[colStore] = storeLabel;
      fields[colType] = b.type;
      fields[colStart] = bjTs(b.start);
      if (colEnd) fields[colEnd] = bjTs(b.end);
      if (colPeriod) fields[colPeriod] = b.text;
      const sums: Record<string, number> = {};
      for (const m of metricPlan) {
        if (m.key === 'days' || m.key === 'avgRevenue' || m.key === 'avgSpend') { sums[m.key] = 0; continue; }
        let s = 0;
        if (m.dayCol) for (const r of rows) s += num(r.f[m.dayCol]); // 空值按 0
        sums[m.key] = m.kind === 'int' ? Math.round(s) : round2(s); // 金额 round 2 位、人数取整
      }
      // 日均 = 营业额合计 ÷ 营业天数；人均 = 营业额合计 ÷ 到店人数合计（人数 0 记 0；不拿每日人均再平均）
      sums.days = rows.length;
      sums.avgRevenue = rows.length ? round2((sums.revenue || 0) / rows.length) : 0;
      sums.avgSpend = (sums.visit || 0) > 0 ? round2((sums.revenue || 0) / sums.visit) : 0;
      for (const m of metricPlan) fields[m.sumCol] = sums[m.key] || 0;
      const recordId = (colPeriod ? indexByPeriod.get(`${b.text}|${storeLabel}`) : '')
        || indexByStart.get(`${b.type}|${b.start}|${storeLabel}`) || '';
      writes.push({
        key: `${b.type}|${b.start}`, period: b.text, start: b.start, type: b.type, recordId, fields,
        stat: { period: b.text, type: b.type, start: b.start, days: rows.length, revenue: round2(sums.revenue || 0), visit: Math.round(sums.visit || 0) },
      });
    }

    // 残留删除只在「整表重算」(scope=all) 时做；只算当月时绝不删其它周期的行——
    // 日表哪怕读不全或某月还没录，也不该把历史汇总行抹掉。
    const keepPeriods = new Set(writes.map((w) => w.period));
    const keepStarts = new Set(writes.map((w) => `${w.type}|${w.start}`));
    const toDelete = scope === 'all'
      ? summaryMeta
        .filter((r) => r.isSummary && !(r.periodText && keepPeriods.has(r.periodText)) && !(r.typeStart && keepStarts.has(r.typeStart)))
        .map((r) => r.recordId)
      : [];

    const columns = {
      period: colPeriod, type: colType, start: colStart, end: colEnd, store: colStore,
      metrics: metricPlan.map((m) => ({ key: m.key, col: m.sumCol, kind: m.kind })),
    };
    if (body.preview) {
      const base = {
        ok: true, preview: true, month, scope, storeId: sid, storeLabel,
        ledgerRows: ledger.length, periods: writes.length,
        toCreate: writes.filter((w) => !w.recordId).length,
        toUpdate: writes.filter((w) => !!w.recordId).length,
        toDelete: toDelete.length,
        rows: writes.map((w) => ({ ...w.stat, action: w.recordId ? '覆盖' : '新增' })),
        columns, tableId: summaryTable,
      };
      if (!body.check) return base;
      // 确定性核对：现有汇总行 vs 按日表重算的应有值。所有数字由后端算出，AI 只负责转述，不许计算。
      const existingById = new Map<string, any>();
      for (const r of summaryRaw) existingById.set(String(r.record_id || ''), r.fields || {});
      type Diff = { period: string; type: string; start: string; store: string; col: string; key: string; current: number | string; expected: number | string; delta: number | string; action: string };
      const diffs: Diff[] = [];
      for (const w of writes) {
        const cur = w.recordId ? existingById.get(w.recordId) : undefined;
        if (!cur) {
          diffs.push({ period: w.period, type: w.type, start: w.start, store: storeLabel, col: '（整行）', key: 'row', current: '缺行', expected: '应有汇总行', delta: '—', action: '新增' });
          continue;
        }
        for (const m of metricPlan) {
          const exp = num(w.fields[m.sumCol]);
          const raw = cur[m.sumCol];
          const got = (raw === undefined || raw === null || raw === '') ? 0 : num(raw);
          const tol = m.kind === 'money' ? 0.005 : 0.5;
          if (Math.abs(got - exp) >= tol) {
            diffs.push({
              period: w.period, type: w.type, start: w.start, store: storeLabel,
              col: m.sumCol, key: m.key, current: round2(got), expected: round2(exp),
              delta: round2(exp - got), action: '覆盖',
            });
          }
        }
      }
      // 范围内多余行：本次重算周期里的汇总行却没被任何写入匹配到（重复行 / 残留行），绝不涉及其它月份。
      const matchedIds = new Set(writes.filter((w) => w.recordId).map((w) => w.recordId));
      const extra = summaryMeta
        .filter((r) => r.isSummary && !matchedIds.has(r.recordId)
          && ((r.typeStart && keepStarts.has(r.typeStart)) || (r.periodText && keepPeriods.has(r.periodText))))
        .map((r) => ({ recordId: r.recordId, period: r.periodText || r.typeStart || '（无周期文本）' }));
      const line = (d: Diff) => `周期《${d.period}》· 列「${d.col}」：汇总表现值 ${d.current}，按日表重算应为 ${d.expected}，差额 ${d.delta}（${d.action}）`;
      const narrative = [
        `核对范围：${month || '全部'} · ${storeLabel}；日表有效 ${ledger.length} 行，应有汇总周期 ${writes.length} 个；差异 ${diffs.length} 项，范围内多余行 ${extra.length} 条。`,
        ...diffs.slice(0, 80).map(line),
        ...extra.map((e) => `汇总表多余/重复行：周期《${e.period}》（记录 ${e.recordId}），按日表重算结果中无对应行。`),
        '以上数字均由系统按日表与 ISO 周/自然月规则确定性计算，不得自行推算、补充或修改任何数字。',
      ].join('\n');
      return { ...base, check: true, checked: writes.length, diffs, extra, narrative };
    }

    // 整表对账写入；403 = bot 被移出/降权协作者，不重试、落本地 JSON
    const pending: { action: string; recordId?: string; fields?: Record<string, any> }[] = [];
    let created = 0, updated = 0, deleted = 0, failed = 0, forbidden = false;
    const errors: string[] = [];
    const isForbidden = (msg: string) => /403|forbidden|permission|权限|协作者/i.test(msg);
    const execute = async (fn: () => Promise<any>, action: string, recordId: string | undefined, fields: Record<string, any> | undefined) => {
      try { await fn(); return true; }
      catch (e: any) {
        const msg = e?.message || String(e);
        if (isForbidden(msg)) { forbidden = true; pending.push({ action, recordId, fields }); return false; }
        failed++; errors.push(msg); return false;
      }
    };
    for (const w of writes) {
      if (w.recordId) {
        if (await execute(() => this.feishu.updateRecord(binding, summaryTable, w.recordId, w.fields), 'update', w.recordId, w.fields)) updated++;
      } else {
        if (await execute(() => this.feishu.createRecord(binding, summaryTable, w.fields), 'create', undefined, w.fields)) created++;
      }
    }
    if (!forbidden) {
      for (const rid of toDelete) {
        if (await execute(() => this.feishu.deleteRecord(binding, summaryTable, rid), 'delete', rid, undefined)) deleted++;
      }
    }
    let pendingFile = '';
    if (forbidden) {
      try {
        const dir = path.resolve(process.cwd(), 'data');
        fs.mkdirSync(dir, { recursive: true });
        pendingFile = path.join(dir, `rollup_pending_${Date.now()}.json`);
        fs.writeFileSync(pendingFile, JSON.stringify({ tableId: summaryTable, storeId: sid, createdAt: Date.now(), pending }, null, 2), { mode: 0o600 });
      } catch (e: any) { errors.push(`待写数据落盘失败：${e?.message || e}`); }
    }
    await this.audit.log(`重算周月汇总（${scope === 'all' ? '整表' : month || '当月'}）`, 'reconcile', { userId: user.id, storeId: sid, ip: req.ip }, (failed || forbidden) ? 'failed' : 'success');
    return {
      ok: !failed && !forbidden, forbidden, pendingFile, month, scope,
      ledgerRows: ledger.length, total: writes.length,
      created, updated, deleted, failed, errors,
      periodRows: writes.map((w) => w.stat),
      tableId: summaryTable, columns,
      hint: forbidden
        ? '飞书写入返回 403（GET 正常说明是机器人被移出或降权为协作者，不是 token 失效）。系统已停止重试，待写数据已存本地 JSON；请管理员把机器人重新加为可编辑协作者后点「重算并写入」重跑，整表对账不会重复。'
        : '',
    };
  }

  /**
   * 看板「AI 对账核对」的确定性数据接口：只返回差异事实，不做主观判定、不写飞书。
   * 计算完全复用 rollup 的 preview 分支（日表全量 + ISO 周/自然月 + 门店维度），
   * AI 拿到 narrative 后只把差异讲成人话，一个数都不许它算。
   */
  @Post('check')
  @RequirePerm('reconcile', PERM.VIEW)
  async check(@Req() req: Request, @Body() body: { storeId?: string; month?: string }) {
    const user = (req as any).authUser as AuthUser;
    const bj = new Date(Date.now() + 8 * 3600 * 1000);
    const thisMonth = `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}`;
    const month = /^\d{4}-\d{2}/.test(String(body.month || '')) ? String(body.month).slice(0, 7) : thisMonth;
    const r: any = await this.rollup(req, { storeId: body.storeId, month, preview: true, check: true });
    await this.audit.log(`核对周月汇总差异（${month}）`, 'reconcile',
      { userId: user.id, storeId: body.storeId || '', ip: req.ip }, 'success',
      `差异${r.diffs?.length || 0}/多余${r.extra?.length || 0}`);
    return {
      ok: true, month, storeId: r.storeId, storeLabel: r.storeLabel, tableId: r.tableId,
      ledgerRows: r.ledgerRows, periods: r.periods, checked: r.checked,
      toCreate: r.toCreate, toUpdate: r.toUpdate,
      diffs: r.diffs || [], extra: r.extra || [], rows: r.rows || [], columns: r.columns,
      narrative: r.narrative || '',
    };
  }
}
