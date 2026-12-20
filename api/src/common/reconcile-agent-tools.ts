/**
 * 对账 Agent 的「绑定表工具箱」——openclaw 式机制的核心。
 *
 * 与旧链路的区别：旧版 AI 只看得到列名（提示词里注入的可写列清单），看不到表里的**行数据**，
 * 因此无法按管理员 Skill 的要求做「按预约日期＋预约人数匹配预约表再回写」这类核对，
 * 长 Skill 下就直接不给那张表输出字段，写入计划里少一张表。
 * 这里给 Agent 一组**只作用于当前门店已绑定子表**的只读/提议工具，后端执行工具、把真实
 * 数据回灌进对话，Agent 多轮自主核对后再给出写入计划。工具不直接写飞书，最终写入仍走
 * preview + 用户确认 + sync（反馈确认口径不变）。
 *
 * 权限边界：env.tables 由「当前门店绑定的多维表格 app_token 下的全部子表」给出，
 * 任何不在清单里的表 ID / 表名一律拒绝，跨门店、跨 app 都不可达。
 * 协议为纯文本 JSON（模型输出 ```json 代码块），不依赖网关是否支持 function calling。
 */

export interface ToolTable { tableId: string; name: string }

export interface ToolEnv {
  tables: ToolTable[];
  listRecords: (tableId: string) => Promise<any[]>;
  listFieldTypes: (tableId: string) => Promise<Record<string, number>>;
  isWritableFieldType: (type: number) => boolean;
  dateCellToYMD: (v: any) => string;
  attachmentColumns: (types: Record<string, number>) => string[];
}

export interface ToolCall { name: string; args: Record<string, any> }
export interface ToolOutcome { ok: boolean; result: any; planItem?: any; label?: string }

const TOOL_KEYS = ['工具', 'tool', 'name', 'action_name'];
const ARGS_KEYS = ['参数', 'args', 'arguments', 'input', 'parameters'];
const TABLE_KEYS = ['表', '表名', '表格', '子表', '表ID', 'table', 'tableId', 'table_id', 'tableName'];

function pick(obj: Record<string, any>, keys: string[]): any {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
  return undefined;
}

/** 从 AI 回复里取 JSON 对象（与前端 extractAgentJson 同口径：json 代码块优先）。 */
export function extractToolJson(content: string): Record<string, any> | null {
  const text = String(content || '');
  const block = text.match(/```json\s*([\s\S]*?)```/i);
  const plain = text.match(/\{[\s\S]*\}/);
  const raw = block?.[1] || plain?.[0];
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}

const ALIASES: Record<string, string> = {
  describe_table: 'describe_table', describe: 'describe_table', 查表结构: 'describe_table', 描述表: 'describe_table',
  query_records: 'query_records', query: 'query_records', 查记录: 'query_records', 读表: 'query_records',
  propose_write: 'propose_write', propose: 'propose_write', 提议写入: 'propose_write', 提交写入: 'propose_write',
  finish: 'finish', 完成: 'finish', 结束: 'finish',
};

/**
 * 判断一次 AI 回复是不是工具调用；不是（比如直接输出了「写入计划」）则返回 null，
 * 由调用方当作最终答复结束循环。普通对账因此仍是单次调用，不会被拖慢。
 */
export function parseToolCall(content: string): ToolCall | null {
  const obj = extractToolJson(content);
  if (!obj) return null;
  const rawName = pick(obj, TOOL_KEYS);
  if (rawName === undefined) return null;
  const name = ALIASES[String(rawName).trim().toLowerCase()] || ALIASES[String(rawName).trim()];
  if (!name) return null;
  const a = pick(obj, ARGS_KEYS);
  let args: Record<string, any> = a && typeof a === 'object' && !Array.isArray(a) ? { ...a } : {};
  if (!Object.keys(args).length) {
    for (const [k, v] of Object.entries(obj)) {
      if (![...TOOL_KEYS, ...ARGS_KEYS, '说明', 'reason', 'note'].includes(k)) args[k] = v;
    }
  }
  return { name, args };
}

/** 把工具指定的表解析成绑定范围内的真实子表；越界返回空（由 executeTool 报可读错误）。 */
export function resolveToolTable(env: ToolEnv, key: string): ToolTable | undefined {
  const k = String(key || '').trim();
  if (!k) return undefined;
  return env.tables.find((t) => t.tableId === k)
    || env.tables.find((t) => t.name === k || t.name.trim() === k)
    || env.tables.find((t) => k.includes(t.tableId) || k.includes(t.name) || t.name.includes(k));
}

