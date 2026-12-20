/**
 * 系统设置：飞书统一授权凭证、门店 base 绑定、品牌设置、数据库状态。
 * 所有写入均记录审计。凭证 AES-256-GCM 加密，前端只回传掩码。
 */
import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { db, pool, schema } from '../../db';
import { newId } from '../../db/schema';
import { eq, and } from 'drizzle-orm';
import { encrypt, decrypt, maskSecret } from '../../common/crypto';
import { AuditService, type AuditCtx } from '../../common/audit.service';
import { FeishuService } from '../../common/feishu.service';
import { getDbConfig, isInstalled } from '../../runtime-config';

/** 子表默认键（前端展示/建模板用） */
export const BIZ_TABLES = ['performance', 'dsp', 'kb', 'replies', 'queue', 'appointments', 'social', 'materials', 'push'] as const;

@Injectable()
export class SettingsService {
  constructor(private readonly audit: AuditService, private readonly feishu: FeishuService) {}

  private async requirePlatform(user: any) {
    if (!user?.isSuper) throw new ForbiddenException('仅公司总管理员可操作');
  }

  /* ---------- 飞书凭证（统一授权，一把钥匙） ---------- */
  async listIntegrations(ctx: AuditCtx) {
    const rows = await db.select().from(schema.integrations).where(eq(schema.integrations.type, 'feishu'));
    return rows.map((r) => ({
      id: r.id, tenantId: r.tenantId, scope: r.scope, appId: r.appId,
      credentialsMasked: r.credentialsEnc ? maskSecret(decryptSafe(r.credentialsEnc)) : '',
      status: r.status, createdAt: r.createdAt,
    }));
  }

  async saveFeishuCredential(body: {
    id?: string; tenantId?: string | null; scope?: string; appId: string; appSecret: string; status?: string;
  }, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    if (!body.appId || !body.appSecret) throw new BadRequestException('请填写 App ID 和 App Secret');
    const credentialsEnc = encrypt(JSON.stringify({ appSecret: body.appSecret }));
    const tenantId = body.tenantId || null;
    if (body.id) {
      await db.update(schema.integrations).set({
        appId: body.appId, credentialsEnc, scope: body.scope || 'platform',
        status: body.status || 'active',
      }).where(eq(schema.integrations.id, body.id));
      await this.audit.log('update_feishu_credential', 'system', ctx, 'success', body.id);
      return { id: body.id, updated: true };
    }
    const id = newId('int');
    await db.insert(schema.integrations).values({
      id, tenantId, type: 'feishu', scope: body.scope || 'platform',
      appId: body.appId, credentialsEnc, status: body.status || 'active', createdAt: Date.now(),
    });
    await this.audit.log('create_feishu_credential', 'system', ctx, 'success', id);
    return { id, created: true };
  }

  async deleteCredential(id: string, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    await db.delete(schema.integrations).where(eq(schema.integrations.id, id));
    await this.audit.log('delete_feishu_credential', 'system', ctx, 'success', id);
    return { ok: true };
  }

  /* ---------- 门店 base 绑定（一店一表） ---------- */
  async listBindings() {
    const rows = await db.select().from(schema.storeFeishuBindings);
    const stores = await db.select().from(schema.stores);
    const storeMap = new Map(stores.map((s) => [s.id, s.name]));
    return rows.map((r) => ({
      id: r.id, storeId: r.storeId, storeName: storeMap.get(r.storeId) || r.storeId,
      appToken: r.appToken, baseUrl: r.baseUrl,
      tableIds: safeJson(r.tableIds), credentialId: r.credentialId,
      ownerName: r.ownerName, status: r.status, lastCheckAt: r.lastCheckAt,
      lastError: r.lastError, updatedAt: r.updatedAt,
    }));
  }

  async listStores() {
    const rows = await db.select().from(schema.stores);
    return rows.map((s) => ({ id: s.id, name: s.name, status: s.status }));
  }

