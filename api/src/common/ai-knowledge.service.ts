import { Injectable } from '@nestjs/common';
import { db, schema } from '../db';
import { FeishuService } from './feishu.service';

/**
 * AI 助手 / 自媒体 AI 的统一知识库（v2.8.59 建，v2.8.61 改为「按用户提示检索调用」）。
 *
 * 契约：
 * - 配置由公司总管理员在「系统设置 → AI 知识库」里选一个门店 + 多选该门店飞书表格的子表，
 *   存 platform_settings.ai_kb_config JSON：{ storeId, tableIds }。MySQL 只存「房间号」。
 * - 知识条目本身永远留在飞书，只在 AI 调用时读进内存，拼成提示词上下文，不落 MySQL、不写快照。
 * - 覆盖 /api/ai-config/chat 的 scene=assistant 与 scene=social：AI 助手、自媒体 AI 工作台的
 *   AI 助手 / 素材生成工坊 / 互动回复建议 / 所有自动选用 Skill 共用这一份绑定，无需逐个配。
 * - v2.8.61：不再把候选行整段塞进提示词，而是拿「本轮用户提示」做关键词打分，只注入命中的片段；
 *   这样用户问什么就读什么，知识表变大也不会拖慢生成，前端还能显示命中条数。
 * - 读取失败 / 超时一律静默降级为「没有知识库」，绝不影响正常生成（用户被超时问题坑过）。
 */

export interface AiKbConfig { storeId: string; tableIds: string[] }
export interface AiKbContext {
  text: string;
  /** 管理员绑定的来源子表（全部，不等于本次命中） */
  tables: string[];
  /** 本次注入片段所属子表 */
  hitTables: string[];
  /** 本次注入的行数 */
  rows: number;
  /** 候选总行数 */
  total: number;
  chars: number;
  /** 按用户提示真正命中的行数（0 = 没找到相关资料） */
  matched: number;
  cached: boolean;
  query: string;
  error?: string;
}
interface KbRow { table: string; line: string }

const MAX_TABLES = 10;
const MAX_ROWS_PER_TABLE = 40;
const MAX_TOTAL_ROWS = 120;
const MAX_CHARS = 8000;
/** 单轮最多注入 24 行 / 4000 字，避免提示词膨胀拖慢响应 */
const MAX_HITS = 24;
const MAX_HIT_CHARS = 4000;
const CACHE_TTL = 5 * 60 * 1000;
const EMPTY: AiKbContext = {
  text: '', tables: [], hitTables: [], rows: 0, total: 0, chars: 0,
  matched: 0, cached: false, query: '',
};

function cleanList(v: any): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => String(x ?? '').trim()).filter((s) => s && s.length <= 64))].slice(0, MAX_TABLES);
}

/** 把用户提示切成检索词元：英文/数字词 + 中文串本身 + 中文 2-gram。 */
function tokenize(q: string): string[] {
  const s = String(q || '').toLowerCase().replace(/\s+/g, ' ').slice(0, 500);
  const out = new Set<string>();
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) out.add(m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const seg = m[0];
    if (seg.length <= 12) out.add(seg);
    for (let i = 0; i + 2 <= seg.length; i++) out.add(seg.slice(i, i + 2));
  }
  return [...out].slice(0, 40);
}

@Injectable()
export class AiKnowledgeService {
  /** 缓存的是结构化候选行，检索在内存里做，换问题不用重打飞书。 */
  private cache = new Map<string, { at: number; rows: KbRow[]; tables: string[] }>();

  constructor(private readonly feishu: FeishuService) {}

  /** 读管理员配置；坏数据按空处理，不影响其它模块。 */
  async config(): Promise<AiKbConfig> {
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let raw: any = {};
    try { raw = JSON.parse(row?.aiKbConfig || '{}') || {}; } catch { raw = {}; }
    return { storeId: String(raw.storeId || '').trim(), tableIds: cleanList(raw.tableIds) };
  }

  /** 飞书单元格可能是富文本/多选/对象，统一成短文本。 */
  private flat(v: any): string {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.map((x) => this.flat(x)).filter(Boolean).join('、');
    if (typeof v === 'object') {
      // 附件字段（file_token）不是知识正文，跳过避免把一串 token 塞进提示词
      if (v.file_token || v.tmp_url) return '';
      return String(v.text ?? v.value ?? v.name ?? '');
    }
    return String(v);
  }

