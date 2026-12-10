/** 对账 Agent 的纯函数：字段别名映射 + 业务日期提取。独立成文件便于单测与复用。 */

/** AI 常用简称 → 台账真实列的候选别名；映射时用 ledgerFields 找真实列名。 */
export const FIELD_ALIASES: Record<string, string[]> = {
  日期: ['日期', 'date', '对账日期', '对账日', '业务日期', '开始日期'],
  门店: ['门店', '门店名称', '店铺', '店名', 'store'],
  总营业额: ['总营业额', '营业额', '营收', '营业额合计', 'revenue'],
  耗卡: ['耗卡', '耗卡金额', '卡扣', '卡扣金额', '卡扣合计', '耗卡合计'],
  充值: ['充值', '充值金额', '充值合计', '充值收入'],
  核对结果: ['核对结果', '结果', '核对状态', '对账结果'],
  备注: ['备注', '说明', 'remark', 'note'],
};

/** 把 AI 输出的对象键名映射成台账真实列名，确保写入字段完整对得上。 */
export function mapFieldsToLedger(obj: Record<string, any>, ledgerFields: string[]): Record<string, any> {
  const real = ledgerFields || [];
  if (!real.length) return obj;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    // 已经是真实列名：原样保留
    let target = real.find((c) => c === k) || '';
    if (!target) {
      // 找该键的别名里，哪个是台账真实列
      const aliases = FIELD_ALIASES[k] || [k];
      target = aliases.map((a) => real.find((c) => c === a)).find(Boolean) || '';
    }
    if (target) out[target] = v;
    else out[k] = v; // 台账无对应列：保留原名，后端 createRecord 会过滤掉
  }
  return out;
}

/** 从识别字段里取对账日期：支持 YYYY-MM-DD、中文、斜杠、10/13 位时间戳。 */
export function dateFromFields(fields: Record<string, any> | null): string {
  if (!fields) return '';
  const aliases = FIELD_ALIASES['日期'] || ['日期'];
  let raw: any = '';
  for (const a of aliases) { if (fields[a] !== undefined && fields[a] !== null && fields[a] !== '') { raw = fields[a]; break; } }
  if (!raw) {
    // 键名可能已被映射成真实列名，遍历找日期样式的值
    for (const v of Object.values(fields)) {
      if (typeof v === 'string' && (/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/.test(v) || /^\d{10,13}$/.test(v.trim()))) { raw = v; break; }
    }
  }
  const s = String(raw).trim();
  if (!s || s === '未提供' || s === '未知') return '';
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s); const ms = n < 1e11 ? n * 1000 : n;
    const d = new Date(ms + 8 * 3600 * 1000);
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  const m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}