  /** 拉取某门店多维表格的全部子表，供后台逐模块下拉选择（不落库，仅读取）。 */
  async listStoreTables(storeId: string) {
    const sid = !storeId || storeId === 'all' ? '' : String(storeId);
    const rows = await db.select().from(schema.storeFeishuBindings);
    const binding = sid ? rows.find((r) => r.storeId === sid) : rows.find((r) => r.status === 'active');
    if (!binding) throw new BadRequestException('该门店尚未绑定飞书多维表格，请先保存 app_token');
    const tables = await this.feishu.listTables(binding);
    const ids = this.feishu.tableIds(binding);
    // 汇总表由系统重算生成聚合行，不能作为「对账写入目标表」；返回给前端禁用该选项。
    const summaryTableId = String((ids as any).performance || (ids as any).summary
      || tables.find((t) => /门店周月汇总|周月汇总/.test(t.name))?.tableId || '');
    return { ok: true, appToken: binding.appToken, tableIds: ids, tables, summaryTableId };
  }

  async saveBinding(body: {
    id?: string; storeId: string; appToken: string; baseUrl?: string;
    tableIds?: Record<string, any>; credentialId?: string | null; ownerName?: string; status?: string;
  }, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    if (!body.storeId || !body.appToken) throw new BadRequestException('请选择门店并填写多维表格 app_token');
    // 项目价目表列顺序由后台在绑定弹窗里调整；只存字符串数组，避免脏数据进 JSON
    const ids: Record<string, any> = { ...(body.tableIds || {}) };
    // 对账写入目标表：只做规范化（数组/逗号串/JSON 串统一成数组、去重、去空、限量），
    // 不再剔除任何表——管理员要能按 Skill 规则增加写入目标表，多选必须完整保存下来。
    // 口径混用（把汇总表当原始字段行写）的风险由绑定界面的提示承担，不做硬拦截。
    if (ids.reconcileTargets !== undefined) {
      const raw = ids.reconcileTargets;
      const clean = (arr: any[]) => arr.filter((x) => x !== null && x !== undefined).map((x) => String(x).trim()).filter(Boolean);
      let list: string[] = [];
      if (Array.isArray(raw)) list = clean(raw);
      else if (typeof raw === 'string' && raw.trim()) {
        try { const p = JSON.parse(raw); list = clean(Array.isArray(p) ? p : [raw]); }
        catch { list = raw.split(/[,，]/).map((x) => x.trim()).filter(Boolean); }
      }
      ids.reconcileTargets = [...new Set(list)].slice(0, 20);
    }
    // 工单图写入表（附件列所在表）：留空=每日台账；只存合法的 tableId 字符串。
    if (ids.imageAttachTable !== undefined) {
      const v = String(ids.imageAttachTable || '').trim().slice(0, 64);
      if (v) ids.imageAttachTable = v;
      else delete ids.imageAttachTable;
    }
    if (ids.priceColumnOrder !== undefined) {
      ids.priceColumnOrder = Array.isArray(ids.priceColumnOrder)
        ? [...new Set(ids.priceColumnOrder.map((x: any) => String(x).trim()).filter(Boolean))]
        : [];
    }
    // AI 客服接待：语义字段只留非空字符串；列配置只留字符串数组，避免脏数据进 JSON
    if (ids.serviceFields !== undefined) {
      const sf: Record<string, string> = {};
      const allowed = ['status', 'pendingValue', 'chatUrl', 'kbFlag', 'date', 'amount', 'pushUrl'];
      for (const k of allowed) {
        const v = ids.serviceFields?.[k];
        if (typeof v === 'string' && v.trim()) sf[k] = v.trim().slice(0, 64);
      }
      ids.serviceFields = sf;
    }
    if (ids.serviceColumns !== undefined) {
      const out: Record<string, any> = {};
      for (const k of ['queue', 'replies', 'kb', 'appointments']) {
        const c = ids.serviceColumns?.[k];
        if (!c || typeof c !== 'object') continue;
        const clean = (a: any) => Array.isArray(a) ? [...new Set(a.map((x: any) => String(x).trim()).filter(Boolean))] : [];
        const item: any = { order: clean(c.order), visible: clean(c.visible), link: clean(c.link) };
        // edit 只在管理员确实提交过（哪怕空数组 = 明确关掉编辑）时落库；
        // 老绑定没有这个键，服务端继续按旧默认，不会被一次保存清空。
        if (Array.isArray(c.edit)) item.edit = clean(c.edit);
        out[k] = item;
      }
      ids.serviceColumns = out;
    }
    const data = {
      storeId: body.storeId,
      appToken: body.appToken.trim(),
      baseUrl: (body.baseUrl || '').trim(),
      tableIds: JSON.stringify(ids),
      credentialId: body.credentialId || null,
      ownerName: (body.ownerName || user?.displayName || '').trim(),
      status: body.status || 'active',
      updatedAt: Date.now(),
    };
    if (body.id) {
      await db.update(schema.storeFeishuBindings).set(data).where(eq(schema.storeFeishuBindings.id, body.id));
      await this.audit.log('update_store_binding', 'system', ctx, 'success', body.id);
      // 回传实际落库的目标表，前端保存后明确提示「已保存 N 张」，多选丢表能立刻看出来
      return { id: body.id, updated: true, reconcileTargets: ids.reconcileTargets || [] };
    }
    const exists = await db.select().from(schema.storeFeishuBindings)
      .where(eq(schema.storeFeishuBindings.storeId, body.storeId)).limit(1);
    if (exists.length) throw new BadRequestException('该门店已绑定多维表格，请编辑现有绑定');
    const id = newId('bnd');
    const tenant = (await db.select().from(schema.stores).where(eq(schema.stores.id, body.storeId)).limit(1))[0];
    await db.insert(schema.storeFeishuBindings).values({
      id, ...data, tenantId: tenant?.tenantId || '', createdAt: Date.now(),
    });
    await this.audit.log('create_store_binding', 'system', ctx, 'success', id);
    return { id, created: true, reconcileTargets: ids.reconcileTargets || [] };
  }