/** 飞书单元格摊平成可读文本，供模型核对（单选/多选/富文本/附件都能看）。 */
export function flatCell(v: any): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  if (Array.isArray(v)) return v.map(flatCell).filter(Boolean).join('、');
  if (typeof v === 'object') {
    const t = (v as any).text ?? (v as any).name ?? (v as any).value ?? (v as any).file_token ?? '';
    return flatCell(t);
  }
  return String(v).trim();
}

function cellOf(fields: Record<string, any>, key: string): any {
  if (key in fields) return fields[key];
  const k = Object.keys(fields).find((n) => n.trim() === key)
    || Object.keys(fields).find((n) => n.includes(key) || key.includes(n));
  return k ? fields[k] : undefined;
}

function condList(raw: any): { col: string; val: string }[] {
  const out: { col: string; val: string }[] = [];
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (const c of raw) {
      if (!c || typeof c !== 'object') continue;
      const col = String(pick(c, ['列', '列名', '字段', 'column', 'field', 'key']) || '').trim();
      const val = pick(c, ['值', '等于', 'value', 'val', 'eq']);
      if (col && val !== undefined && val !== null && val !== '') out.push({ col, val: String(val) });
    }
  } else if (typeof raw === 'object') {
    for (const [col, val] of Object.entries(raw)) {
      if (val !== undefined && val !== null && val !== '') out.push({ col, val: String(val) });
    }
  }
  return out;
}

/** 执行一个工具调用。只读工具直接读飞书；propose_write 只返回计划项，不落任何数据。 */
export async function executeTool(call: ToolCall, env: ToolEnv): Promise<ToolOutcome> {
  const { name, args } = call;
  if (name === 'finish') return { ok: true, result: { 提示: '请现在输出最终的「写入计划」JSON，不要再调工具。' }, label: '结束工具循环' };

  const key = String(pick(args, TABLE_KEYS) || '').trim();
  const table = resolveToolTable(env, key);
  if (!table) {
    return {
      ok: false,
      label: `${name} 越界`,
      result: { 错误: `表「${key || '未填写'}」不在当前门店已绑定的子表里，工具已拒绝。可操作的表只有：${env.tables.map((t) => `${t.name}（${t.tableId}）`).join('、') || '（无）'}` },
    };
  }
  const tid = table.tableId;

  if (name === 'describe_table') {
    try {
      const types = await env.listFieldTypes(tid);
      const cols = Object.entries(types).map(([名, 类型]) => ({ 名, 类型, 可写: env.isWritableFieldType(Number(类型)) }));
      return {
        ok: true, label: `读取表结构：${table.name}`,
        result: { 表: table.name, 表ID: tid, 列: cols, 可写列: cols.filter((c) => c.可写).map((c) => c.名), 附件列: env.attachmentColumns(types) },
      };
    } catch (e: any) {
      return { ok: false, label: `读取表结构失败：${table.name}`, result: { 错误: e?.message || '读取表结构失败' } };
    }
  }

  if (name === 'query_records') {
    try {
      const [rows, types] = await Promise.all([env.listRecords(tid), env.listFieldTypes(tid)]);
      const conds = condList(pick(args, ['条件', '筛选', 'conditions', 'filters', 'where']));
      const keyword = String(pick(args, ['关键字', '关键词', '搜索', 'keyword', 'search']) || '').trim();
      const from = String(pick(args, ['日期从', '起始日期', 'from', 'start']) || '').trim();
      const to = String(pick(args, ['日期到', '结束日期', 'to', 'end']) || '').trim();
      let dateCol = String(pick(args, ['日期列', 'dateColumn', 'date_col']) || '').trim();
      if (!dateCol && (from || to)) dateCol = Object.keys(types).find((k) => Number(types[k]) === 5) || '';
      const lim = Math.max(1, Math.min(60, Number(pick(args, ['上限', '条数', 'limit']) || 30) || 30));
      const onlyCols: string[] = Array.isArray(args['列']) ? args['列'].map(String) : [];

      const matches: { record_id: string; 字段: Record<string, string> }[] = [];
      for (const r of rows) {
        const f: Record<string, any> = r?.fields || {};
        let pass = true;
        for (const c of conds) {
          const v = cellOf(f, c.col);
          const s = flatCell(v);
          const ymd = env.dateCellToYMD(v);
          const want = c.val.trim();
          const wantYmd = env.dateCellToYMD(want);
          if (!(s === want || s.includes(want) || (!!wantYmd && ymd === wantYmd))) { pass = false; break; }
        }
        if (pass && keyword) {
          pass = Object.values(f).some((v) => flatCell(v).includes(keyword));
        }
        if (pass && (from || to)) {
          const v = dateCol ? cellOf(f, dateCol) : undefined;
          const ymd = v !== undefined ? env.dateCellToYMD(v) : '';
          if (!ymd || (from && ymd < from) || (to && ymd > to)) pass = false;
        }
        if (!pass) continue;
        const fields: Record<string, string> = {};
        for (const [k, v] of Object.entries(f)) {
          if (onlyCols.length && !onlyCols.includes(k)) continue;
          fields[k] = flatCell(v).slice(0, 200);
        }
        matches.push({ record_id: String(r.record_id || ''), 字段: fields });
      }
      // 输出裁剪：避免大表把工具结果灌爆上下文（模型反而更糊涂）。
      const outRows = matches.slice(0, lim);
      let text = JSON.stringify(outRows);
      while (text.length > 9000 && outRows.length > 1) { outRows.pop(); text = JSON.stringify(outRows); }
      return {
        ok: true,
        label: `查询记录：${table.name}（${matches.length} 行匹配，返回 ${outRows.length} 行）`,
        result: {
          表: table.name, 表ID: tid, 总行数: rows.length, 匹配行数: matches.length,
          返回行数: outRows.length, 截断: matches.length > outRows.length,
          日期列: dateCol || '', 行: outRows,
        },
      };
    } catch (e: any) {
      return { ok: false, label: `查询失败：${table.name}`, result: { 错误: e?.message || '查询记录失败' } };
    }
  }

  if (name === 'propose_write') {
    const fields = pick(args, ['字段', '列', 'fields', 'columns']);
    const item: Record<string, any> = {
      表: table.tableId,
      字段: fields && typeof fields === 'object' && !Array.isArray(fields) ? { ...fields } : {},
    };
    for (const [k, v] of Object.entries(args)) {
      if (TABLE_KEYS.includes(k) || ['字段', '列', 'fields', 'columns'].includes(k)) continue;
      item[k] = v;
    }
    return {
      ok: true, label: `提议写入：${table.name}（${Object.keys(item['字段'] || {}).length} 个字段）`,
      result: { 已记录: `已把「${table.name}」加入写入计划，字段 ${Object.keys(item['字段'] || {}).length} 个；核对完其它表后请输出最终的「写入计划」JSON（含全部表）或调用 finish。` },
      planItem: item,
    };
  }

  return { ok: false, label: `未知工具 ${name}`, result: { 错误: `未知工具「${name}」` } };
}