  /** 拉一次飞书候选行并缓存 5 分钟；单表失败不影响其它子表。 */
  private async candidates(cfg: AiKbConfig, key: string): Promise<{ rows: KbRow[]; tables: string[]; cached: boolean; error?: string }> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) return { rows: hit.rows, tables: hit.tables, cached: true };

    const bindings = await db.select().from(schema.storeFeishuBindings);
    const binding = bindings.find((b) => b.storeId === cfg.storeId);
    if (!binding) return { rows: [], tables: [], cached: false, error: '知识库门店尚未绑定飞书表格' };
    let names = new Map<string, string>();
    try { names = new Map((await this.feishu.listTables(binding)).map((t) => [t.tableId, t.name])); }
    catch { /* 取不到表名就用 table_id，不影响正文 */ }

    const rows: KbRow[] = [];
    const tables: string[] = [];
    let chars = 0;
    for (const tableId of cfg.tableIds) {
      if (rows.length >= MAX_TOTAL_ROWS || chars >= MAX_CHARS) break;
      let records: any[];
      try { records = await this.feishu.listRecords(binding, tableId, 100); }
      catch { continue; }
      const name = names.get(tableId) || tableId;
      tables.push(name);
      for (const rec of records.slice(0, MAX_ROWS_PER_TABLE)) {
        if (rows.length >= MAX_TOTAL_ROWS || chars >= MAX_CHARS) break;
        const cells = Object.entries(rec?.fields || {})
          .map(([label, value]) => {
            const text = this.flat(value).replace(/\s+/g, ' ').trim().slice(0, 200);
            return text ? `${label}：${text}` : '';
          })
          .filter(Boolean);
        if (!cells.length) continue;
        const line = `- ${cells.join('｜').slice(0, 500)}`;
        if (chars + line.length > MAX_CHARS) break;
        rows.push({ table: name, line }); chars += line.length;
      }
    }
    // 只缓存成功读到的内容；空结果不缓存，管理员补了资料后立刻能生效
    if (rows.length) {
      if (this.cache.size > 8) this.cache.clear();
      this.cache.set(key, { at: Date.now(), rows, tables });
    }
    return { rows, tables, cached: false, error: rows.length ? undefined : '知识库子表暂无可用内容' };
  }

  /** 按本轮用户提示检索命中片段，拼成可直接追加到 system 的知识库上下文。 */
  async context(query = ''): Promise<AiKbContext> {
    const q = String(query || '').trim().slice(0, 500);
    const base: AiKbContext = { ...EMPTY, query: q };
    const cfg = await this.config();
    if (!cfg.storeId || !cfg.tableIds.length) return base;
    const key = `${cfg.storeId}|${cfg.tableIds.join(',')}`;

    try {
      const cand = await this.candidates(cfg, key);
      if (!cand.rows.length) return { ...base, tables: cand.tables, error: cand.error };

      const tokens = tokenize(q);
      const scored = tokens.length
        ? cand.rows
          .map((r) => ({ r, score: tokens.reduce((s, t) => s + (r.line.toLowerCase().includes(t) ? (t.length >= 3 ? 2 : 1) : 0), 0) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || a.r.line.length - b.r.line.length)
          .map((x) => x.r)
        : [];
      // 完全没命中时给 6 行概览兜底，并如实回报 matched=0，避免模型完全脱离资料
      const picked = (scored.length ? scored : cand.rows).slice(0, scored.length ? MAX_HITS : 6);
      const parts: string[] = [];
      const injected: KbRow[] = [];
      let chars = 0;
      for (const r of picked) {
        if (chars + r.line.length > MAX_HIT_CHARS) break;
        const i = parts.findIndex((p) => p.startsWith(`### ${r.table}\n`));
        if (i >= 0) parts[i] += `\n${r.line}`;
        else parts.push(`### ${r.table}\n${r.line}`);
        injected.push(r); chars += r.line.length;
      }
      return {
        ...base,
        text: parts.join('\n\n'),
        tables: cand.tables,
        hitTables: [...new Set(injected.map((r) => r.table))],
        rows: injected.length,
        total: cand.rows.length,
        chars,
        matched: scored.length ? injected.length : 0,
        cached: cand.cached,
        error: scored.length ? undefined : '本轮提示未命中知识库条目（已附少量概览）',
      };
    } catch (e: any) {
      return { ...base, error: String(e?.message || e || '读取失败') };
    }
  }

  /** 管理员保存配置后调用：让新绑定下一次对话立即生效。 */
  clearCache() { this.cache.clear(); }
}