  async deleteBinding(id: string, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    await db.delete(schema.storeFeishuBindings).where(eq(schema.storeFeishuBindings.id, id));
    await this.audit.log('delete_store_binding', 'system', ctx, 'success', id);
    return { ok: true };
  }

  /* ---------- 品牌设置 ---------- */
  async getBrand() {
    const row = (await db.select().from(schema.platformSettings).limit(1))[0];
    return row || { platformName: '鵲太醫', logoUrl: '/logo.ico', logoText: '鵲', subtitle: 'AI OPERATION HUB' };
  }

  async saveBrand(body: { platformName?: string; logoUrl?: string; logoText?: string; subtitle?: string }, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const row = (await db.select().from(schema.platformSettings).limit(1))[0];
    const patch: any = { updatedAt: Date.now() };
    for (const k of ['platformName', 'logoUrl', 'logoText', 'subtitle'] as const) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    if (row) await db.update(schema.platformSettings).set(patch).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('update_brand', 'system', ctx, 'success');
    return { ok: true };
  }

  /* ---------- 找回密码：邮件 / 短信通道凭证 ---------- */
  /** 读取配置：密钥只回掩码，避免明文出库。 */
  async getRecoveryConfig(user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let mail: any = {};
    let sms: any = {};
    try { if (row?.mailConfigEnc) mail = JSON.parse(decryptSafe(row.mailConfigEnc)); } catch { /* ignore */ }
    try { if (row?.smsConfigEnc) sms = JSON.parse(decryptSafe(row.smsConfigEnc)); } catch { /* ignore */ }
    return {
      ok: true,
      mail: {
        host: mail.host || '', port: mail.port || 587, secure: !!mail.secure,
        user: mail.user || '', passMasked: mail.pass ? maskSecret(mail.pass) : '',
        from: mail.from || '', fromName: mail.fromName || '', configured: !!(mail.host && mail.user && mail.pass),
      },
      sms: {
        accessKeyId: sms.accessKeyId || '', accessKeySecretMasked: sms.accessKeySecret ? maskSecret(sms.accessKeySecret) : '',
        signName: sms.signName || '', templateCode: sms.templateCode || '', regionId: sms.regionId || 'cn-hangzhou',
        configured: !!(sms.accessKeyId && sms.accessKeySecret && sms.signName && sms.templateCode),
      },
    };
  }