export interface SnapshotOpts {
  /** 业务日期（YYYY-MM-DD）：有值时只取该月记录，避免把整张大表灌进提示词。 */
  hintDate?: string;
  maxRowsPerTable?: number;
  maxChars?: number;
}

/**
 * 系统**主动**读取已绑定子表的真实记录，作为环境事实注入提示词。
 *
 * v2.8.72 只提供「模型主动调工具」这条路，但线上模型在 1.3 万字 Skill 下会走最省事的
 * 路径：直接给最终写入计划，把需要核对的表写成「字段」:{} +「跳过原因：当日无数据」，
 * 于是工具循环一轮都没进、Agent 依然看不到表里的行。这里把「读表」改成系统每次自动做，
 * 不依赖模型是否输出工具调用 JSON；表清单来自 Skill 点名表 / 后台绑定表，不是后台限定写入。
 */
export async function buildTableSnapshot(
  env: ToolEnv,
  tables: ToolTable[] = [],
  opts: SnapshotOpts = {},
): Promise<string> {
  const hintDate = String(opts.hintDate || '').trim();
  const month = /^\d{4}-\d{2}-\d{2}$/.test(hintDate) ? hintDate.slice(0, 7) : '';
  const maxRows = Math.max(1, Math.min(60, Number(opts.maxRowsPerTable || 30) || 30));
  const maxChars = Math.max(1000, Math.min(30000, Number(opts.maxChars || 12000) || 12000));
  const targets = (tables.length ? tables : env.tables).slice(0, 8);
  const sections: string[] = [];
  let used = 0;
  // 每张表独立预算：防止第一张（台账列多、行多）把额度吃光，导致真正需要核对的表
  // （Skill 里往往排在后面，如预约表）完全没进入提示词。前面表没用完的额度可顺延。
  const perTable = Math.max(800, Math.floor(maxChars / Math.max(1, targets.length)));
  let carry = 0;
  for (const t of targets) {
    if (used >= maxChars) break;
    const budget = Math.min(maxChars - used, perTable + carry);
    try {
      const [rows, types] = await Promise.all([env.listRecords(t.tableId), env.listFieldTypes(t.tableId)]);
      const dateCol = Object.keys(types).find((k) => Number(types[k]) === 5) || '';
      const cols = Object.keys(types).filter((k) => env.isWritableFieldType(Number(types[k])) || k === dateCol);
      const picked: { record_id: string; 字段: Record<string, string> }[] = [];
      for (const r of rows) {
        const f: Record<string, any> = r?.fields || {};
        if (month && dateCol) {
          const ymd = env.dateCellToYMD(cellOf(f, dateCol));
          if (!ymd || ymd.slice(0, 7) !== month) continue;
        }
        const fields: Record<string, string> = {};
        for (const k of cols) {
          const v = cellOf(f, k);
          if (v === undefined) continue;
          const s = (k === dateCol ? (env.dateCellToYMD(v) || '') : flatCell(v).slice(0, 100));
          if (s) fields[k] = s.slice(0, 100);
        }
        picked.push({ record_id: String(r?.record_id || ''), 字段: fields });
      }
      if (dateCol) picked.sort((a, b) => String(b.字段[dateCol] || '').localeCompare(String(a.字段[dateCol] || '')));
      const headBase = `【${t.name}（${t.tableId}）真实记录`;
      const headTail = `${dateCol ? `｜日期列：${dateCol}` : ''}${month ? `｜范围 ${month}` : ''}】`;
      let outRows = picked.slice(0, maxRows);
      if (!outRows.length) {
        // 空表也要明确写「0 行」：Agent 才能确认这张表在范围内确实没数据，
        // 而不是因为看不到该表段落而误以为表不存在/没读到。
        const empty = `${headBase} 0 行${headTail}\n（该表在范围内没有任何记录）`;
        if (empty.length <= budget) {
          sections.push(empty);
          used += empty.length + 2;
          carry += Math.max(0, budget - empty.length);
        }
        continue;
      }
      const head = `${headBase} ${outRows.length} 行${headTail}`;
      let text = `${head}\n${JSON.stringify(outRows)}`;
      while (text.length > budget && outRows.length > 1) {
        outRows = outRows.slice(0, -1);
        text = `${head.replace(/真实记录 \d+ 行/, `真实记录 ${outRows.length} 行`)}\n${JSON.stringify(outRows)}`;
      }
      if (text.length > budget) continue;
      sections.push(text);
      used += text.length + 2;
      carry += Math.max(0, budget - text.length);
    } catch { /* 单表读不到不影响其它表 */ }
  }
  return sections.join('\n\n');
}

