import { Injectable } from '@nestjs/common';
import { db, schema } from '../db';
import { FeishuService } from './feishu.service';

/**
 * AI 助手 / 自媒体 AI 的统一知识库（v2.8.59）。
 *
 * 契约：
 * - 配置由公司总管理员在「系统设置 → AI 知识库」里选一个门店 + 多选该门店飞书表格的子表，
 *   存 platform_settings.ai_kb_config JSON：{ storeId, tableIds }。MySQL 只存「房间号」。
 * - 知识条目本身永远留在飞书，只在 AI 调用时读进内存，拼成提示词上下文，不落 MySQL、不写快照。
 * - 覆盖 /api/ai-config/chat 的 scene=assistant 与 scene=social：AI 助手、自媒体 AI 工作台的
 *   AI 助手 / 素材生成工坊 / 互动回复建议等所有 Agent 共用这一份绑定，不需要逐个 Skill 配。
 * - 读取失败 / 超时一律静默降级为「没有知识库」，绝不影响正常生成（用户被超时问题坑过）。
 */

export interface AiKbConfig { storeId: string; tableIds: string[] }
export interface AiKbContext {
  text: string;
  tables: string[];
  rows: number;
  chars: number;
  cached: boolean;
  error?: string;
}

const MAX_TABLES = 10;
const MAX_ROWS_PER_TABLE = 40;
const MAX_TOTAL_ROWS = 120;
const MAX_CHARS = 8000;
const CACHE_TTL = 5 * 60 * 1000;
const EMPTY: AiKbContext = { text: '', tables: [], rows: 0, chars: 0, cached: false };

function cleanList(v: any): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => String(x ?? '').trim()).filter((s) => s && s.length <= 64))].slice(0, MAX_TABLES);
}

@Injectable()
export class AiKnowledgeService {
  private cache = new Map<string, { at: number; ctx: AiKbContext }>();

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

  /** 拼装本次对话要注入的知识库上下文；带 5 分钟内存缓存，避免每次对话都打飞书。 */
  async context(): Promise<AiKbContext> {
    const cfg = await this.config();
    if (!cfg.storeId || !cfg.tableIds.length) return { ...EMPTY };
    const key = `${cfg.storeId}|${cfg.tableIds.join(',')}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) return { ...hit.ctx, cached: true };

    try {
      const bindings = await db.select().from(schema.storeFeishuBindings);
      const binding = bindings.find((b) => b.storeId === cfg.storeId);
      if (!binding) return { ...EMPTY, error: '知识库门店尚未绑定飞书表格' };
      let names = new Map<string, string>();
      try { names = new Map((await this.feishu.listTables(binding)).map((t) => [t.tableId, t.name])); }
      catch { /* 取不到表名就用 table_id，不影响正文 */ }

      const parts: string[] = [];
      const tableLabels: string[] = [];
      let rowCount = 0;
      let chars = 0;
      for (const tableId of cfg.tableIds) {
        if (rowCount >= MAX_TOTAL_ROWS || chars >= MAX_CHARS) break;
        let records: any[];
        try { records = await this.feishu.listRecords(binding, tableId, 100); }
        catch { continue; } // 单张子表读失败不影响其它子表
        const name = names.get(tableId) || tableId;
        tableLabels.push(name);
        const lines: string[] = [];
        for (const rec of records.slice(0, MAX_ROWS_PER_TABLE)) {
          if (rowCount >= MAX_TOTAL_ROWS || chars >= MAX_CHARS) break;
          const cells = Object.entries(rec?.fields || {})
            .map(([label, value]) => {
              const text = this.flat(value).replace(/\s+/g, ' ').trim().slice(0, 200);
              return text ? `${label}：${text}` : '';
            })
            .filter(Boolean);
          if (!cells.length) continue;
          const line = `- ${cells.join('｜').slice(0, 500)}`;
          if (chars + line.length > MAX_CHARS) break;
          lines.push(line); chars += line.length; rowCount++;
        }
        if (lines.length) parts.push(`### ${name}\n${lines.join('\n')}`);
      }
      const ctx: AiKbContext = {
        text: parts.join('\n\n'), tables: tableLabels, rows: rowCount, chars, cached: false,
        error: parts.length ? undefined : '知识库子表暂无可用内容',
      };
      // 只缓存成功读到的内容；空结果不缓存，管理员补了资料后立刻能生效
      if (ctx.text) {
        if (this.cache.size > 8) this.cache.clear();
        this.cache.set(key, { at: Date.now(), ctx });
      }
      return ctx;
    } catch (e: any) {
      return { ...EMPTY, error: String(e?.message || e || '读取失败') };
    }
  }

  /** 管理员保存配置后调用：让新绑定下一次对话立即生效。 */
  clearCache() { this.cache.clear(); }
}
