import {
  Controller, Get, Post, Body, Query, Req, UseGuards, BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { AuthGuard } from '../../common/guards/auth.guard';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { PERM } from '../../common/constants';
import { AuthUser } from '../../common/context';
import { FeishuService } from '../../common/feishu.service';
import { decrypt } from '../../common/crypto';
import { newId } from '../../db/schema';
import { AuditService } from '../../common/audit.service';
import { getDefaultSkill } from '../../common/skill-presets';
import { openAiUrl, keyConsoleUrl } from '../../common/openai-url';
import { parseAiResponse, buildChatMessages, buildVisionMessages, readAiText, looksLikeGarbage, aiSoftTimeout, isAiTimeout, isNoRouteModelError, AI_TIMEOUT_HINT } from '../../common/openai-response';

const DEFAULT_SKILL = getDefaultSkill('reconcile');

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
      records: items.map((r: any) => ({ recordId: r.record_id, fields: r.fields || {} })),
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
      const tableId = await this.feishu.resolveLedgerTable(binding);
      const types = await this.feishu.listFieldTypes(binding, tableId);
      // 只把"可写"列交给 AI：附件(17)/关联/公式/创建时间等列写文字会触发
      // AttachFieldConvFail(1254069) 等错误，且这些列本就不该由对账文本填充。
      ledgerFields = Object.keys(types).filter((k) => this.feishu.isWritableFieldType(types[k]));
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
        `- 只输出上面这些列名作为键；能识别到的字段全部输出，确实没有的写「未提供」，不要省略键、不要自造列名。\n` +
        `- 「日期」必须从对账文本/图片里的真实业务日期提取，格式 YYYY-MM-DD，不要用今天，也不要留空。\n` +
        `- 金额只填数字（不带 ¥ 和千分位）；门店、核对结果按原文填写。\n` +
        `- JSON 必须是语法完整、可被解析的对象，不要有注释或多余文字。`;
    }
    if (currentStoreName) {
      system += `\n\n【门店硬约束】本次对账的门店是「${currentStoreName}」。JSON 里的「门店」字段必须固定填写「${currentStoreName}」，不要从对账文本里猜测、不要改写、不要写「未提供」。门店由系统按当前选择自动提供，你只需原样填入。`;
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
    // 软超时 < Nginx 默认超时：网关还没掐断，后端先给出人话提示
    const soft = aiSoftTimeout();
    try {
      // 与 AI 助手一致：网络抖动 / 5xx 自动重试一次，响应兼容 JSON / SSE / 纯文本。
      // 有图片时重试仍保留图片、不降级——多模态网关普遍要求标准 system role，降级会丢图。
      // 新增：场景模型报「no route for model」时，自动改用全局模型重试一次。
      let res: any = null;
      let lastText = '';
      let netRetried = false;
      const maxAttempts = 3;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const degrade = attempt === maxAttempts - 1 && !hasImages && !modelFellBack;
        try {
          res = await fetch(url, {
            method: 'POST',
            // 与 AI 助手一致：要求网关回明文，避免网关压缩/二进制字节被误当文本
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
            body: JSON.stringify({
              model,
              stream: true,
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
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          throw netErr;
        }
        lastText = await readAiText(res).catch(() => '');
        // 关键自愈①：当前模型在网关无路由（场景绑的模型名在新网关下失效），回退到全局模型重试。
        if (!res.ok && canFallbackModel && !modelFellBack && isNoRouteModelError(res.status, lastText)) {
          modelFellBack = true;
          model = globalModel;
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        // 关键自愈②：HTTP 200 但模型返回空内容——多模态场景常见（场景绑的模型名虽存在，但不支持
        // 图片输入或网关对它的流式响应解析为空）。回退到全局模型重试一次，仍保留图片。
        const parsedNow = parseAiResponse(lastText);
        if (res.ok && !parsedNow.content && hasImages && canFallbackModel && !modelFellBack && attempt < maxAttempts - 1) {
          modelFellBack = true;
          model = globalModel;
          await new Promise((r) => setTimeout(r, 300));
          continue;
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
        : hasImages
          ? `⚠️ 网关已响应，但没解析出正文（模型「${model}」本次带图请求返回空内容）。${modelFellBack ? '系统已尝试回退全局模型，同样为空。' : ''}注意：deepseek-v4.1-flash 这类模型本身支持看图，问题通常出在网关对该模型多模态流式响应的格式上，并非模型不支持图片。请到「AI 模型与密钥 → 对账核对场景」改绑一个带图稳定的视觉模型（如之前验证过的 doubao-seed-2.0-mini，或网关确认支持视觉的模型），保存后重试；也可先把图片内容改成文字粘贴。网关原始响应（前 160 字，便于排查）：${(looksLikeGarbage(raw) ? '[二进制/乱码]' : raw).slice(0, 160) || '[空]'}`
          : '（模型未返回内容，请重试或换一个模型）');
      await this.audit.log('对账 Agent 对话', 'reconcile', { userId: user.id, storeId: body.storeId, ip: req.ip });
      return { ok: true, content, model, ledgerFields };
    } catch (e: any) {
      if (isAiTimeout(e)) throw new BadRequestException(`AI 处理失败：${AI_TIMEOUT_HINT}`);
      throw new BadRequestException(`AI 处理失败：${e?.message || e}`);
    } finally {
      soft.clear();
    }
  }

  /** 确认保存：同时写本地 MySQL 与飞书「门店每日台账」。 */
  @Post('sync')
  @RequirePerm('reconcile', PERM.EDIT)
  async sync(@Req() req: Request, @Body() body: {
    storeId?: string; date: string; revenue?: string | number;
    fields?: Record<string, any>; result?: string; text?: string; hasImage?: boolean;
  }) {
    const user = (req as any).authUser as AuthUser;
    if (!body.date) throw new BadRequestException('请填写对账日期');
    const storeId = !body.storeId || body.storeId === 'all' ? '' : body.storeId;
    const payload: any = {
      date: body.date,
      revenue: body.revenue || '',
      fields: body.fields || {},
      result: body.result || '通过',
      text: (body.text || '').slice(0, 20000),
      hasImage: !!body.hasImage,
    };
    const id = newId('rec');
    await db.insert(schema.bizRecords).values({
      id, tenantId: user.tenantId || '', storeId, bizType: 'reconcile',
      title: `对账 ${body.date}`, payload: JSON.stringify(payload),
      status: 'active', createdAt: Date.now(), updatedAt: Date.now(),
    });

    let feishuRecordId = '';
    let syncError = '';
    try {
      const binding = await this.binding(storeId);
      const tableId = await this.feishu.resolveLedgerTable(binding);
      const [store] = storeId
        ? await db.select().from(schema.stores).where(eq(schema.stores.id, storeId)).limit(1)
        : [];
      // 飞书「日期」列（field type=5）只接受毫秒时间戳，直接写 "2026-12-10" 会报
      // DatetimeFieldConvFail(1254064)。先探测该列真实类型：文本列原样写、日期列转时间戳。
      // 秒/毫秒跟随现有记录写法（老表用 10 位秒），读不到样本时默认毫秒。
      let dateValue: any = body.date;
      let dateKey = '日期';
      let storeKey = '门店';
      let types: Record<string, number> = {};
      try {
        const [fieldTypes, sampleRows] = await Promise.all([
          this.feishu.listFieldTypes(binding, tableId),
          this.feishu.listRecords(binding, tableId, 1),
        ]);
        types = fieldTypes;
        dateKey = ['日期', 'date', '对账日期', '开始日期'].find((k) => k in types) || '日期';
        storeKey = ['门店', '门店名称', '店铺', '店名'].find((k) => k in types) || '门店';
        if (types[dateKey] === 5) {
          const sample = sampleRows[0]?.fields?.[dateKey];
          const ss = String(sample ?? '').trim();
          const writeSeconds = typeof sample === 'number' && /^\d{10}$/.test(ss);
          const ts = this.feishu.dateToTimestamp(body.date, writeSeconds);
          if (!Number.isNaN(ts)) dateValue = ts;
        }
      } catch { /* 探测失败则退回原字符串写法，不阻断保存 */ }
      // 门店强制写「当前选中的门店」：清掉 AI 输出里可能并存的门店别名键，只写真实门店列。
      // 飞书多选字段(type=4)要写数组，单选/文本写字符串。放展开之后，防止 AI 的「未提供」覆盖。
      const storeLabel = store?.name || '全部门店';
      const storeValue = types[storeKey] === 4 ? [storeLabel] : storeLabel;
      // 过滤不可写列：附件(17)/关联/公式/创建时间等列若被 AI 填了文字，
      // 飞书会报 AttachFieldConvFail(1254069) 等转换错误，整条记录写入失败（本地已保存但飞书没写进去）。
      const writable = this.feishu.filterWritableFields(body.fields || {}, types);
      const incoming: Record<string, any> = { ...writable.fields };
      for (const alias of ['门店', '门店名称', '店铺', '店名', 'store']) if (alias !== storeKey) delete incoming[alias];
      const fields: Record<string, any> = {
        总营业额: body.revenue || '',
        核对结果: body.result || '通过',
        备注: (body.text || '').slice(0, 2000),
        ...incoming,
        [storeKey]: storeValue,
        [dateKey]: dateValue, // 放最后：既写转换后的值，也防止 fields 里的同名键覆盖；用探测到的真实列名
      };
      feishuRecordId = await this.feishu.createRecord(binding, tableId, fields);
    } catch (e: any) {
      syncError = e?.message || '飞书写入失败';
    }
    payload.feishuRecordId = feishuRecordId;
    payload.syncError = syncError;
    await db.update(schema.bizRecords).set({ payload: JSON.stringify(payload) }).where(eq(schema.bizRecords.id, id));
    await this.audit.log('保存对账并同步飞书', 'reconcile', { userId: user.id, storeId, ip: req.ip }, syncError ? 'failed' : 'success', id);
    return { ok: true, id, feishuRecordId, syncError };
  }

  /**
   * 从「门店每日台账」逐日数据重算周/月汇总，覆盖写入「门店周月汇总」。
   * 匹配键 = 门店 + 类型(周/月) + 周期开始日期；匹配到就更新（覆盖，不累加），匹配不到就新增。
   * 因此重复执行结果一致，不会把数字翻倍。不改动汇总表里没有被台账覆盖到的行。
   */
  @Post('rollup')
  @RequirePerm('reconcile', PERM.EDIT)
  async rollup(@Req() req: Request, @Body() body: { storeId?: string; preview?: boolean }) {
    const user = (req as any).authUser as AuthUser;
    const sid = !body.storeId || body.storeId === 'all' ? '' : String(body.storeId);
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

    // 目标列名：只写汇总表里真实存在的列，别名精确优先、包含兜底
    const pickCol = (aliases: string[]) => {
      for (const a of aliases) { const hit = summaryFields.find((f) => f.trim() === a); if (hit) return hit; }
      for (const a of aliases) { const hit = summaryFields.find((f) => f.includes(a)); if (hit) return hit; }
      return '';
    };
    const colType = pickCol(['类型', '周期类型', '统计类型', '汇总类型']);
    const colDate = pickCol(['开始日期', '日期', '周期开始', '开始']);
    const colStore = pickCol(['门店', '门店名称', '店铺', '店名']);
    if (!colType || !colDate) {
      throw new BadRequestException(`「门店周月汇总」缺少必要列「类型 / 开始日期」，无法定位要覆盖的行。现有字段：${summaryFields.join('、') || '无'}`);
    }

    // 门店名兜底：台账没写门店列时用绑定门店的名字
    let storeLabel = '全部门店';
    if (sid) {
      const [s] = await db.select().from(schema.stores).where(eq(schema.stores.id, sid)).limit(1);
      storeLabel = (s as any)?.name || sid;
    }

    const METRICS: Record<string, string[]> = {
      revenue: ['总营业额', '营业额合计', '营业额', '营收', '业绩'],
      card: ['卡扣合计', '卡扣金额', '耗卡金额', '耗卡合计', '耗卡', '卡扣'],
      recharge: ['充值金额', '充值合计', '充值总额', '充值收入'],
      practical: ['实操总金额', '实操合计', '实操'],
      visit: ['总到店人数', '到店人数', '到店客数', '到店'],
      meituanPay: ['美团收款金额', '美团收款', '美团支付'],
      codePay: ['收款码收款', '收款码金额', '收款码'],
      posPay: ['Pos收款', 'POS收款', 'pos收款', 'POS机收款', '刷卡收款', 'POS'],
      overseas: ['境外充值新增人数', '境外新增', '境外充值', '境外'],
      good: ['好评合计', '好评数', '好评'],
      renew: ['老客续卡人数', '老客续卡', '续卡人数', '续卡'],
    };
    // 每个指标在汇总表里对应的目标列（没有就跳过，不会写错列）
    const metricCols = Object.entries(METRICS)
      .map(([key, aliases]) => ({ key, aliases, col: pickCol(aliases) }))
      .filter((m) => !!m.col);

    const num = (v: any): number => {
      const n = Number(String(v ?? '').replace(/[,，¥\s]/g, ''));
      return Number.isFinite(n) ? n : 0;
    };
    const valueOf = (p: any, aliases: string[]): any => {
      for (const a of aliases) { const v = p[a]; if (v !== undefined && v !== null && v !== '') return v; }
      for (const a of aliases) {
        const f = (p.fields || []).find((x: any) => String(x.label).trim().includes(a));
        if (f && f.value !== '' && f.value !== undefined && f.value !== null) return f.value;
      }
      return '';
    };
    // 日期归一：毫秒/秒时间戳、文本日期都转成 YYYY-MM-DD（按北京时间 +8，与 normalizeRecord 一致）
    const toDateStr = (v: any): string => {
      if (v === undefined || v === null || v === '') return '';
      if (typeof v === 'number' || /^\d{10,13}$/.test(String(v).trim())) {
        const n = Number(v); const ms = n < 1e11 ? n * 1000 : n;
        const d = new Date(ms + 8 * 3600 * 1000);
        if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
      }
      const m = String(v).trim().match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
      return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
    };
    const weekStart = (d: string): string => {
      const [y, m, dd] = d.split('-').map(Number);
      const day = new Date(Date.UTC(y, m - 1, dd)).getUTCDay();
      const diff = (day + 6) % 7;
      return new Date(Date.UTC(y, m - 1, dd - diff)).toISOString().slice(0, 10);
    };
    const monthStart = (d: string): string => `${d.slice(0, 7)}-01`;
    const toTs = (d: string): number => {
      const [y, m, dd] = d.split('-').map(Number);
      return Date.UTC(y, m - 1, dd) - 8 * 3600 * 1000;
    };
    const normType = (v: any): string => {
      const s = String(v ?? '').trim();
      return s.includes('月') ? '月' : s.includes('周') ? '周' : s;
    };

    // 台账逐日 → 按 门店+周/月 分桶累加
    const ledger = ledgerRaw.map((r) => this.feishu.normalizeRecord(r, 'ledger', sid));
    const buckets = new Map<string, { store: string; type: string; start: string; sums: Record<string, number>; seen: Record<string, boolean> }>();
    for (const row of ledger) {
      const p = row.payload || {};
      const d = toDateStr(p.date || p['日期'] || p['开始日期']);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      const store = String(p['门店'] || p['门店名称'] || p['店铺'] || storeLabel).trim() || storeLabel;
      for (const type of ['周', '月']) {
        const start = type === '周' ? weekStart(d) : monthStart(d);
        const key = `${store}|${type}|${start}`;
        let b = buckets.get(key);
        if (!b) { b = { store, type, start, sums: {}, seen: {} }; buckets.set(key, b); }
        for (const m of metricCols) {
          const raw = valueOf(p, m.aliases);
          if (raw === '') continue;
          b.sums[m.key] = (b.sums[m.key] || 0) + num(raw);
          b.seen[m.key] = true;
        }
      }
    }

    // 汇总表已有行建索引：同键则覆盖，不重复新增
    const summary = summaryRaw.map((r) => this.feishu.normalizeRecord(r, 'performance', sid));
    const index = new Map<string, { recordId: string; rawType: string }>();
    for (const r of summary) {
      const p = r.payload || {};
      const type = normType(p[colType]);
      const d = toDateStr(p[colDate] || p.date);
      const store = String(p[colStore] ?? '').trim();
      if (!type || !d) continue;
      index.set(`${store}|${type}|${d}`, { recordId: r.id, rawType: String(p[colType] ?? type) });
    }
    // 日期列写数字还是文本：跟汇总表现有值保持一致
    const sampleDate = summaryRaw[0]?.fields?.[colDate];
    const sampleDateStr = String(sampleDate ?? '');
    const dateIsNumber = typeof sampleDate === 'number' || /^\d{10,13}$/.test(sampleDateStr);
    const writeSeconds = /^\d{10}$/.test(sampleDateStr);

    const writes = [...buckets.entries()].map(([key, b]) => {
      const hit = index.get(key);
      const fields: Record<string, any> = {};
      if (colStore) fields[colStore] = b.store;
      // 更新时保留原「类型」单元格写法（如单选选项原文），新增时写标准值
      fields[colType] = hit?.rawType || b.type;
      fields[colDate] = dateIsNumber ? (writeSeconds ? Math.floor(toTs(b.start) / 1000) : toTs(b.start)) : b.start;
      for (const m of metricCols) {
        if (b.seen[m.key] && m.col) fields[m.col] = Number((b.sums[m.key] || 0).toFixed(2));
      }
      return { key, type: b.type, start: b.start, store: b.store, recordId: hit?.recordId || '', fields };
    });

    if (body.preview) {
      return {
        ok: true, preview: true,
        ledgerRows: ledger.length, summaryRows: summary.length,
        toUpdate: writes.filter((w) => w.recordId).length,
        toCreate: writes.filter((w) => !w.recordId).length,
        columns: { type: colType, date: colDate, store: colStore, metrics: metricCols.map((m) => m.col) },
        sample: writes.slice(0, 8), tableId: summaryTable,
      };
    }

    let created = 0, updated = 0, failed = 0;
    const errors: string[] = [];
    for (const w of writes) {
      try {
        if (w.recordId) { await this.feishu.updateRecord(binding, summaryTable, w.recordId, w.fields); updated++; }
        else { await this.feishu.createRecord(binding, summaryTable, w.fields); created++; }
      } catch (e: any) { failed++; errors.push(`${w.store} ${w.type} ${w.start}：${e?.message || '写入失败'}`); }
    }
    await this.audit.log('重算并覆盖周月汇总', 'reconcile', { userId: user.id, storeId: sid, ip: req.ip }, failed ? 'failed' : 'success');
    return {
      ok: true, ledgerRows: ledger.length, total: writes.length,
      created, updated, failed, errors, tableId: summaryTable,
      columns: { type: colType, date: colDate, store: colStore, metrics: metricCols.map((m) => m.col) },
    };
  }
}