/** 注入 system 的工具协议文本（模型据此自主决定查哪张表、核对什么、写哪些字段）。 */
export const RECONCILE_TOOL_PROMPT = `

【工具：可主动读取并核对已绑定表里的真实数据（重要）】
你可以操作的表**仅限上面「可写表格环境」列出的子表**——这就是后台为本门店绑定、授权给你的表。工具会自动拒绝清单外的表，不要尝试其它 app / 门店。
**管理员 Skill 要求「核对某张表已有记录再回写」时（例如按预约日期＋预约人数匹配预约表、按日期找日表行），必须先用 query_records 读真实记录再决定字段**：读得到就按 Skill 的规则匹配、用 propose_write 提交该表字段；读不到或条件不成立，才在最终写入计划里给该表一项「字段」:{}。禁止在没读数据的情况下把该表留空或跳过核对。
每轮只输出**一个**工具调用，放在 \`\`\`json 代码块里：
\`\`\`json
{"工具":"query_records","参数":{"表":"预约表","条件":[{"列":"预约时间","值":"2026-12-18"}],"日期从":"2026-12-01","日期到":"2026-12-31","上限":30}}
\`\`\`
- \`describe_table\`：\`{"工具":"describe_table","参数":{"表":"表名或表ID"}}\` → 返回该表全部列名、类型、可写列、附件列。
- \`query_records\`：参数「表」必填；可选「条件」(对象或 [{"列":..,"值":..}]，值支持文本包含或日期 YYYY-MM-DD)、「关键字」(全字段搜索)、「日期从」/「日期到」＋「日期列」(不写则自动用日期类型列)、「上限」(默认 30，最多 60)、「列」(只返回指定列)。返回 record_id 与各列可读值，供你按 Skill 规则匹配。
- \`propose_write\`：\`{"工具":"propose_write","参数":{"表":"预约表","字段":{"实际消费":3375.7,"是否到店":"是"},"匹配":"预约时间","操作":"update"}}\` → 把这一项记入写入计划；可接着查/提议其它表。字段名必须是该表真实存在的可写列。
- \`finish\`：结束工具循环，随后输出最终「写入计划」JSON。
工具结果会以【工具结果】消息回给你，然后你继续下一轮，直到可以给出覆盖全部该写表的最终「写入计划」。工具只读飞书、不直接写入；真正写入仍由用户看方案后确认。`;
