import type { FeishuService } from './feishu.service';

export interface NormalizedFields {
  fields: Record<string, any>;
  skipped: string[];
  cleared: string[];
}

/** 归一化可选项：价目表/客服编辑用默认，对账自动写入用 seconds + skipEmpty。 */
export interface NormalizeOptions {
  /** 日期列输出 10 位秒戳（部分老表用秒），默认 13 位毫秒。 */
  seconds?: boolean;
  /** 空值直接跳过，而不是写 null 清空已有单元格（自动写入避免误清）。 */
  skipEmpty?: boolean;
}

/**
 * 把编辑弹窗提交的「真实列名 → 值」规整成飞书可写的 fields（通用版）。
 *
 * 从 v2.8.52 的 normalizePriceFields() 泛化而来，价目表与 AI 客服接待管理共用：
 * ① allowed 白名单（字段级授权）：传了就只允许这些列，其它列跳过并回报；
 * ② 只留表里存在且飞书允许直接写的列（自动编号/公式/附件/人员等系统列跳过）；
 * ③ 按飞书类型转换：数字列传数字类型（传 "927.2" 会报错）、日期列转时间戳
 *    （写字符串会报 DatetimeFieldConvFail 1254064）、多选拆数组、复选框转布尔；
 * ④ 空值转 null，配合 createRecord/updateRecord 的 allowEmpty=true 清空该单元格
 *    （options.skipEmpty=true 时改为跳过，不清空已有值）。
 * 返回 skipped/cleared 供前端提示，绝不静默丢数据。
 */
export function normalizeFeishuFields(
  feishu: FeishuService,
  raw: Record<string, any>,
  types: Record<string, number>,
  allowed?: string[] | null,
  options: NormalizeOptions = {},
): NormalizedFields {
  const fields: Record<string, any> = {};
  const skipped: string[] = [];
  const cleared: string[] = [];
  const allowedSet = allowed ? new Set(allowed.map(String)) : null;
  for (const [k, v] of Object.entries(raw || {})) {
    if (allowedSet && !allowedSet.has(k)) { skipped.push(`${k}（该视图不允许修改）`); continue; }
    const t = types[k];
    if (t === undefined) { skipped.push(`${k}（表里已无此列）`); continue; }
    if (!feishu.isWritableFieldType(t) || Number(t) === 11) { skipped.push(`${k}（系统/人员列不可编辑）`); continue; }
    const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    if (empty) {
      if (options.skipEmpty) { skipped.push(`${k}（空值跳过）`); continue; }
      fields[k] = null; cleared.push(k); continue;
    }
    // 自动写入（对账）专用：AI 常把「没识别到」写成占位文字，填进数字/日期/文本列
    // 会触发转换错误或污染数据；统一跳过。人工编辑（价目表/客服）不受影响。
    if (options.skipEmpty && typeof v === 'string' &&
        /^(未提供|待补|未知|暂无|无|null|undefined|n\/a|〔待补〕|〔待确认〕)$/i.test(v.trim())) {
      skipped.push(`${k}（占位值跳过）`); continue;
    }
    if (Number(t) === 2) { // 数字列：必须传数字类型，传 "62" 会报错；顺手容忍千分位/¥ 写法
      const n = Number(String(v).replace(/[,，¥\s]/g, ''));
      if (!Number.isFinite(n)) { skipped.push(`${k}（不是有效数字）`); continue; }
      fields[k] = n;
    } else if (Number(t) === 5) { // 日期列：飞书只收时间戳
      // 已经是时间戳（10/13 位）的原样保留：对账主日期在 prepareReconcileFields 里已转过一次。
      if (typeof v === 'number' || /^\d{10,13}$/.test(String(v).trim())) {
        fields[k] = typeof v === 'number' ? v : Number(v);
      } else {
        const ts = feishu.dateToTimestamp(String(v), !!options.seconds);
        if (!Number.isFinite(ts)) { skipped.push(`${k}（日期请用 YYYY-MM-DD）`); continue; }
        fields[k] = ts;
      }
    } else if (Number(t) === 7) { // 复选框
      fields[k] = typeof v === 'boolean' ? v : (v === 'true' || v === '是' || v === 1 || v === '1');
    } else if (Number(t) === 4) { // 多选：文本按「、/,」拆成数组
      fields[k] = Array.isArray(v) ? v.map(String) : String(v).split(/[、,，]/).map((x) => x.trim()).filter(Boolean);
    } else if (typeof v === 'object') {
      fields[k] = String((v as any).text ?? (v as any).value ?? JSON.stringify(v));
    } else {
      fields[k] = String(v);
    }
  }
  return { fields, skipped, cleared };
}
