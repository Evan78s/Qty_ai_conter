import { Injectable, BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { decrypt } from './crypto';
import { createHmac } from 'node:crypto';

/**
 * 飞书开放平台客户端：只用已保存的企业自建应用凭证，Key 不出服务器。
 * 覆盖多维表格的「列子表 / 列字段 / 读记录 / 写记录」，供对账等功能对接。
 */
@Injectable()
export class FeishuService {
  private tokenCache = new Map<string, { token: string; expireAt: number }>();

  private async credential(binding: any): Promise<{ appId: string; appSecret: string }> {
    let row: any;
    if (binding?.credentialId) {
      row = (await db.select().from(schema.integrations)
        .where(eq(schema.integrations.id, binding.credentialId)).limit(1))[0];
    }
    if (!row) {
      row = (await db.select().from(schema.integrations)
        .where(eq(schema.integrations.type, 'feishu')).limit(1))
        .find((r: any) => r.status === 'active');
    }
    if (!row?.credentialsEnc) {
      throw new BadRequestException('尚未配置飞书凭证，请先到「系统设置 → 飞书授权」添加应用');
    }
    let payload: any;
    try { payload = JSON.parse(decrypt(row.credentialsEnc)); } catch { throw new BadRequestException('飞书凭证解密失败，请重新保存'); }
    if (!payload.appSecret) throw new BadRequestException('飞书 App Secret 缺失，请重新保存凭证');
    return { appId: row.appId, appSecret: payload.appSecret };
  }

  /** 获取 tenant_access_token（按凭证缓存，过期前 2 分钟刷新）。 */
  private async tenantToken(binding: any): Promise<string> {
    const cred = await this.credential(binding);
    const cacheKey = cred.appId;
    const cached = this.tokenCache.get(cacheKey);
    if (cached && cached.expireAt > Date.now() + 120000) return cached.token;
    const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: cred.appId, app_secret: cred.appSecret }),
      signal: AbortSignal.timeout(15000),
    } as any);
    const data: any = await res.json().catch(() => ({}));
    if (data?.code !== 0 || !data?.tenant_access_token) {
      throw new BadRequestException(`飞书授权失败(${data?.code ?? res.status})：${data?.msg || '请检查 App ID/Secret 与版本发布状态'}`);
    }
    this.tokenCache.set(cacheKey, {
      token: data.tenant_access_token,
      expireAt: Date.now() + Number(data.expire || 7200) * 1000,
    });
    return data.tenant_access_token;
  }

  private async api(binding: any, path: string, init: RequestInit = {}): Promise<any> {
    const token = await this.tenantToken(binding);
    const res = await fetch(`https://open.feishu.cn/open-apis/bitable/v1/${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init.headers as any || {}),
      },
      signal: AbortSignal.timeout(20000),
    } as any);
    const data: any = await res.json().catch(() => ({}));
    if (data?.code !== 0) {
      throw new BadRequestException(`飞书接口失败(${data?.code ?? res.status})：${data?.msg || '未知错误'}`);
    }
    return data.data || {};
  }

  /** 列出该 base 下的所有子表。 */
  async listTables(binding: any): Promise<{ tableId: string; name: string }[]> {
    const app = encodeURIComponent(binding.appToken);
    const data = await this.api(binding, `apps/${app}/tables?page_size=100`);
    return (data.items || []).map((t: any) => ({ tableId: t.table_id, name: t.name }));
  }

  /** 列出子表字段（写记录时过滤掉表里不存在的列名）。 */
  async listFields(binding: any, tableId: string): Promise<string[]> {
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    const data = await this.api(binding, `apps/${app}/tables/${tbl}/fields?page_size=100`);
    return (data.items || []).map((f: any) => String(f.field_name));
  }

  /** 列出子表字段及飞书类型（type=5 为日期列），用于写记录时决定日期列写法。 */
  async listFieldTypes(binding: any, tableId: string): Promise<Record<string, number>> {
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    const data = await this.api(binding, `apps/${app}/tables/${tbl}/fields?page_size=100`);
    const out: Record<string, number> = {};
    for (const f of (data.items || [])) out[String(f.field_name)] = Number(f.type);
    return out;
  }

  /**
   * 字段元数据：类型 + 单选/多选（type=3/4）的可选项。
   * 编辑弹窗必须从飞书真实选项里选，手打一个不存在的选项会触发单选转换失败。
   */
  async listFieldMeta(binding: any, tableId: string): Promise<Record<string, { type: number; options: string[] }>> {
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    const data = await this.api(binding, `apps/${app}/tables/${tbl}/fields?page_size=100`);
    const out: Record<string, { type: number; options: string[] }> = {};
    for (const f of (data.items || [])) {
      const name = String(f.field_name);
      const raw = f?.property?.options;
      const options = Array.isArray(raw)
        ? raw.map((o: any) => String(o?.name ?? o?.text ?? o?.value ?? '')).map((s: string) => s.trim()).filter(Boolean)
        : [];
      out[name] = { type: Number(f.type), options: [...new Set(options)] };
    }
    return out;
  }

  /**
   * 对账「原始工单图」附件列识别：只认 type=17（附件），按真实列名优先、别名兜底。
   * 找不到就返回 ''（不写），绝不把图片写进普通文本列导致 AttachFieldConvFail(1254069)。
   */
  attachmentColumn(types: Record<string, number>): string {
    const isAttachment = (k: string) => Number(types?.[k]) === 17;
    const exact = ['原始工单图', '原始工单图片', '工单图', '手抄工单图', '原始单据', '原始单据图', '工单原件', '对账原图', '工单截图', '原始凭证'];
    for (const k of exact) if (isAttachment(k)) return k;
    // 兜底：表里唯一的附件列且名字明显是图片/工单类，才采用
    const candidates = Object.keys(types || {}).filter(isAttachment);
    if (candidates.length === 1 && /工单|原图|单据|凭证|截图|图片|附件/.test(candidates[0])) return candidates[0];
    return '';
  }

  /** 该表所有附件列（type=17）的真实列名，用于诊断「为什么工单图没写进去」。 */
  attachmentColumns(types: Record<string, number>): string[] {
    return Object.keys(types || {}).filter((k) => Number(types[k]) === 17);
  }

  /** 找不到可写附件列时，给出可操作的原因说明（供写入方案展示，避免静默丢图）。 */
  attachmentSkipReason(types: Record<string, number>): string {
    const cols = this.attachmentColumns(types);
    if (!cols.length) return '该表没有「附件」类型的列：请在飞书表里新建一列，字段类型选「附件」，并命名为「原始工单图」';
    return `该表有附件列但未匹配：${cols.join('、')}。请把列名改为「原始工单图」，或确保它是唯一的附件列且名字含「工单/单据/凭证/原图/截图/图片/附件」`;
  }

  /** dataURL → { buffer, mime, ext }；只接受 base64 图片，异常返回 null。 */
  private decodeImage(dataUrl: string): { buffer: Buffer; mime: string; ext: string } | null {
    const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(dataUrl || '').trim());
    if (!m) return null;
    const mime = m[1].toLowerCase();
    const buffer = Buffer.from(m[2].replace(/\s/g, ''), 'base64');
    if (!buffer.length || buffer.length > 10 * 1024 * 1024) return null; // 单张上限 10MB
    const ext = /png/.test(mime) ? 'png' : /webp/.test(mime) ? 'webp' : /gif/.test(mime) ? 'gif' : 'jpg';
    return { buffer, mime, ext };
  }

  /**
   * 上传一张图片到多维表格素材库，返回 file_token。
   * 飞书附件列不能直接写 base64/文本，必须先经 drive/v1/medias/upload_all 换 token。
   */
  async uploadImage(binding: any, dataUrl: string, fileName?: string): Promise<string> {
    const decoded = this.decodeImage(dataUrl);
    if (!decoded) throw new BadRequestException('工单图格式不受支持或超过 10MB，请重新上传 JPG/PNG 图片');
    const token = await this.tenantToken(binding);
    const name = (fileName || `工单图_${Date.now()}`).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) + `.${decoded.ext}`;
    const form = new FormData();
    form.append('file_name', name);
    form.append('parent_type', 'bitable_image');
    form.append('parent_node', String(binding?.appToken || ''));
    form.append('size', String(decoded.buffer.length));
    // Uint8Array.from 生成标准 ArrayBuffer 视图，避免 Node Buffer 的 SharedArrayBuffer 联合类型不满足 BlobPart
    form.append('file', new Blob([Uint8Array.from(decoded.buffer)], { type: decoded.mime }), name);
    const res = await fetch('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(30000),
    } as any);
    const data: any = await res.json().catch(() => ({}));
    if (data?.code !== 0 || !data?.data?.file_token) {
      throw new BadRequestException(`工单图上传飞书失败(${data?.code ?? res.status})：${data?.msg || '请检查应用是否开通云文档/多维表格素材上传权限'}`);
    }
    return String(data.data.file_token);
  }

  /**
   * 批量上传对账工单图，返回可直接写入附件列的 [{file_token}]。
   * 单张失败不影响其余；最多 9 张与前端一致。
   */
  async uploadReconcileImages(binding: any, images: string[]): Promise<{ tokens: { file_token: string }[]; uploaded: number; errors: string[] }> {
    const list = Array.isArray(images) ? images.filter((u) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 9) : [];
    const tokens: { file_token: string }[] = [];
    const errors: string[] = [];
    for (let i = 0; i < list.length; i++) {
      try { tokens.push({ file_token: await this.uploadImage(binding, list[i], `工单图_${i + 1}`) }); }
      catch (e: any) { errors.push(`第${i + 1}张：${e?.message || '上传失败'}`); }
    }
    return { tokens, uploaded: tokens.length, errors };
  }

  /**
   * 不能用普通文本/数字直接写入的飞书字段类型：
   * 17 附件、18 单向关联、19 双向关联、20 查找引用、21 公式、
   * 22 创建时间、23 最后修改时间、1001 创建人、1002 最后修改人、1003 自动编号。
   * 往这些列写字符串会触发 AttachFieldConvFail(1254069) 等转换错误。
   */
  isWritableFieldType(type: number): boolean {
    return !([17, 18, 19, 20, 21, 22, 23, 1001, 1002, 1003] as number[]).includes(Number(type));
  }

  /**
   * 按字段真实类型过滤出可写字段。types 为空/未知时保守保留，避免误伤。
   * 返回 skipped 便于排查是哪些列被跳过。
   */
  filterWritableFields(
    fields: Record<string, any>, types: Record<string, number>,
  ): { fields: Record<string, any>; skipped: string[] } {
    const out: Record<string, any> = {};
    const skipped: string[] = [];
    for (const [k, v] of Object.entries(fields || {})) {
      const t = types?.[k];
      if (t !== undefined && !this.isWritableFieldType(t)) { skipped.push(k); continue; }
      out[k] = v;
    }
    return { fields: out, skipped };
  }

  /**
   * 把对账字段规整成某张目标表真正能写的 fields：
   * ①别名→真实列；②剔除附件/公式等不可写列；③日期列转时间戳；④门店列强制写当前门店。
   * 返回 fields 与诊断信息（对齐到哪些列、跳过了哪些列），供写入前的"反馈确认"展示。
   */
  prepareReconcileFields(
    rawFields: Record<string, any>, types: Record<string, number>,
    date: string, storeName: string,
    aliases: Record<string, string[]>,
  ): { fields: Record<string, any>; dateKey: string; storeKey: string; skipped: string[]; matched: string[] } {
    const names = Object.keys(types);
    const used = new Set<string>();
    const fields: Record<string, any> = {};
    const skipped: string[] = [];
    const matched: string[] = [];
    // ① 别名对齐：精确名优先，其次别名命中真实列
    for (const [k, v] of Object.entries(rawFields || {})) {
      if (v === undefined || v === null || v === '') continue;
      let target = names.find((c) => c === k) || '';
      if (!target) {
        const cand = aliases[k] || [k];
        target = cand.map((a) => names.find((c) => c === a)).find(Boolean) || '';
      }
      if (!target) { skipped.push(k); continue; }
      if (!this.isWritableFieldType(types[target])) { skipped.push(k); continue; }
      fields[target] = v;
      used.add(target);
      matched.push(k);
    }
    // ③ 日期列：日期列存在才写，且按真实列类型转戳
    const dateKey = ['日期', 'date', '对账日期', '开始日期'].find((k) => k in types) || '';
    if (dateKey && date) {
      const dv = types[dateKey] === 5 ? this.dateToTimestamp(date) : date;
      if (dv !== '' && !(typeof dv === 'number' && Number.isNaN(dv))) {
        fields[dateKey] = dv;
        used.add(dateKey);
        if (!matched.includes('日期')) matched.push('日期');
      }
    }
    // ④ 门店列：强制写当前门店，多选写数组，其余写字符串；清掉其它门店别名键
    const storeKey = ['门店', '门店名称', '店铺', '店名'].find((k) => k in types) || '';
    if (storeKey && storeName) {
      for (const alias of ['门店', '门店名称', '店铺', '店名', 'store']) {
        if (alias !== storeKey) delete fields[alias];
      }
      fields[storeKey] = types[storeKey] === 4 ? [storeName] : storeName;
      used.add(storeKey);
      if (!matched.includes('门店')) matched.push('门店');
    }
    void used; // 保留占位以便后续扩展（如重复列去重）
    return { fields, dateKey, storeKey, skipped, matched };
  }

  /**
   * YYYY-MM-DD（或中文日期）→ 飞书日期列可写的时间戳。
   * 飞书日期列只接受时间戳，写字符串会报 DatetimeFieldConvFail(1254064)。
   * 北京时间当天 00:00 对应的 UTC 时间戳，与 normalizeRecord 读取时的 +8 换算配套。
   * seconds=true 输出 10 位秒（老表），否则输出 13 位毫秒。
   */
  dateToTimestamp(date: string, seconds = false): number {
    const m = String(date || '').trim().match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
    if (!m) return NaN;
    const y = Number(m[1]), mo = Number(m[2]), dd = Number(m[3]);
    const ms = Date.UTC(y, mo - 1, dd) - 8 * 3600 * 1000;
    return seconds ? Math.floor(ms / 1000) : ms;
  }

  /**
   * 飞书日期单元格（13 位毫秒 / 10 位秒时间戳 / 文本日期）→ YYYY-MM-DD（北京时间 UTC+8）。
   * 用于「同一天已有记录则覆盖」的幂等判断，以及周月汇总读取日表日期。无效返回 ''。
   */
  dateCellToYMD(v: any): string {
    if (v === undefined || v === null || v === '') return '';
    if (typeof v === 'number' || /^\d{10,13}$/.test(String(v).trim())) {
      const n = Number(v);
      const ms = n < 1e11 ? n * 1000 : n; // 10 位按秒，13 位按毫秒
      const d = new Date(ms + 8 * 3600 * 1000);
      if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    }
    const m = String(v).trim().match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
    return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
  }

  /**
   * 按日期列在目标表里找「同一天」的记录 id（幂等覆盖写入用）。
   * 日期列值可能是毫秒/秒戳或文本，统一归一到 YYYY-MM-DD 比对。找不到返回 ''。
   */
  async findRecordIdByDate(binding: any, tableId: string, dateCol: string, ymd: string): Promise<string> {
    if (!dateCol || !ymd) return '';
    const rows = await this.listRecords(binding, tableId, 500);
    for (const r of rows) {
      const cell = r?.fields?.[dateCol];
      if (this.dateCellToYMD(cell) === ymd) return String(r.record_id || '');
    }
    return '';
  }

  /**
   * 读取子表记录（返回 fields 数组），自动翻页拉全量。
   * 飞书「列出记录」单页 page_size 上限 100：旧实现传 500 却不翻页，实际只拿到前 100 行，
   * 导致周月汇总按前 100 天算、并把之外的历史周期误判成残留删掉。这里按 has_more/page_token
   * 循环取完；pageSize 被 clamp 到 1~100，最多 50 页（5000 行）防止异常数据造成死循环。
   */
  async listRecords(binding: any, tableId: string, pageSize = 100): Promise<any[]> {
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    const size = Math.max(1, Math.min(100, Number(pageSize) || 100));
    const out: any[] = [];
    let pageToken = '';
    for (let page = 0; page < 50; page++) {
      const q = `page_size=${size}${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
      const data = await this.api(binding, `apps/${app}/tables/${tbl}/records?${q}`);
      out.push(...(data.items || []));
      if (!data.has_more || !data.page_token) break;
      pageToken = String(data.page_token);
    }
    return out;
  }

  /**
   * 写入一条记录；自动丢弃该子表里不存在的字段。
   * allowEmpty=true 时保留 null/''（价目表全字段编辑用来「清空」某一列，飞书接受 null 清空单元格）；
   * 默认 false 保持对账链路的旧行为不变。
   */
  async createRecord(binding: any, tableId: string, fields: Record<string, any>, allowEmpty = false): Promise<string> {
    const names = await this.listFields(binding, tableId);
    const kept: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (names.includes(k) && (allowEmpty ? v !== undefined : (v !== undefined && v !== null && v !== ''))) kept[k] = v;
    }
    if (!Object.keys(kept).length) {
      throw new BadRequestException(`子表没有可写入的匹配字段（现有字段：${names.join('、') || '无'}）`);
    }
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    const data = await this.api(binding, `apps/${app}/tables/${tbl}/records`, {
      method: 'POST',
      body: JSON.stringify({ fields: kept }),
    });
    return data.record?.record_id || '';
  }

  /** 更新一条记录；自动丢弃该子表里不存在的字段。allowEmpty 语义同 createRecord。 */
  async updateRecord(binding: any, tableId: string, recordId: string, fields: Record<string, any>, allowEmpty = false): Promise<void> {
    if (!recordId) return;
    const names = await this.listFields(binding, tableId);
    const kept: Record<string, any> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (names.includes(k) && (allowEmpty ? v !== undefined : (v !== undefined && v !== null && v !== ''))) kept[k] = v;
    }
    if (!Object.keys(kept).length) return;
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    await this.api(binding, `apps/${app}/tables/${tbl}/records/batch_update`, {
      method: 'POST',
      body: JSON.stringify({ records: [{ record_id: recordId, fields: kept }] }),
    });
  }

  /** 删除一条记录。 */
  async deleteRecord(binding: any, tableId: string, recordId: string): Promise<void> {
    if (!recordId) return;
    const app = encodeURIComponent(binding.appToken);
    const tbl = encodeURIComponent(tableId);
    await this.api(binding, `apps/${app}/tables/${tbl}/records/batch_delete`, {
      method: 'POST',
      body: JSON.stringify({ records: [recordId] }),
    });
  }

  /** 解析 table_ids JSON（配置内容坏掉时按空处理，不影响其它模块）。 */
  tableIds(binding: any): Record<string, string> {
    try { const o = JSON.parse(binding?.tableIds || '{}'); return o && typeof o === 'object' ? o : {}; }
    catch { return {}; }
  }

  /**
   * 按模块解析子表：后台单独配置优先 → 按名称自动匹配 → 兼容旧键。
   * 三个业务模块各自独立配置、可随时更换，互不影响。
   */
  async resolveTable(binding: any, key: string, label: string, nameKeywords: string[]): Promise<string> {
    const ids = this.tableIds(binding);
    if (ids[key]) return ids[key];
    const tables = await this.listTables(binding);
    for (const kw of nameKeywords) {
      const hit = tables.find((t) => t.name.includes(kw));
      if (hit) return hit.tableId;
    }
    throw new BadRequestException(`未找到「${label}」子表，请在「系统设置 → 门店表格绑定」中单独选择该模块的子表`);
  }

  /**
   * 对账写入目标子表列表：后台「门店表格绑定」可多选设置（tableIds.reconcileTargets，逗号或 JSON 数组）。
   * 未配置时回退到单张台账表，保证旧部署行为不变。
   */
  async reconcileTargetTables(binding: any): Promise<string[]> {
    const ids = this.tableIds(binding) as any;
    let picked: string[] = [];
    const raw = ids.reconcileTargets;
    if (Array.isArray(raw)) picked = raw.map((x) => String(x).trim()).filter(Boolean);
    else if (typeof raw === 'string' && raw.trim()) {
      try {
        const arr = JSON.parse(raw);
        picked = (Array.isArray(arr) ? arr : [raw]).map((x) => String(x).trim()).filter(Boolean);
      } catch { picked = raw.split(/[,，]/).map((x) => x.trim()).filter(Boolean); }
    }
    if (!picked.length) picked = [await this.resolveLedgerTable(binding)];
    // 去重、限制数量，避免误配导致写入过多表
    return [...new Set(picked)].slice(0, 10);
  }

  /** 每日对账台账：兼容旧配置键 reconcile 与旧名称匹配。 */
  async resolveLedgerTable(binding: any): Promise<string> {
    const ids = this.tableIds(binding);
    if (ids.ledger) return ids.ledger;
    if (ids.reconcile) return ids.reconcile;
    return this.resolveTable(binding, 'ledger', '门店每日台账', ['门店每日台账', '台账', '对账']);
  }

  /**
   * 周月汇总子表（看板周/月维度的数据源）。
   * 优先用后台单独绑定的 table_ids.performance（兼容别名 summary），
   * 再按名称匹配「门店周月汇总 / 周月汇总 / 店铺业绩」，避免老库配置失效。
   */
  async resolvePerformanceTable(binding: any): Promise<string> {
    const ids = this.tableIds(binding);
    if (ids.performance) return ids.performance;
    if (ids.summary) return ids.summary;
    return this.resolveTable(binding, 'performance', '门店周月汇总', ['门店周月汇总', '周月汇总', '店铺业绩', '每日业绩', '业绩']);
  }

  /** 门店档案子表（门店基础资料）。 */
  resolveStoreTable(binding: any): Promise<string> {
    return this.resolveTable(binding, 'store', '门店档案', ['门店档案', '门店资料', '门店信息']);
  }

  /* ---------- IM / 群消息 / 机器人卡片（AI 客服接待 · 飞书推送配置） ---------- */

  /**
   * 通用开放平台请求（非多维表格路径：IM、群消息、机器人信息等）。
   * 自动带 tenant_access_token；错误码带上权限排查提示。
   */
  async openApi(binding: any, path: string, init: RequestInit = {}): Promise<any> {
    const token = await this.tenantToken(binding);
    const res = await fetch(`https://open.feishu.cn/open-apis/${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...((init.headers as any) || {}),
      },
      signal: AbortSignal.timeout(20000),
    } as any);
    const data: any = await res.json().catch(() => ({}));
    if (data?.code !== 0) {
      const code = data?.code ?? res.status;
      let hint = data?.msg || '未知错误';
      if ([99991672, 99991679].includes(Number(code))) hint += '（请检查应用是否已开通对应权限并发布版本）';
      if (Number(code) === 230002) hint += '（应用机器人不在该群内，请先把机器人拉进群）';
      throw new BadRequestException(`飞书接口失败(${code})：${hint}`);
    }
    return data.data || {};
  }

  /** 当前应用机器人的基本信息（拿 open_id 用来判断群里哪条消息是它发的）。 */
  async botInfo(binding: any): Promise<{ openId: string; name: string }> {
    const d = await this.openApi(binding, 'bot/v3/info');
    const bot = d?.bot || d || {};
    return { openId: String(bot.open_id || ''), name: String(bot.app_name || '') };
  }

  /**
   * 列出应用机器人所在的群，用于后台下拉选「客服接待群」，免去手抄 chat_id。
   * 需要 im:chat:readonly 且机器人已被拉进群；最多翻 5 页（500 个群足够）。
   * 注意：加群用的 applink / link_token 不是 API 凭证，飞书没有把 link_token 换成 chat_id 的接口，
   * 所以只能列出机器人已在的群，由管理员点选。
   */
  async listChats(binding: any, opts: { pageSize?: number; maxPages?: number } = {}): Promise<any[]> {
    const size = Math.max(1, Math.min(100, Number(opts.pageSize) || 100));
    const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || 5));
    const out: any[] = [];
    let token = '';
    for (let i = 0; i < maxPages; i++) {
      const q = new URLSearchParams({ page_size: String(size) });
      if (token) q.set('page_token', token);
      const d = await this.openApi(binding, `im/v1/chats?${q.toString()}`);
      out.push(...(Array.isArray(d.items) ? d.items : []));
      token = String(d.page_token || '');
      if (!d.has_more || !token) break;
    }
    return out;
  }

  /**
   * 读取群历史消息（倒序）。需要应用机器人仍在群内，并开通
   * im:message / im:message:readonly / im:message.group_msg（敏感）/ im:chat:readonly。
   * 自定义机器人 webhook 只能发不能读，做不了这件事。
   */
  async listChatMessages(
    binding: any, chatId: string, opts: { pageSize?: number; pageToken?: string } = {},
  ): Promise<{ items: any[]; hasMore: boolean; pageToken: string }> {
    const size = Math.max(1, Math.min(50, Number(opts.pageSize) || 20));
    const q = new URLSearchParams({
      container_id_type: 'chat', container_id: String(chatId || '').trim(),
      sort_type: 'ByCreateTimeDesc', page_size: String(size),
    });
    if (opts.pageToken) q.set('page_token', String(opts.pageToken));
    const d = await this.openApi(binding, `im/v1/messages?${q.toString()}`);
    return {
      items: Array.isArray(d.items) ? d.items : [],
      hasMore: !!d.has_more,
      pageToken: String(d.page_token || ''),
    };
  }

  /**
   * 自定义群机器人 webhook 发送交互卡片（模式 A）。
   * 只允许飞书官方 webhook 域名，避免被当成任意 URL 请求（SSRF）。
   * 开启「加签」时带 timestamp + sign（HMAC-SHA256，key=timestamp+"\n"+secret，内容为空）。
   */
  async sendWebhookCard(webhookUrl: string, card: any, secret = ''): Promise<void> {
    const url = String(webhookUrl || '').trim();
    if (!/^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/.test(url)) {
      throw new BadRequestException('Webhook 地址格式不对：应为 https://open.feishu.cn/open-apis/bot/v2/hook/…（飞书群机器人设置里复制的完整地址）');
    }
    const body: any = { msg_type: 'interactive', card };
    if (secret) {
      const ts = String(Math.floor(Date.now() / 1000));
      body.timestamp = ts;
      body.sign = createHmac('sha256', `${ts}\n${secret}`).update('').digest('base64');
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    } as any);
    const data: any = await res.json().catch(() => ({}));
    const code = data?.code ?? data?.StatusCode;
    if (code !== undefined && Number(code) !== 0) {
      let hint = data?.msg || data?.StatusMessage || '未知错误';
      if (Number(code) === 19021) hint += '（签名校验失败：请核对加签密钥，或关闭加签后清空密钥再试）';
      if (Number(code) === 19024) hint += '（关键词/签名安全设置不匹配，请到群机器人设置里放行）';
      throw new BadRequestException(`飞书机器人推送失败(${code})：${hint}`);
    }
  }

  /**
   * 把飞书多维表格的一行记录归一化成系统统一的 biz_records 形状，
   * 这样前端各页面拿到的数据结构和本地记录一致，读取路径切换不影响页面。
   */
  normalizeRecord(rec: any, bizType: string, storeId: string): any {
    const f = rec?.fields || {};
    const get = (...keys: string[]) => {
      for (const k of keys) if (f[k] !== undefined && f[k] !== null && f[k] !== '') return f[k];
      return '';
    };
    const flat = (v: any): string => {
      if (v === null || v === undefined) return '';
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
      if (Array.isArray(v)) return v.map(flat).join('、');
      if (typeof v === 'object') return String(v.text ?? v.value ?? v.name ?? JSON.stringify(v));
      return String(v);
    };
    const reserved = ['日期', 'date', '门店', '备注', 'text', '核对结果', '状态'];
    // 飞书单元格可能是富文本/多选数组，统一成 label/value 供前端图表与 KPI 使用
    const fields = Object.entries(f)
      .filter(([k]) => !reserved.includes(k))
      .map(([label, value]) => ({ label, value: flat(value) }));
    // 日期兼容：飞书「日期」列可能是 YYYY-MM-DD 文本，也可能是毫秒/秒时间戳；
    // 周月汇总表没有「日期」列，用「开始日期」。固定按北京时间(+8)换算，避免服务器时区导致差一天。
    const toDateStr = (v: any): string => {
      if (v === null || v === undefined || v === '') return '';
      if (typeof v === 'number' || /^\d{10,13}$/.test(String(v).trim())) {
        const n = Number(v);
        const ms = n < 1e11 ? n * 1000 : n; // 10 位按秒，13 位按毫秒
        const d = new Date(ms + 8 * 3600 * 1000);
        if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
      }
      const s = String(v).trim();
      const m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
      if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      return s.slice(0, 24);
    };
    const date = toDateStr(get('日期', 'date', '开始日期', '开始', '周期开始', '周期'));
    // 价目表的项目名称列可能是英文技术名 service-name；识别出来后前端编辑弹窗才有默认值
    const title = flat(get('门店', '项目名称', 'service-name', 'service_name', '名称', 'name', 'title'));
    const payload: any = {
      date,
      fields,
      text: flat(get('备注', 'text')),
      result: flat(get('核对结果', '状态')) || '通过',
      status: flat(get('状态')) || 'active',
    };
    for (const [k, v] of Object.entries(f)) payload[k] = flat(v);
    // 价目表保留专题字段，页面可直接取 payload.category / price / cardPrice / duration
    if (bizType === 'price') {
      payload.category = flat(get('类别', 'category')) || '理疗';
      payload.price = flat(get('售价', 'price', '价格'));
      payload.cardPrice = flat(get('耗卡价', 'cardPrice', 'card_price'));
      payload.duration = flat(get('时长', 'duration'));
    }
    if (bizType === 'store') {
      payload.address = flat(get('地址', 'address'));
      payload.managerName = flat(get('店长', 'managerName'));
      payload.staffCount = flat(get('员工人数', '员工', 'staffCount'));
    }
    return {
      id: rec?.record_id || '', storeId, bizType, title,
      payload, status: payload.status,
      createdAt: Date.now(), updatedAt: Date.now(), source: 'feishu',
    };
  }
}
