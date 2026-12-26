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
import { executeTool, parseToolCall, extractToolJson, resolveToolTable, buildTableSnapshot, RECONCILE_TOOL_PROMPT } from '../../common/reconcile-agent-tools';
import type { ToolEnv } from '../../common/reconcile-agent-tools';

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

/** 北京时间今天（YYYY-MM-DD）。 */
export function bjToday(): string {
  const bj = new Date(Date.now() + 8 * 3600 * 1000);
  return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 从对账会话原文里取「业务日期」——用户报账文本里的「日期：12月21日」才是权威。
 * AI 自己算的毫秒时间戳不可信：线上出现过把 12/21 算成 1797964800000（实为 12/23 02:40 北京），
 * 系统再按这个错戳自动切日期、按它 findRecordIdByDate，就把 21 号的账写到了 23 号。
 * 只看用户「输入：」行（旧 preview 文本无前缀时退化到含「日期：」的报账行），取最近一次输入。
 */
export function extractBizDate(text: string): string {
  if (!text) return '';
  const today = bjToday();
  const year = Number(today.slice(0, 4));
  const pad = (n: any) => String(n).padStart(2, '0');
  const lines = String(text).split('\n');
  let src = lines.filter((l) => /^\s*输入\s*[:：]/.test(l)).pop() || '';
  if (!src) src = lines.filter((l) => /日期\s*[:：]/.test(l) && /实操总金额|总营业额|总到店人数/.test(l)).pop() || '';
  if (!src) src = lines.filter((l) => /日期\s*[:：]/.test(l)).pop() || '';
  if (!src) return '';
  const full = src.match(/(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/);
  if (full) return `${full[1]}-${pad(full[2])}-${pad(full[3])}`;
  const md = src.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
  if (!md) return '';
  let s = `${year}-${pad(md[1])}-${pad(md[2])}`;
  // 相对今天超过 7 天属于未来单据，按跨年（今天 1 月、单据 12 月）回退一年
  if (Date.parse(`${s}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`) > 7 * 86400000) {
    s = `${year - 1}-${pad(md[1])}-${pad(md[2])}`;
  }
  return s;
}

/** 业务日 00:00（北京时间）对应的 UTC 毫秒戳，飞书日期列按此写入。 */
export function bizDateMs(ymd: string): number {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - 8 * 3600 * 1000 : 0;
}

/** 主业务日期列名白名单：周月汇总的「开始日期/结束日期」是周期边界，不能按业务日纠正。 */
export const BIZ_DATE_COLS = ['日期', 'date', '对账日期', '业务日期', '对账日'];

/**
 * Skill 驱动的「写入计划」：AI 按管理员 Skill 提示词决定写几张表、每张表写哪些字段。
 * 系统只按这份计划执行，不做任何表名映射、字段别名、固定列、角色区分或张数限制。
 * 兼容多种键名写法（中文/英文），既接受数组也接受「表名 → 字段」对象。
 */
export interface WriteItem {
  table: string;
  fields: Record<string, any>;
  action: 'upsert' | 'update' | 'create';
  matchKey: string;
  images: boolean;
  imageColumn: string;
  /** 由管理员 Skill 文本点名、但 AI 本次没列进写入计划，系统补出的骨架项（字段为空、不新增行）。 */
  fromSkill?: boolean;
  /** AI 在计划项里自述的「跳过原因」，透传到方案页与写入留痕，便于用户判断为何没写这张表。 */
  skipReason?: string;
}

const PLAN_KEYS = ['写入计划', '写入表格', '写表计划', 'writePlan', 'writeTables', 'tables'];
const PLAN_TABLE_KEYS = ['表', '表名', '表格', '子表', '表ID', 'table', 'tableId', 'table_id', 'tableName'];
const PLAN_FIELD_KEYS = ['字段', '列', 'fields', 'columns'];
const PLAN_ACTION_KEYS = ['操作', '动作', 'action', 'mode'];
const PLAN_MATCH_KEYS = ['匹配', '匹配列', '按', 'match', 'matchKey'];
const PLAN_IMAGE_KEYS = ['工单图', '附件', '图片', 'images', 'image', 'attachment'];
const PLAN_IMAGE_COL_KEYS = ['附件列', '图片列', 'imageColumn', 'attachColumn'];
const PLAN_SKIP_KEYS = ['跳过原因', '原因', '备注说明', 'skipReason', 'reason', 'note'];

function pickKey(obj: Record<string, any>, keys: string[]): any {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  return undefined;
}

/** 从 Agent 输出的 JSON 里抽出写入计划；没有计划返回空数组（走旧格式兼容兜底）。 */
export function parseWritePlan(raw: any): WriteItem[] {
  if (!raw || (typeof raw !== 'object' && !Array.isArray(raw))) return [];
  // 既接受「整个 Agent JSON」里的写入计划，也接受前端直接传来的计划数组/对象。
  let plan: any = raw;
  if (!Array.isArray(raw)) {
    const embedded = pickKey(raw, PLAN_KEYS);
    if (embedded !== undefined) plan = embedded;
    else if (PLAN_TABLE_KEYS.some((k) => raw[k] !== undefined) || PLAN_FIELD_KEYS.some((k) => raw[k] !== undefined)) plan = [raw]; // 单个计划项
    else {
      // 「表名 → 字段」对象才当计划；旧版扁平 JSON（标量值）不能被误认成计划。
      const values = Object.values(raw);
      if (!values.length || !values.every((v) => v && typeof v === 'object' && !Array.isArray(v))) return [];
    }
  }
  if (plan === undefined) return [];
  const rawItems: any[] = Array.isArray(plan)
    ? plan
    : Object.entries(plan).map(([table, v]) => ({ 表: table, ...(v && typeof v === 'object' && !Array.isArray(v) ? v : { 字段: v }) }));
  const out: WriteItem[] = [];
  for (const it of rawItems) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const table = String(pickKey(it, PLAN_TABLE_KEYS) || '').trim();
    const f = pickKey(it, PLAN_FIELD_KEYS);
    const fields: Record<string, any> = f && typeof f === 'object' && !Array.isArray(f) ? { ...f } : {};
    // 「表 → 字段」对象里，未写「字段」键时把除协议键以外的键都当作字段
    if (!Object.keys(fields).length && !planHasFieldsKey(it)) {
      for (const [k, v] of Object.entries(it)) {
        if (![...PLAN_TABLE_KEYS, ...PLAN_ACTION_KEYS, ...PLAN_MATCH_KEYS, ...PLAN_IMAGE_KEYS, ...PLAN_IMAGE_COL_KEYS, ...PLAN_SKIP_KEYS].includes(k)) fields[k] = v;
      }
    }
    const a = String(pickKey(it, PLAN_ACTION_KEYS) || '').trim().toLowerCase();
    const action: WriteItem['action'] = a === 'update' || a === '只更新' || a === '更新' ? 'update'
      : a === 'create' || a === '新增' || a === '总是新增' ? 'create' : 'upsert';
    out.push({
      table, fields, action,
      matchKey: String(pickKey(it, PLAN_MATCH_KEYS) || '').trim(),
      images: (() => {
        const v = pickKey(it, PLAN_IMAGE_KEYS);
        return v === true || v === 'true' || v === '是' || v === 1 || v === '1';
      })(),
      imageColumn: String(pickKey(it, PLAN_IMAGE_COL_KEYS) || '').trim(),
      skipReason: String(pickKey(it, PLAN_SKIP_KEYS) || '').trim().slice(0, 300),
    });
  }
  return out;
}

function planHasFieldsKey(it: Record<string, any>): boolean {
  return PLAN_FIELD_KEYS.some((k) => it[k] !== undefined && it[k] !== null);
}

/**
 * 历史消息瘦身：用户原文保留，AI 回复剥掉 JSON 代码块后只留结论摘要。
 * 目的是不让上一轮的「写入计划」/长核对说明污染本轮判断，也不重复带回 base64 图片标记。
 */
export function slimHistoryText(role: string, content: string): string {
  const raw = String(content || '');
  if (role !== 'assistant') return raw.slice(0, 2000);
  const plain = raw.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();
  return plain.slice(0, 400) || '（上轮只输出了写入计划，本轮按新输入重新核对）';
}

export interface PlanCheck { ok: boolean; hasPlan: boolean; itemCount: number; problems: string[] }
const SUMMARY_TABLE_RE = /周月汇总|汇总表|周报月报/;
const TEXT_COL_RE = /备注|核对说明|说明|描述|内容/;
const NUM_COL_RE = /金额|消费|收款|收入|营业额|人数|天数|合计|次数|费用|实收/;

/**
 * 写入计划「理解」自检（v2.8.84）：只列出问题让 Agent 自己改一轮，**不拦截、不改写、不补字段**。
 * 检查项都是系统已掌握的确定性事实：绑定表范围、真实可写列、本次业务日、派生表分工、
 * 长文本进备注、数字列收到非数字。写几张表、写哪些字段仍完全由 Skill 与 Agent 决定。
 */
export function checkWritePlan(content: string, opt: {
  tables: { tableId: string; name: string }[];
  columns: Record<string, string[]>;
  bizDate?: string;
}): PlanCheck {
  const obj = extractToolJson(content);
  const items = obj ? parseWritePlan(obj) : [];
  if (!items.length) return { ok: true, hasPlan: false, itemCount: 0, problems: [] };
  const problems: string[] = [];
  const bizMs = opt.bizDate ? String(bizDateMs(opt.bizDate)) : '';
  for (const it of items) {
    const key = String(it.table || '').trim();
    const t = opt.tables.find((x) => x.tableId === key || x.name === key
      || (key && (x.name.includes(key) || key.includes(x.tableId) || key.includes(x.name))));
    if (!t) { problems.push(`计划里的「表」${key || '（空）'} 不在当前门店绑定的可写表清单内`); continue; }
    const cols = opt.columns[t.tableId] || [];
    if (SUMMARY_TABLE_RE.test(t.name) && Object.keys(it.fields || {}).length) {
      problems.push(`「${t.name}」由系统在确认写入后从每日台账确定性重算，本项「字段」应写成 {} 并在「跳过原因」注明由系统重算`);
    }
    for (const [k, v] of Object.entries(it.fields || {})) {
      if (cols.length && !cols.includes(k)) problems.push(`「${t.name}」没有可写列「${k}」，只写该表真实存在的列`);
      if (BIZ_DATE_COLS.includes(k) && opt.bizDate) {
        const s = String(v);
        if (!s.includes(opt.bizDate) && !(bizMs && s.includes(bizMs))) {
          problems.push(`「${t.name}」的「${k}」= ${s.slice(0, 40)}，与系统提取的本次业务日 ${opt.bizDate} 不符`);
        }
      }
      if (TEXT_COL_RE.test(k) && typeof v === 'string' && v.length > 160) {
        problems.push(`「${t.name}」的「${k}」写了 ${v.length} 字长文本，核对结论请精简到一句，不要把整段回复塞进表格`);
      }
      if (NUM_COL_RE.test(k) && typeof v === 'string' && v.trim() && !/^-?\d+(\.\d+)?$/.test(v.trim())) {
        problems.push(`「${t.name}」的「${k}」应填数字，收到「${v.slice(0, 30)}」`);
      }
    }
  }
  return { ok: !problems.length, hasPlan: true, itemCount: items.length, problems: [...new Set(problems)].slice(0, 8) };
}

/**
 * 从管理员 Skill 提示词里抽出「点名要写的表」：飞书表 ID（tbl...）与中文表名。
 * 这是读取 Skill 自身的要求，不是后台配置的表限定；解析结果只用于把 AI 漏列的表补进写入计划、
 * 以及提示词末尾逐表提醒，字段仍完全由 AI 按 Skill 输出。
 */
export function skillTableRefs(prompt: string): { id: string; name: string }[] {
  const text = String(prompt || '');
  const out: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string) => {
    const key = id || name;
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ id, name });
  };
  for (const m of text.matchAll(/\btbl[A-Za-z0-9]{8,}\b/g)) add(m[0], '');
  for (const m of text.matchAll(/\*\*([\u4e00-\u9fa5A-Za-z0-9·]{2,24})\*\*/g)) {
    const n = m[1].trim();
    if (/(表|台账|汇总|明细|记录)$/.test(n)) add('', n);
  }
  // 「固定写 N 张表」这类段落下的列表项（- 门店每日台账：一天一行）
  for (const m of text.matchAll(/(?:固定写|写入|写)\s*\*{0,2}\s*\d+\s*\*{0,2}\s*张表[\s\S]{0,400}/g)) {
    for (const l of m[0].matchAll(/^\s*[-*]\s*\*{0,2}([\u4e00-\u9fa5A-Za-z0-9·]{2,24})\*{0,2}\s*[:：]/gm)) {
      add('', l[1].trim());
    }
  }
  return out;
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
    // 历史瘦身 + 去污染（v2.8.84）：对账多为单轮任务，追问也只需最近 1 轮语境。
    // 旧实现带最近 6 轮、每条 2000 字，AI 自己上一轮的写入计划 JSON / 长核对说明又被带回，
    // 轻量模型会把旧计划当本轮依据（线上留痕里同一段报账原文重复 2~3 次）。
    // 现在只带最近 2 轮：用户原文保留，AI 回复剥掉代码块后只留结论摘要，不带旧计划。
    const history = (body.messages || []).slice(-2)
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: slimHistoryText(m.role, m.content) }));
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
    // 本次业务日由系统从报账原文提取（如「日期：12月21日」），是注入的事实而非模型推算结果。
    const bizDate = extractBizDate(text);
    const bizMs = bizDateMs(bizDate);

    // 把「当前门店绑定多维表格的全部子表 + 各表真实可写列」作为环境信息注入提示词。
    // 写几张表、每张表写哪些字段由管理员 Skill 决定，系统不预设表名/列名/角色。
    let tableInfo = '';
    let ledgerFields: string[] = [];
    let skillTbls: { tableId: string; name: string; columns: string[] }[] = [];
    // 工具执行环境：表清单 = 当前门店绑定的多维表格下全部子表（后台授权范围），跨表即拒绝。
    let toolEnv: ToolEnv | null = null;
    let columnMap: Record<string, string[]> = {};
    try {
      const binding = await this.binding(body.storeId);
      const ctx = await this.tableContext(binding);
      columnMap = ctx.columns;
      const lines = ctx.tables.map((t) => `- ${t.name}（${t.tableId}）可写列：${ctx.columns[t.tableId]?.join('、') || '（读取失败）'}`);
      tableInfo = lines.join('\n');
      ledgerFields = [...new Set(Object.values(ctx.columns).flat())];
      skillTbls = await this.skillTables(binding, ctx);
      toolEnv = {
        tables: ctx.tables,
        listRecords: (tid) => this.feishu.listRecords(binding, tid, 500),
        listFieldTypes: (tid) => this.feishu.listFieldTypes(binding, tid),
        isWritableFieldType: (t) => this.feishu.isWritableFieldType(t),
        dateCellToYMD: (v) => this.feishu.dateCellToYMD(v),
        attachmentColumns: (types) => this.feishu.attachmentColumns(types),
      };
    } catch { /* 飞书读不到时降级：仅依赖后台 Skill 自身要求，工具不可用 */ }
    // 门店由系统注入：对账文本里往往没有门店名，让 AI 猜只会得到「未提供」或编造。
    // 这里查当前选中门店名，作为环境事实塞进提示词，AI 只需照抄到需要门店的表的字段里。
    let currentStoreName = '';
    if (body.storeId && body.storeId !== 'all') {
      try {
        const [s] = await db.select().from(schema.stores).where(eq(schema.stores.id, body.storeId)).limit(1);
        currentStoreName = String((s as any)?.name || '').trim();
      } catch { /* 门店名读不到时不注入 */ }
    }
    if (tableInfo) {
      system += `\n\n【可写表格环境（系统提供，写哪几张表由管理员 Skill 决定）】\n${tableInfo}\n` +
        `\n【写入计划（必须输出，系统严格照此执行）】\n` +
        `回答末尾输出一个 \`\`\`json 代码块，形如：\n` +
        `\`\`\`json\n{"写入计划":[{"表":"门店每日台账","字段":{"日期":"2026-12-18","总营业额":1372},"匹配":"日期","操作":"upsert","工单图":true},{"表":"表ID或表名","字段":{"实际消费":3375.7},"匹配":"预约日期","操作":"update"}]}\n\`\`\`\n` +
        `- **要写几张表就列几项**：只列管理员 Skill 要求写入的表，系统不做表名映射、字段别名、固定列、角色区分或张数限制。\n` +
        `- 「表」写表名或表 ID；「字段」只写该表真实存在的可写列名（见上面环境清单），系统只做飞书列类型转换（数字列收数字、日期列收 YYYY-MM-DD 或时间戳），不改名、不补列、不删列。\n` +
        `- 「匹配」= 按哪列找已有行（不写则用该表的日期列）；「操作」可填 upsert（找到就覆盖、没有就新增，默认）/ update（只更新已有行）/ create（总是新增）。\n` +
        `- 「工单图」为 true 时，把本次会话的手抄工单图存到该表的「原始工单图」等附件列（可用「附件列」指定列名）；Skill 说只保存一张图就只标一张表。\n` +
        `- Skill 明确要求写某表的字段时，即使与其它表同名，也只在指定的表里写；Skill 没要求的字段一律不要输出，禁止把 AI 回复文本、核对说明等整段内容塞进「备注」列。\n` +
        `- 金额只填数字（不带 ¥ 和千分位）；识别不到的字段直接不写，不要用「未提供」「待补」「未知」占位。JSON 必须语法完整、可被解析。`;
    }
    if (currentStoreName) {
      system += `\n\n【门店硬约束】本次对账的门店是「${currentStoreName}」。写入计划里需要「门店」列的表，该列固定填写「${currentStoreName}」，不要从对账文本里猜测、不要改写、不要写「未提供」。门店由系统按当前选择自动提供，你只需原样填入。`;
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
    if (bizDate) {
      system += `\n\n【本次对账业务日期（系统已从报账原文提取，最高优先级）】${bizDate}；飞书日期列对应的正确时间戳是 ${bizMs}（毫秒，即北京时间 ${bizDate} 00:00）。` +
        `写入计划里「日期」列只准填字符串 "${bizDate}"，或原样填 ${bizMs} 这个时间戳；` +
        `**禁止自己推算时间戳**（此前把 ${bizDate} 算成别的日期，导致整天的账写到了错误日期行），也不要用今天或其它日期替换业务日。` +
        `「开始日期」「结束日期」属于周/月周期边界，按周期另算，不要填业务日。`;
    }
    // openclaw 式机制：Agent 可自主读取/核对已绑定表里的真实数据，再决定写哪些表、哪些字段。
    // 工具只在当前门店绑定的子表范围内生效，写入仍由用户看方案后确认。
    if (toolEnv && toolEnv.tables.length) system += RECONCILE_TOOL_PROMPT;
    // 放在 system 最末（最高遵循度）：把 Skill 文本自己点名的表清单再点一次名。
    // 长 Skill（线上约 1.3 万字）容易让模型只输出一张表的计划，导致「Skill 要写三张、系统只写一张」。
    if (skillTbls.length) {
      const list = skillTbls.map((t) => `- ${t.name}（${t.tableId}）可写列：${t.columns.join('、') || '（无）'}`).join('\n');
      system += `\n\n【Skill 点名的写入表（最高优先级，写入计划里一张都不能漏）】\n${list}\n` +
        `上面 ${skillTbls.length} 张表是管理员 Skill 提示词里明确点名要写的表。写入计划里**每一张都要有一项**（「表」写表名或表 ID）：\n` +
        `- 有该表字段就按 Skill 的规则填「字段」；本次确实没有该表字段（例如周月汇总由系统自动重算）就把「字段」写成 {}，并在该项写「跳过原因」，系统不会替你补字段、也不会新增空行。\n` +
        `- Skill 说「有条件才写」的表（如只有出现某类工单行才回写预约表），条件成立就按 Skill 填字段，不成立也要列项并写「字段」:{}。\n` +
        `- 除清单外 Skill 另外要求写的表也要列项；系统严格按你输出的计划执行，不映射表名、不改字段名、不补列、不限张数。\n` +
        `- 清单里「需要核对已有记录再回写」的表，先用 query_records 读真实数据按 Skill 规则匹配，再用 propose_write 提交字段；全部核对完，回答末尾仍必须输出「写入计划」JSON 代码块（含全部该写的表）。`;
    }
    // openclaw 式机制的关键一步：系统**主动**把后台绑定表里的真实行读出来交给 Agent。
    // v2.8.72 只留了「模型主动调工具」这条路，线上模型在 1.3 万字 Skill 下会走最省事的
    // 路径——直接给最终计划、把需要核对的表写成「字段」:{} +「跳过原因：当日无数据」，
    // 工具循环一轮都没进，Agent 依然看不到表里的数据。这里让「读表」不依赖模型自觉。
    let dataSnapshot = '';
    // 与注入提示词里的业务日同源：表快照按业务月过滤、复核轮按业务月取范围。
    const hintDate = bizDate;
    if (toolEnv && toolEnv.tables.length) {
      try {
        dataSnapshot = await buildTableSnapshot(toolEnv,
          skillTbls.map((t) => ({ tableId: t.tableId, name: t.name })), { hintDate, maxChars: 12000 });
      } catch { /* 读不到快照不阻断对话，仍可走工具循环 */ }
    }
    if (dataSnapshot) {
      system += `\n\n【已绑定子表真实记录（系统自动读取，只读，最高优先级事实）】\n${dataSnapshot}\n` +
        `上面是后台已授权表格里的真实行（含 record_id）。判断「有没有某类数据 / 该回写哪一行」必须基于这些记录，` +
        `禁止在没核对记录的情况下写「无数据 / 无需写入」，也不要再以「看不到表数据」为由留空。\n` +
        `- 按 Skill 规则匹配到记录，就在写入计划里给该表填「字段」；确实匹配不到或条件不成立，才写「字段」:{} 并在「跳过原因」里引用上面的记录写明依据。\n` +
        `- 需要看更多行/列仍可调用 query_records；但上面的记录已足够判断本次对账日期附近的数据。`;
    }
    // v2.8.84：长 Skill + 多段系统注入（合计约 2.5~3 万字）后，轻量模型容易漏读末尾规则。
    // 把「本轮必守」压成 5 条短清单放在 system 最末（最高遵循度），不删任何原有长篇说明。
    system += `\n\n【本轮必须遵守（最高优先级，短清单，优先于上面任何长篇说明）】\n` +
      `1. 「门店周月汇总」由系统在确认写入后从每日台账确定性重算，你不要计算或填写它的派生字段；计划里该表只列项、「字段」写 {}，并在「跳过原因」注明由系统重算。\n` +
      `2. 「日期」只准用系统给的本次业务日${bizDate ? ` ${bizDate}` : ''}，门店只准用系统给的门店名；不要推算时间戳、不要用今天替换业务日。\n` +
      `3. 字段只写该表真实存在的可写列，金额只写数字；「备注 / 核对说明」只写一句结论，禁止把整段回复文本塞进表格。\n` +
      `4. 没看过系统给的真实记录、也没调用 query_records，就不要写「无数据 / 无需写入」。\n` +
      `5. 回答末尾必须输出覆盖全部该写表的「写入计划」JSON 代码块；系统严格按它执行，不替你补字段、不映射表名、不限张数。`;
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
      // 单次模型调用：保留原有的网络重试 / 无路由回退 / 带图空正文兜底链。
      // 抽成闭包是为了让下面「工具循环」能多轮复用同一套稳定的调用与诊断逻辑。
      const callOnce = async (msgs: { role: string; content: string }[], withImages: boolean): Promise<string> => {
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
          const degrade = attempt === maxAttempts - 1 && !withImages && !modelFellBack && useStream;
          try {
            res = await fetch(url, {
              method: 'POST',
              // 与 AI 助手一致：要求网关回明文，避免网关压缩/二进制字节被误当文本
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'Accept-Encoding': 'identity' },
              body: JSON.stringify({
                model,
                stream: useStream,
                messages: withImages
                  ? buildVisionMessages(system, msgs as any, images, false)
                  : buildChatMessages(system, msgs as any, degrade),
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
            if (withImages && useStream) {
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
            if (!withImages && useStream && !triedNonStream) {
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
          if (withImages && (res.status === 400 || res.status === 422 || /image|vision|multimodal|不支持.*图|does not support/i.test(detail))) {
            throw new Error(`图片发送失败：当前模型「${model}」可能不支持图片识别（纯文本模型会拒绝 image_url）。请到「AI 模型与密钥 → 对账核对场景」把模型改为支持视觉的模型（如 gpt-4o / qwen-vl-plus / doubao-vision 等，具体以你供应商支持的为准），保存后再试。原始错误：${detail.slice(0, 160)}`);
          }
          throw new Error(`HTTP ${res.status} ${detail}`);
        }
        const content = parsed.content || (looksLikeGarbage(raw)
          ? '（网关返回二进制/乱码内容，已尝试 gzip/zstd/deflate/brotli 自动解压；请换通用对话模型名或联系供应商核查该模型的响应格式）'
          : `⚠️ 网关返回成功但正文为空。系统已自动逐级尝试（流式→全局模型→非流式），仍未能解析出内容：\n${trace.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}\n` +
            (withImages
              ? `这通常不是「模型不支持图片」，而是当前网关对「带图 + 流式」的桥接返回了空响应——换模型也常一样空。\n` +
                `建议按顺序试：①把对账图片内容改成文字粘贴（最稳、最快）；②到「AI 模型与密钥 → 对账核对场景」把模型清空跟随全局，或改绑网关实际支持视觉且带图稳定的模型；③若换模型仍空，联系网关运营方核查带图多模态通道。`
              : `请重试，或到「AI 模型与密钥」换一个通用对话模型名。`) +
            `\n网关原始响应（前 160 字）：${(looksLikeGarbage(raw) ? '[二进制/乱码]' : raw).slice(0, 160) || '[空]'}`);
        return content;
      };

      // ---- openclaw 式工具循环：Agent 在已绑定表范围内自主读表、核对、提议写入 ----
      // 普通对账仍是单次调用；只有模型真的输出工具调用 JSON、或系统发现「点名表被留空需要复核」才进下一轮。
      let msgs: { role: string; content: string }[] = [...baseMessages];
      const proposed: any[] = [];
      const toolTrace: string[] = [];
      const maxRounds = Math.max(0, Math.min(8, Number(process.env.RECONCILE_TOOL_ROUNDS ?? 4) || 4));
      const reviewFrom = hintDate ? `${hintDate.slice(0, 7)}-01` : '';
      const reviewTo = hintDate ? `${hintDate.slice(0, 7)}-31` : '';
      let reviewRounds = 0;
      let content = '';
      let fixRounds = 0;
      let selfCheck: PlanCheck = { ok: true, hasPlan: false, itemCount: 0, problems: [] };
      for (let round = 0; round <= maxRounds; round++) {
        // 图片只随首轮发送；后续轮带着首轮识别回复与工具结果，避免重复传 base64 拖慢。
        content = await callOnce(msgs, round === 0 && hasImages);
        const call = toolEnv ? parseToolCall(content) : null;
        if (call && round < maxRounds) {
          const out = await executeTool(call, toolEnv!);
          toolTrace.push(out.label || call.name);
          trace.push(`工具轮 ${round + 1}：${out.label || call.name}`);
          if (out.planItem) {
            const keyOf = (x: any) => {
              const t = String(x?.['表'] ?? x?.table ?? '').trim();
              return (toolEnv && resolveToolTable(toolEnv, t)?.tableId) || t;
            };
            const i = proposed.findIndex((p) => keyOf(p) === keyOf(out.planItem));
            if (i >= 0) proposed[i] = out.planItem; else proposed.push(out.planItem);
          }
          msgs = [
            ...msgs,
            { role: 'assistant', content },
            { role: 'user', content: `【工具结果｜${call.name}】${JSON.stringify(out.result)}\n${out.result?.['提示'] || '继续核对；全部核对完成后输出覆盖所有该写表的最终「写入计划」JSON 代码块。'}` },
          ];
          continue;
        }
        // 模型直接给了最终计划、却把 Skill 点名的表留空（线上真实表现：写「跳过原因：当日无数据」）：
        // 系统按后台绑定权限主动读一次这些表的真实记录回灌，再给模型一轮复核机会。
        // 字段仍完全由 Agent 按 Skill 决定，系统不造字段、不改计划结构。
        if (!call && toolEnv && skillTbls.length && round < maxRounds && reviewRounds < 1) {
          const need = this.tablesNeedingReview(content, skillTbls, toolEnv);
          if (need.length) {
            reviewRounds++;
            const parts: string[] = [];
            for (const t of need.slice(0, 2)) {
              const args: Record<string, any> = { 表: t.tableId, 上限: 30 };
              if (reviewFrom && reviewTo) { args['日期从'] = reviewFrom; args['日期到'] = reviewTo; }
              const out = await executeTool({ name: 'query_records', args }, toolEnv!);
              toolTrace.push(out.label || `自动复核 ${t.name}`);
              trace.push(`复核轮 ${reviewRounds}：${out.label || t.name}`);
              parts.push(`【${t.name}（${t.tableId}）真实记录】${JSON.stringify(out.result)}`);
            }
            msgs = [
              ...msgs,
              { role: 'assistant', content },
              { role: 'user', content: `【系统自动读表复核】上一轮写入计划把下面这些 Skill 点名的表留空了，系统已按后台绑定权限读出真实记录：\n${parts.join('\n')}\n请按管理员 Skill 的规则重新核对：匹配到记录就在写入计划里给该表填「字段」（只填该表真实可写列、严格按 Skill 要求）；确实条件不成立才写「字段」:{}，并在「跳过原因」里引用上面的记录写明依据。回答末尾输出覆盖全部该写表的完整「写入计划」JSON 代码块。` },
            ];
            continue;
          }
        }
        // v2.8.84 理解自检：模型给出最终计划后，按系统已掌握的确定性事实检查「理解是否走偏」。
        // 只把问题清单回灌一轮让模型自己改，不拦截、不改写、不补字段（写什么仍由 Skill / Agent 决定）。
        if (!call && toolEnv && round < maxRounds && fixRounds < 1) {
          const chk = checkWritePlan(content, { tables: toolEnv.tables, columns: columnMap, bizDate });
          selfCheck = chk;
          if (!chk.ok) {
            fixRounds++;
            trace.push(`理解自检：发现 ${chk.problems.length} 处，回灌 1 轮`);
            toolTrace.push(`自检复核（${chk.problems.length} 处）`);
            msgs = [
              ...msgs,
              { role: 'assistant', content },
              { role: 'user', content: `【系统写入计划自检（只提示，不改你的计划）】上一轮计划有 ${chk.problems.length} 处与系统掌握的事实不符：\n${chk.problems.map((p, i) => `${i + 1}. ${p}`).join('\n')}\n请按管理员 Skill 重新核对，并自己重新输出完整的「写入计划」JSON 代码块（覆盖全部该写表）；写几张表、写哪些字段仍由你按 Skill 决定，系统不会替你改或补。` },
            ];
            continue;
          }
        } else if (!call) {
          // 轮数用尽 / 已复核过：自检结果仍要对应最终回复，供界面显示
          selfCheck = checkWritePlan(content, { tables: toolEnv?.tables || [], columns: columnMap, bizDate });
        }
        break;
      }
      // 工具阶段累积的写入计划并入最终回复：Agent 自己输出计划时以其为准并补齐缺表；
      // 只调了 propose_write 没再输出计划时，按提议项组装（字段完全来自 Agent，系统不造字段）。
      if (proposed.length) {
        const obj = extractToolJson(content);
        const own: any[] = obj && Array.isArray(obj['写入计划']) ? [...obj['写入计划']] : [];
        const keyOf = (x: any) => {
          const t = String(x?.['表'] ?? x?.table ?? '').trim();
          return (toolEnv && resolveToolTable(toolEnv, t)?.tableId) || t;
        };
        for (const p of proposed) if (!own.some((x) => keyOf(x) === keyOf(p))) own.push(p);
        content += `\n\n\`\`\`json\n${JSON.stringify({ 写入计划: own })}\n\`\`\``;
        selfCheck = checkWritePlan(content, { tables: toolEnv?.tables || [], columns: columnMap, bizDate });
      } else if (parseToolCall(content)) {
        // 轮数用尽时模型仍在调工具：不要把工具调用 JSON 当成给用户的回复。
        content += '\n\n⚠️ 本次工具核对轮数已用尽，尚未给出写入计划。请再发一次对账内容，或到「系统设置 → 对账 Agent 工具轮数」调高上限后重试。';
      }
      await this.audit.log('对账 Agent 对话', 'reconcile', { userId: user.id, storeId: body.storeId, ip: req.ip });
      return { ok: true, content, model, ledgerFields, toolTrace, selfCheck };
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

  /** 当前门店绑定多维表格的全部子表与可写真实列：Skill 决定写哪几张表，系统只提供环境信息。 */
  private async tableContext(binding: any): Promise<{
    tables: { tableId: string; name: string }[];
    columns: Record<string, string[]>;
  }> {
    const tables = await this.feishu.listTables(binding);
    const columns: Record<string, string[]> = {};
    for (const t of tables) {
      try {
        const types = await this.feishu.listFieldTypes(binding, t.tableId);
        columns[t.tableId] = Object.keys(types).filter((k) => this.feishu.isWritableFieldType(types[k]));
      } catch { columns[t.tableId] = []; }
    }
    return { tables, columns };
  }

  /**
   * 管理员 Skill 提示词里点名、且当前门店绑定表格里真实存在的表（含可写列）。
   * 例：Skill 写「固定写 2 张表…只有涉及港行才写第 3 张预约表」并给出 DAILY_TABLE/SUM_TABLE/
   * RESERVATION_TABLE 三个 ID，这里就解析出这 3 张表。清单来自 Skill 文本本身，不是后台限定。
   */
  private async skillTables(binding: any, ctx?: { tables: { tableId: string; name: string }[]; columns: Record<string, string[]> }) {
    const c = ctx || await this.tableContext(binding);
    let prompt = '';
    try {
      const [scene] = await db.select().from(schema.aiScenes).where(eq(schema.aiScenes.sceneCode, 'reconcile')).limit(1);
      prompt = String((scene as any)?.systemPrompt || '');
    } catch { return []; }
    const out: { tableId: string; name: string; columns: string[] }[] = [];
    const seen = new Set<string>();
    for (const ref of skillTableRefs(prompt)) {
      const hit = c.tables.find((t) => ref.id && t.tableId === ref.id)
        || c.tables.find((t) => ref.name && (t.name === ref.name || t.name.trim() === ref.name))
        || c.tables.find((t) => ref.name && (t.name.includes(ref.name) || ref.name.includes(t.name)));
      if (hit && !seen.has(hit.tableId)) {
        seen.add(hit.tableId);
        out.push({ tableId: hit.tableId, name: hit.name, columns: c.columns[hit.tableId] || [] });
      }
    }
    return out;
  }

  /**
   * 找出最终回复的写入计划里被「留空 / 漏列」的 Skill 点名表。
   * 只用于触发系统自动读表复核，不替 Agent 决定写什么字段，也不改写入计划。
   */
  private tablesNeedingReview(
    content: string,
    skillTbls: { tableId: string; name: string }[],
    env: ToolEnv,
  ): { tableId: string; name: string }[] {
    let items: WriteItem[] = [];
    try { items = parseWritePlan(extractToolJson(content) || {}); } catch { return []; }
    const withFields = new Set<string>();
    for (const it of items) {
      if (!Object.keys(it.fields || {}).length) continue;
      const hit = resolveToolTable(env, it.table);
      if (hit) withFields.add(hit.tableId);
    }
    return skillTbls.filter((t) => !withFields.has(t.tableId));
  }

  /** 把计划里的「匹配」列对齐到该表真实列（精确优先，其次包含匹配）；不做业务列名限定。 */
  private resolveMatchKey(matchKey: string, types: Record<string, number>, dateKey: string): string {
    const k = String(matchKey || '').trim();
    if (!k) return dateKey;
    const names = Object.keys(types);
    if (names.includes(k)) return k;
    const trimmed = names.find((n) => n.trim() === k);
    if (trimmed) return trimmed;
    return names.find((n) => n.includes(k) || k.includes(n)) || dateKey;
  }

  /** 把计划里的「表」按表 ID / 表名解析成真实子表；不做任何张数或白名单限制。 */
  private resolvePlanItems(items: WriteItem[], tables: { tableId: string; name: string }[]) {
    return items.map((item) => {
      const key = String(item.table || '').trim();
      const hit = tables.find((t) => t.tableId === key)
        || tables.find((t) => t.name === key)
        || tables.find((t) => t.name.trim() === key)
        // AI 偶尔把表名写成「门店每日台账（tbl...）」，仍按包含关系认出，不误判成漏表
        || tables.find((t) => key && (key.includes(t.tableId) || key.includes(t.name) || t.name.includes(key)));
      return { item, tableId: hit?.tableId || '', tableName: hit?.name || '', error: hit ? '' : `写入计划里的表「${key || '未填写表名'}」不在当前门店绑定的多维表格中` };
    });
  }

  /** 从计划项字段里取业务日期（日期列可能叫「预约日期」「开始日期」等，不做列名限定）。 */
  private planDate(fields: Record<string, any>, fallback: string): string {
    for (const v of Object.values(fields || {})) {
      if (typeof v !== 'string' && typeof v !== 'number') continue;
      const s = String(v).trim();
      if (/^\d{10,13}$/.test(s)) { const d = this.feishu.dateCellToYMD(s); if (d) return d; continue; }
      const d = extractDate({ 日期: s });
      if (d) return d;
    }
    return fallback || '';
  }

  /**
   * 生成某张目标表真正可写的 fields：预览与确认写入共用同一口径，避免两处漂移。
   *
   * 只做飞书列类型转换（数字列收数字、文本列收字符串、日期列收时间戳、占位值跳过），
   * **不改字段名、不补固定列、不做别名映射、不强制写门店/日期、不按角色挑表**——
   * 写哪张表、写哪些字段全部由管理员 Skill 输出的「写入计划」决定。
   */
  private async normalizeTableFields(binding: any, tid: string, rawFields: Record<string, any>) {
    const [types, sampleRows] = await Promise.all([
      this.feishu.listFieldTypes(binding, tid),
      this.feishu.listRecords(binding, tid, 500),
    ]);
    // 老表日期列用 10 位秒戳、新表用 13 位毫秒：读样本判断，读不到默认毫秒。
    const dateSamples: any[] = [];
    for (const r of sampleRows.slice(0, 20)) {
      for (const [k, v] of Object.entries(r?.fields || {})) {
        if (types[k] === 5 && typeof v === 'number') dateSamples.push(v);
      }
    }
    const dateSeconds = dateSamples.some((v) => /^\d{10}$/.test(String(v).trim()));
    const norm = normalizeFeishuFields(this.feishu, rawFields || {}, types, null,
      { seconds: dateSeconds, skipEmpty: true });
    return {
      types, fields: norm.fields, skipped: norm.skipped, dateSeconds,
      dateKey: (['日期', 'date', '对账日期', '开始日期'].find((k) => k in types) || '')
        || Object.keys(types).find((k) => Number(types[k]) === 5) || '',
      attachKey: this.feishu.attachmentColumn(types),
    };
  }

  /**
   * 预览与真正写入共用的唯一口径：
   * - 有写入计划（Skill 驱动）：严格按计划逐表执行，计划的张数、字段、匹配列、操作、工单图全部照办；
   * - 没有计划（旧 Skill 兼容）：扁平字段按真实列名写已绑定目标表，同样不做别名/固定列/角色限定。
   */
  private async resolveWritePlans(binding: any, body: {
    plan?: any; fields?: Record<string, any>; date?: string; imageCount?: number; text?: string;
  }) {
    const imageCount = Math.max(0, Math.min(9, Number(body.imageCount || 0) || 0));
    const fallbackDate = String(body.date || extractDate(body.fields || {}) || '').trim();
    // 业务日以用户报账原文为准，AI 计划里的时间戳只作参考；两者不一致时以原文纠正。
    const bizDate = extractBizDate(body.text || '') || extractDate(body.fields || {}) || fallbackDate;
    const effectiveDate = bizDate || fallbackDate;
    const bizMs = bizDateMs(effectiveDate);
    const dateFixes: string[] = [];
    const ctx = await this.tableContext(binding);
    const aiItems = parseWritePlan(body.plan);
    const usePlan = aiItems.length > 0;
    // Skill 文本点名的表清单：AI 漏列时补成「骨架计划项」，保证写几张表由 Skill 说了算，
    // 而不是被 AI 偷懒只列一张就少写。骨架项字段为空，绝不会写入/新增空壳行。
    const skillTbls = await this.skillTables(binding, ctx);
    const items = usePlan ? [...aiItems] : [];
    const missingTables: { tableId: string; name: string }[] = [];
    if (usePlan) {
      const covered = new Set<string>();
      for (const it of aiItems) {
        const k = String(it.table || '').trim();
        const hit = ctx.tables.find((t) => t.tableId === k)
          || ctx.tables.find((t) => t.name === k || t.name.trim() === k)
          || ctx.tables.find((t) => k && (k.includes(t.tableId) || k.includes(t.name) || t.name.includes(k)));
        if (hit) covered.add(hit.tableId);
      }
      for (const t of skillTbls) {
        if (covered.has(t.tableId)) continue;
        missingTables.push({ tableId: t.tableId, name: t.name });
        items.push({ table: t.tableId, fields: {}, action: 'update', matchKey: '', images: false, imageColumn: '', fromSkill: true });
      }
    }
    const plans: any[] = [];
    if (usePlan) {
      for (const r of this.resolvePlanItems(items, ctx.tables)) {
        if (r.error) {
          plans.push({ tableId: '', tableName: r.item.table, ok: false, error: r.error, item: r.item, fields: {}, skipped: [] });
          continue;
        }
        try {
          const built = await this.normalizeTableFields(binding, r.tableId, r.item.fields);
          // 日期纠偏：AI 常把业务日算成错误毫秒戳（如 12/21 → 12/23 02:40）。
          // 只纠正该表的主业务日期列，周月汇总的「开始/结束日期」是周期边界，绝不动。
          const dateCol = BIZ_DATE_COLS.includes(built.dateKey) && Number(built.types[built.dateKey]) === 5
            ? built.dateKey : '';
          if (bizMs && dateCol) {
            const want = built.dateSeconds ? Math.floor(bizMs / 1000) : bizMs;
            const cur = built.fields[dateCol];
            if (Number(cur) !== want) {
              if (cur !== undefined && cur !== null && cur !== '') {
                dateFixes.push(`「${r.tableName || r.tableId}」${dateCol}：${this.feishu.dateCellToYMD(cur) || cur} → ${effectiveDate}`);
              }
              built.fields[dateCol] = want;
            }
          }
          const attachNames = this.feishu.attachmentColumns(built.types);
          const wanted = String(r.item.imageColumn || '').trim();
          const imageCol = wanted
            ? (attachNames.find((n) => n === wanted) || attachNames.find((n) => n.includes(wanted)) || built.attachKey)
            : built.attachKey;
          const wantImages = !!r.item.images && imageCount > 0;
          plans.push({
            tableId: r.tableId, tableName: r.tableName, ok: true,
            action: r.item.action, item: r.item,
            fields: built.fields, types: built.types, skipped: built.skipped, matched: [],
            dateKey: built.dateKey,
            matchKey: this.resolveMatchKey(r.item.matchKey, built.types, built.dateKey),
            // 按业务日找已有行，避免 AI 算错时间戳时把账写到别的日期行上
            matchDate: bizDate || this.planDate(r.item.fields, effectiveDate),
            attachKey: wantImages ? imageCol : '',
            attachColumns: r.item.images ? this.feishu.attachmentColumns(built.types) : [],
            attachSkipReason: r.item.images && !imageCol ? this.feishu.attachmentSkipReason(built.types) : '',
            images: !!r.item.images, imageCount: wantImages && imageCol ? imageCount : 0,
            fromSkill: !!r.item.fromSkill,
            // 空字段不写：既防「插入空壳行」，也让 Skill 点名但本次无需写的表（如由系统
            // 自动重算的周月汇总）明确出现在方案里，用户不会误以为少写了表。
            skippedWhole: !Object.keys(built.fields).length && !(wantImages && imageCol),
            skipReason: r.item.skipReason || '',
            reason: !Object.keys(built.fields).length
              // AI 自己在计划项里写的「跳过原因」优先展示，用户能直接看到它判断的依据。
              ? (r.item.skipReason
                || (r.item.fromSkill
                  ? 'Skill 点名了这张表，但本次 AI 没有给出该表字段，系统不造字段、不写空行（周月汇总类表由系统自动重算）'
                  : '写入计划里这张表没有有效字段，本次不写入'))
              : '',
          });
        } catch (e: any) {
          plans.push({ tableId: r.tableId, tableName: r.tableName, ok: false, error: e?.message || '读取子表字段失败', item: r.item, fields: {}, skipped: [] });
        }
      }
    } else {
      const targetIds = await this.feishu.reconcileTargetTables(binding);
      const ledgerId = await this.feishu.resolveLedgerTable(binding).catch(() => '');
      const attachTable = this.feishu.imageAttachTable(binding, targetIds, ledgerId);
      for (const tid of targetIds) {
        try {
          const built = await this.normalizeTableFields(binding, tid, body.fields || {});
          const isAttach = tid === attachTable;
          const wantImages = isAttach && imageCount > 0;
          plans.push({
            tableId: tid, tableName: ctx.tables.find((t) => t.tableId === tid)?.name || '', ok: true,
            action: 'upsert', item: null,
            fields: built.fields, types: built.types, skipped: built.skipped, matched: [],
            dateKey: built.dateKey, matchKey: built.dateKey, matchDate: effectiveDate,
            attachKey: wantImages ? built.attachKey : '',
            attachColumns: isAttach ? this.feishu.attachmentColumns(built.types) : [],
            attachSkipReason: isAttach && !built.attachKey ? this.feishu.attachmentSkipReason(built.types) : '',
            images: isAttach, imageCount: wantImages && built.attachKey ? imageCount : 0,
            fromSkill: false,
            skippedWhole: !Object.keys(built.fields).length && !(wantImages && built.attachKey),
            reason: !Object.keys(built.fields).length ? '这张表没有匹配到有效字段，本次不写入' : '',
          });
        } catch (e: any) {
          plans.push({ tableId: tid, tableName: ctx.tables.find((t) => t.tableId === tid)?.name || '', ok: false, error: e?.message || '读取子表字段失败', fields: {}, skipped: [] });
        }
      }
    }
    return { plans, usePlan, imageCount, fallbackDate, bizDate: effectiveDate, dateFixes, tables: ctx.tables, skillTables: skillTbls, missingTables };
  }

  /**
   * 写入前预览：把 Skill 写入计划（或旧格式字段）规整成每张表真正要写的 fields。
   * 供前端「反馈确认」展示——先给用户看一眼，确认才真正写入。
   */
  @Post('preview')
  @RequirePerm('reconcile', PERM.EDIT)
  async preview(@Req() req: Request, @Body() body: {
    storeId?: string; date: string; revenue?: string | number;
    fields?: Record<string, any>; plan?: any; result?: string; text?: string;
    images?: string[]; imageCount?: number;
  }) {
    const imageCount = Math.max(0, Math.min(9, Number(body.imageCount ?? (Array.isArray(body.images) ? body.images.length : 0)) || 0));
    const storeId = !body.storeId || body.storeId === 'all' ? '' : body.storeId;
    const binding = await this.binding(storeId);
    const storeLabel = await this.storeName(storeId);
    const { plans, usePlan, skillTables, missingTables, bizDate, dateFixes } = await this.resolveWritePlans(binding, {
      plan: body.plan, fields: body.fields, date: body.date, imageCount, text: body.text,
    });
    const imageTable = plans.find((p) => p.images && p.attachKey);
    return {
      ok: true, date: bizDate || body.date || extractDate(body.fields || {}),
      bizDate, dateFixes, storeName: storeLabel,
      // 前端只展示必要字段，不把 types/大对象带回浏览器
      plans: plans.map((p: any) => ({
        tableId: p.tableId, tableName: p.tableName, ok: p.ok, error: p.error || '',
        action: p.action || 'upsert', fields: p.fields, matched: p.matched || [], skipped: p.skipped || [],
        dateKey: p.dateKey || '', matchKey: p.matchKey || '', matchDate: p.matchDate || '',
        attachKey: p.attachKey || '', imageCount: p.imageCount || 0,
        attachColumns: p.attachColumns || [], attachSkipReason: p.attachSkipReason || '',
        fromSkill: !!p.fromSkill, skippedWhole: !!p.skippedWhole, reason: p.reason || '', skipReason: p.skipReason || '',
      })),
      skillDriven: usePlan,
      skillTableCount: skillTables.length,
      skillTables: skillTables.map((t) => ({ tableId: t.tableId, name: t.name })),
      missingTables,
      imageAttachTable: imageTable?.tableId || '',
      imageAttachTableName: imageTable?.tableName || '',
      imageAttachMissing: !!imageTable?.images && !imageTable.attachKey,
    };
  }

  /** 确认保存：写本地 MySQL + 严格按 Skill 写入计划写入表；同一日期覆盖而非叠加。 */
  @Post('sync')
  @RequirePerm('reconcile', PERM.EDIT)
  async sync(@Req() req: Request, @Body() body: {
    storeId?: string; date: string; revenue?: string | number;
    fields?: Record<string, any>; plan?: any; result?: string; text?: string; hasImage?: boolean;
    images?: string[]; autoRollup?: boolean;
  }) {
    const user = (req as any).authUser as AuthUser;
    if (!body.date) throw new BadRequestException('请填写对账日期');
    const storeId = !body.storeId || body.storeId === 'all' ? '' : body.storeId;
    // 业务日以报账原文为准：前端日期框已自动同步，这里再兜一层，防止旧缓存前端传错日期。
    const bizDate = extractBizDate(body.text || '') || body.date;
    const effectiveDate = bizDate || body.date;
    const ymd = this.feishu.dateCellToYMD(effectiveDate) || effectiveDate;
    const payload: any = {
      date: effectiveDate,
      revenue: body.revenue || '',
      fields: body.fields || {},
      plan: body.plan || null,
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
        .set({ title: `对账 ${effectiveDate}`, payload: JSON.stringify(payload), updatedAt: Date.now() })
        .where(eq(schema.bizRecords.id, id));
    } else {
      await db.insert(schema.bizRecords).values({
        id, tenantId: user.tenantId || '', storeId, bizType: 'reconcile',
        title: `对账 ${effectiveDate}`, payload: JSON.stringify(payload),
        status: 'active', createdAt: Date.now(), updatedAt: Date.now(),
      });
    }

    const results: any[] = [];
    let syncError = '';
    // 本次对账上传的手抄工单图：base64 dataURL，只上传一次，token 复用到计划里标注「工单图」的表。
    const images = Array.isArray(body.images) ? body.images.slice(0, 9) : [];
    let imageTokens: { file_token: string }[] | null = null;
    let imageErrors: string[] = [];
    let imageUploaded = 0;
    const attachSkipReasons: string[] = [];
    let imageAttachTable = '';
    try {
      const binding = await this.binding(storeId);
      const { plans, usePlan, bizDate: planBizDate, dateFixes } = await this.resolveWritePlans(binding, {
        plan: body.plan, fields: body.fields, date: effectiveDate, imageCount: images.length, text: body.text,
      });
      imageAttachTable = plans.find((p) => p.images && p.attachKey)?.tableId || '';
      // 留痕里记下系统采用的业务日与日期纠偏明细，方便事后核对
      payload.bizDate = planBizDate;
      payload.dateFixes = dateFixes;
      if (images.length && !plans.some((p) => p.images)) {
        attachSkipReasons.push(usePlan
          ? '工单图未写入：本次 Skill 写入计划里没有任何一项标注「工单图: true」，请在对账 Skill 里明确写图要存到哪张表。'
          : '工单图未写入：附件目标表（默认「门店每日台账」）不在「对账写入目标表」里，请到「系统设置 → 门店表格绑定」勾选，或改「工单图写入表」。');
      }
      for (const p of plans) {
        const tid = p.tableId;
        let recordId = '';
        let action = '';
        let error = '';
        let reason = '';
        const skipped: string[] = p.skipped || [];
        try {
          if (!p.ok) throw new Error(p.error || '写入计划解析失败');
          // Skill 点名但本次没有有效字段的骨架表：不写、不新增空壳行，但在结果里明确列出，
          // 这样用户看得到「Skill 要求的三张表」各自的状态，不会再以为漏写了。
          if (p.skippedWhole) {
            results.push({ tableId: tid, tableName: p.tableName || '', ok: true, recordId: '', action: 'skipped',
              error: '', reason: p.reason || '本次没有有效字段，按计划不写入', skipped, imageUploaded });
            continue;
          }
          const fields: Record<string, any> = { ...(p.fields || {}) };
          // 附件列只在该计划项标注「工单图」时检查/写入，不再逐表报「该表没有附件列」。
          if (p.images && !p.attachKey && images.length) {
            attachSkipReasons.push(`【${p.tableName || tid}】${p.attachSkipReason || '没有可用于存工单图的附件列'}`);
          }
          if (p.attachKey && images.length) {
            if (imageTokens === null) {
              const up = await this.feishu.uploadReconcileImages(binding, images);
              imageTokens = up.tokens;
              imageUploaded = up.uploaded;
              imageErrors = up.errors;
              if (imageErrors.length) console.warn('[reconcile] 工单图上传部分失败：', imageErrors.join('；'));
            }
            if (imageTokens.length) fields[p.attachKey] = imageTokens;
          }
          // 幂等：按计划指定的「匹配」列找已有行；有就更新，没有就按计划操作新增/跳过。
          // 不再按「台账/非台账」角色限制谁能新增——Skill 要写几张表就写几张。
          const matchDate = p.matchDate || ymd;
          const existId = p.action === 'create' ? '' : await this.feishu.findRecordIdByDate(binding, tid, p.matchKey, matchDate);
          if (existId) {
            await this.feishu.updateRecord(binding, tid, existId, fields);
            recordId = existId;
            action = 'updated';
          } else if (p.action === 'update') {
            action = 'skipped';
            reason = `按 Skill 写入计划只更新已有行，但没在「${p.matchKey || '匹配列'}」里找到 ${matchDate} 对应的行`;
          } else {
            recordId = await this.feishu.createRecord(binding, tid, fields);
            action = 'created';
          }
        } catch (e: any) {
          error = e?.message || '写入失败';
        }
        results.push({ tableId: tid, tableName: p.tableName || '', ok: !!recordId || action === 'updated' || action === 'skipped', recordId, action, error, reason, skipped, imageUploaded });
      }
      if (results.some((r) => !r.ok)) {
        syncError = results.filter((r) => !r.ok).map((r) => `${r.tableName || r.tableId}：${r.error}`).join('；');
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
   * 按报账原文业务日纠正「最近一次写入」的日期（历史脏数据恢复）。
   * 历史上 AI 把业务日算成错误毫秒戳时会新增一行错误日期（如 21 号账写到 23 号）；
   * 这里只改台账里那一行的日期列，不删行、不动金额与其它字段，周月汇总随后自动重算。
   */
  @Post('repair-date')
  @RequirePerm('reconcile', PERM.EDIT)
  async repairDate(@Req() req: Request, @Body() body: { storeId?: string; date?: string; recordId?: string; scanOnly?: boolean }) {
    const user = (req as any).authUser as AuthUser;
    const storeId = !body.storeId || body.storeId === 'all' ? '' : body.storeId;
    const rows = await db.select().from(schema.bizRecords)
      .where(and(eq(schema.bizRecords.bizType, 'reconcile'), eq(schema.bizRecords.storeId, storeId)))
      .limit(500);
    if (!rows.length) return { ok: false, changed: 0, message: '没有找到本地对账留痕' };
    // 扫描全部留痕，找「留痕日期 ≠ 报账原文业务日」的历史脏数据。
    // 只看最近一条会失效：最近一条常常已是正确写入，按钮直接返回「无需修复」，
    // 而之前写错的那条（例如 12-23 那行 21 号的账）永远修不到。
    const want = String(body.date || '').trim();
    const parsed = rows.map((r: any) => {
      let p: any = {};
      try { p = JSON.parse(r.payload || '{}'); } catch { /* 空 payload 也继续用文本提取 */ }
      return {
        row: r, payload: p,
        bizDate: extractBizDate(String(p.text || '')),
        wrongDate: this.feishu.dateCellToYMD(p.date) || String(p.date || ''),
      };
    });
    const candidates = parsed
      .filter((x: any) => x.bizDate && x.wrongDate && x.bizDate !== x.wrongDate)
      .sort((a: any, b: any) => Number(b.row.updatedAt || 0) - Number(a.row.updatedAt || 0));
    const list = candidates.slice(0, 20).map((x: any) => ({
      id: x.row.id, from: x.wrongDate, to: x.bizDate, updatedAt: Number(x.row.updatedAt || 0),
    }));
    if (body.scanOnly) return {
      ok: true, changed: 0, candidates: list, remaining: list.length,
      message: list.length ? `扫描完成：发现 ${list.length} 条「留痕日期与报账原文业务日不一致」的记录（按时间从近到远列出）` : '扫描完成：没有发现日期写错的留痕',
    };
    const target = body.recordId ? parsed.find((x: any) => x.row.id === body.recordId) : candidates[0];
    if (!target) return {
      ok: false, changed: 0, candidates: list, remaining: list.length,
      message: body.recordId ? '没找到指定的对账留痕' : '扫描全部本地留痕，没有发现「留痕日期与报账原文业务日不一致」的记录，无需修复',
    };
    const { row: latest, payload } = target;
    const bizDate = want || target.bizDate;
    const wrongDate = target.wrongDate;
    if (!bizDate) return { ok: false, changed: 0, candidates: list, remaining: list.length, message: '该留痕的报账原文里没能提取业务日期，请在调用时显式指定 date' };
    if (bizDate === wrongDate) return { ok: true, changed: 0, bizDate, wrongDate, candidates: list, remaining: list.length, message: `留痕日期已是 ${bizDate}，无需修复` };
    const binding = await this.binding(storeId);
    const tableId = await this.feishu.resolveLedgerTable(binding);
    const built = await this.normalizeTableFields(binding, tableId, {});
    const dateCol = BIZ_DATE_COLS.includes(built.dateKey) ? built.dateKey : '';
    if (!dateCol) return { ok: false, changed: 0, bizDate, wrongDate, candidates: list, remaining: list.length, message: '没找到台账的主业务日期列，请在飞书里手动核对' };
    const results = Array.isArray(payload.feishuResults) ? payload.feishuResults : [];
    const ledgerHit = results.find((r: any) => r.tableId === tableId && (r.action === 'created' || r.action === 'updated') && r.recordId);
    const recordId = String(ledgerHit?.recordId || await this.feishu.findRecordIdByDate(binding, tableId, dateCol, wrongDate) || '');
    if (!recordId) return { ok: false, changed: 0, bizDate, wrongDate, candidates: list, remaining: list.length, message: `没找到日期为 ${wrongDate} 的错误台账行，可能已手动修复` };
    // 目标日已有行时不覆盖，避免把正确数据冲掉
    const targetId = await this.feishu.findRecordIdByDate(binding, tableId, dateCol, bizDate);
    if (targetId && targetId !== recordId) {
      return { ok: false, changed: 0, bizDate, wrongDate, recordId, candidates: list, remaining: list.length, message: `${bizDate} 已有台账行（${targetId}），为避免覆盖，请在飞书里核对后手动删除 ${wrongDate} 那行` };
    }
    const ms = bizDateMs(bizDate);
    const val = built.dateSeconds ? Math.floor(ms / 1000) : ms;
    await this.feishu.updateRecord(binding, tableId, recordId, { [dateCol]: val });
    payload.date = bizDate;
    payload.dateRepair = { from: wrongDate, to: bizDate, recordId, at: Date.now() };
    await db.update(schema.bizRecords)
      .set({ title: `对账 ${bizDate}`, payload: JSON.stringify(payload), updatedAt: Date.now() })
      .where(eq(schema.bizRecords.id, latest.id));
    await this.audit.log('按业务日纠正对账写入日期', 'reconcile',
      { userId: user.id, storeId, ip: req.ip }, 'success', latest.id);
    let rollup: any = null;
    try {
      const r: any = await this.rollup(req, { storeId, month: bizDate.slice(0, 7) });
      rollup = { ok: r.ok !== false, month: r.month || bizDate.slice(0, 7), updated: r.updated || 0, created: r.created || 0 };
    } catch (e: any) { rollup = { ok: false, error: e?.message || '当月汇总重算失败' }; }
    return {
      ok: true, changed: 1, bizDate, wrongDate, recordId, tableId, dateCol, rollup,
      candidates: list.filter((x: any) => x.id !== latest.id),
      remaining: Math.max(0, candidates.length - 1),
      message: `已把「${wrongDate}」那行的日期改为「${bizDate}」，金额与其它字段未改动；${bizDate.slice(0, 7)} 的周月汇总已自动重算`,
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