  /**
   * 保存配置：敏感字段（授权码 / AccessKeySecret）留空表示沿用旧值，前端不回传明文。
   * 传 __CLEAR__ 可显式清空。
   */
  async saveRecoveryConfig(body: any, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let oldMail: any = {};
    let oldSms: any = {};
    try { if (row?.mailConfigEnc) oldMail = JSON.parse(decryptSafe(row.mailConfigEnc)); } catch { /* ignore */ }
    try { if (row?.smsConfigEnc) oldSms = JSON.parse(decryptSafe(row.smsConfigEnc)); } catch { /* ignore */ }

    const m = body.mail || {};
    const s = body.sms || {};
    const keep = (provided: any, oldVal: any) => {
      if (provided === '__CLEAR__') return '';
      if (typeof provided === 'string' && provided.length > 0) return provided;
      return oldVal || '';
    };
    const mail = {
      host: m.host !== undefined ? String(m.host).trim() : (oldMail.host || ''),
      port: m.port !== undefined ? Number(m.port) : (oldMail.port || 587),
      secure: m.secure !== undefined ? !!m.secure : !!oldMail.secure,
      user: m.user !== undefined ? String(m.user).trim() : (oldMail.user || ''),
      pass: keep(m.pass, oldMail.pass),
      from: m.from !== undefined ? String(m.from).trim() : (oldMail.from || ''),
      fromName: m.fromName !== undefined ? String(m.fromName).trim() : (oldMail.fromName || ''),
    };
    const sms = {
      accessKeyId: s.accessKeyId !== undefined ? String(s.accessKeyId).trim() : (oldSms.accessKeyId || ''),
      accessKeySecret: keep(s.accessKeySecret, oldSms.accessKeySecret),
      signName: s.signName !== undefined ? String(s.signName).trim() : (oldSms.signName || ''),
      templateCode: s.templateCode !== undefined ? String(s.templateCode).trim() : (oldSms.templateCode || ''),
      regionId: s.regionId !== undefined ? String(s.regionId).trim() : (oldSms.regionId || 'cn-hangzhou'),
    };
    const patch: any = {
      mailConfigEnc: encrypt(JSON.stringify(mail)),
      smsConfigEnc: encrypt(JSON.stringify(sms)),
      updatedAt: Date.now(),
    };
    if (row) await db.update(schema.platformSettings).set(patch).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('update_recovery_config', 'system', ctx, 'success');
    return { ok: true };
  }

  /** 测试邮件连通性：授权码留空时沿用已保存的值。 */
  async testRecoveryMail(body: any, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let old: any = {};
    try { if (row?.mailConfigEnc) old = JSON.parse(decryptSafe(row.mailConfigEnc)); } catch { /* ignore */ }
    const m = body?.mail || {};
    const cfg = {
      host: m.host !== undefined ? String(m.host).trim() : (old.host || ''),
      port: m.port !== undefined ? Number(m.port) : (old.port || 587),
      secure: m.secure !== undefined ? !!m.secure : !!old.secure,
      user: m.user !== undefined ? String(m.user).trim() : (old.user || ''),
      pass: (typeof m.pass === 'string' && m.pass.length > 0) ? m.pass : (old.pass || ''),
      from: m.from || old.from || '', fromName: m.fromName || old.fromName || '',
    };
    const { verifyMailConfig } = await import('../../common/message-sender');
    try {
      await verifyMailConfig(cfg as any);
      await this.audit.log('test_recovery_mail', 'system', ctx, 'success');
      return { ok: true, message: '邮件通道连接成功' };
    } catch (e: any) {
      await this.audit.log('test_recovery_mail', 'system', ctx, 'fail');
      throw new (await import('@nestjs/common')).BadRequestException(`连接失败：${e?.message || e}`);
    }
  }

  /* ---------- AI 助手 / 自媒体 AI 统一知识库绑定 ----------
   * 只存「门店 + 该门店飞书子表 table_id 数组」，业务内容仍在飞书，不进 MySQL。
   * 配置由 SuperOnlyGuard 收口：公司总管理员专属，AI 调用时由 AiKnowledgeService 只读注入。
   */
  async getAiKnowledge() {
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let raw: any = {};
    try { raw = JSON.parse(row?.aiKbConfig || '{}') || {}; } catch { raw = {}; }
    const storeId = String(raw.storeId || '').trim();
    const tableIds = Array.isArray(raw.tableIds)
      ? [...new Set(raw.tableIds.map((x: any) => String(x || '').trim()).filter(Boolean))].slice(0, 10) : [];
    const stores = await db.select().from(schema.stores);
    return {
      ok: true,
      config: { storeId, tableIds },
      storeName: stores.find((s) => s.id === storeId)?.name || '',
    };
  }

  async saveAiKnowledge(body: { storeId?: string; tableIds?: any }, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const storeId = String(body?.storeId || '').trim();
    const tableIds = Array.isArray(body?.tableIds)
      ? [...new Set(body.tableIds.map((x: any) => String(x || '').trim()).filter((s: string) => s && s.length <= 64))].slice(0, 10)
      : [];
    // 允许「门店 + 子表都清空」= 关闭统一知识库；选了子表就必须有对应的门店绑定
    if (tableIds.length) {
      if (!storeId) throw new BadRequestException('请先选择知识库所属门店');
      const rows = await db.select().from(schema.storeFeishuBindings);
      if (!rows.some((b) => b.storeId === storeId)) {
        throw new BadRequestException('该门店尚未绑定飞书多维表格，请先到「门店表格绑定」完成绑定');
      }
    }
    const raw: any = { storeId: tableIds.length ? storeId : '', tableIds };
    const patch: any = { aiKbConfig: JSON.stringify(raw), updatedAt: Date.now() };
    const row = (await db.select().from(schema.platformSettings).limit(1))[0];
    if (row) await db.update(schema.platformSettings).set(patch).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('保存 AI 统一知识库绑定', 'system', ctx, 'success');
    return { ok: true, config: raw };
  }

  /* AI 生图/生视频：无水印要求（默认开，仅超管可改） */
  async getAiMedia() {
    const [row] = await db.select().from(schema.platformSettings).limit(1);
    let cfg: any = {};
    try { cfg = JSON.parse((row as any)?.aiMediaConfig || '{}') || {}; } catch { cfg = {}; }
    return { ok: true, config: { watermarkFree: cfg.watermarkFree !== false } };
  }

  async saveAiMedia(body: { watermarkFree?: boolean }, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const raw = { watermarkFree: body?.watermarkFree !== false };
    const patch: any = { aiMediaConfig: JSON.stringify(raw), updatedAt: Date.now() };
    const row = (await db.select().from(schema.platformSettings).limit(1))[0];
    if (row) await db.update(schema.platformSettings).set(patch).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('保存 AI 媒体生成配置', 'system', ctx, 'success');
    return { ok: true, config: raw };
  }

  /* ---------- AI 客服接待：页签默认读取最新条数（20 / 50 / 100） ----------
   * 只存一个数字，五个页签（含飞书推送配置的预览）共用；业务数据仍在飞书，不落 MySQL。
   * 目的：管理员可选少一点，减少每次加载的传输与渲染量，页面更快。
   */
  static readonly SERVICE_VIEW_LIMITS = [20, 50, 100];

  async getServiceView() {
    const row = (await db.select().from(schema.platformSettings).limit(1))[0] as any;
    let cfg: any = {};
    try { cfg = JSON.parse(row?.serviceViewConfig || '{}') || {}; } catch { cfg = {}; }
    const n = Number(cfg.defaultLimit);
    return { ok: true, config: { defaultLimit: SettingsService.SERVICE_VIEW_LIMITS.includes(n) ? n : 20 } };
  }

  async saveServiceView(body: { defaultLimit?: any }, user: any, ctx: AuditCtx) {
    await this.requirePlatform(user);
    const n = Number(body?.defaultLimit);
    if (!SettingsService.SERVICE_VIEW_LIMITS.includes(n)) {
      throw new BadRequestException('默认读取条数只能选 20、50 或 100 条');
    }
    const raw = { defaultLimit: n };
    const patch: any = { serviceViewConfig: JSON.stringify(raw), updatedAt: Date.now() };
    const row = (await db.select().from(schema.platformSettings).limit(1))[0];
    if (row) await db.update(schema.platformSettings).set(patch).where(eq(schema.platformSettings.id, row.id));
    else await db.insert(schema.platformSettings).values({ id: newId('set'), ...patch, createdAt: Date.now() } as any);
    await this.audit.log('保存 AI 客服接待默认读取条数', 'system', ctx, 'success', String(n));
    return { ok: true, config: raw };
  }

  /* ---------- 数据库状态 ---------- */
  async dbStatus() {
    const cfg = getDbConfig();
    let tables: string[] = [];
    let reachable = false;
    try {
      const t = await pool.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [cfg?.name || '']);
      reachable = true;
      tables = (t[0] as any[] || []).map((x: any) => x.name);
    } catch { reachable = false; }
    return {
      installed: isInstalled(),
      reachable,
      config: cfg ? { host: cfg.host, port: cfg.port, name: cfg.name, user: cfg.user } : null,
      tableCount: tables.length,
      tables,
      systemTables: 15,
    };
  }
}

function decryptSafe(payload: string): string {
  try { return decrypt(payload); } catch { return ''; }
}
function safeJson(text: string | null): Record<string, string> {
  try { return text ? JSON.parse(text) : {}; } catch { return {}; }
}
