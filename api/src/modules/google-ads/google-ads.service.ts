import { Injectable, BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { encrypt, decrypt, maskSecret } from '../../common/crypto';
import { newId } from '../../db/schema';
import type { AuthUser } from '../../common/context';
import type { AuditCtx } from '../../common/audit.service';
import { AuditService } from '../../common/audit.service';
// 与 Meta 共用「已累加且 spend 已换算成人民币」的汇总行指标算法（纯函数，不依赖 Nest/DB）。
import { finalizeAggregated } from '../meta/metrics';

/**
 * Google Ads 投流对接（与 Meta 对称的官方 API 同步 + CSV 兜底）。
 *
 * 与 Meta 的三处关键差异：
 *  1. 没有永不过期的长期 Token：用 OAuth refresh_token + client_id/client_secret 每次换临时 access_token。
 *  2. 每次请求必须带 developer-token 头；MCC 访问子账号时另带 login-customer-id 头。
 *  3. 花费是 metrics.cost_micros（账户币种的百万分之一），要先 /1e6，再按账户结算币种决定是否换算人民币。
 *
 * 数据口径与 Meta 完全对齐：按天 upsert 到 biz_records(ads_daily)，payload.platform='google'，
 * 与 Meta 行按 platform 严格隔离，绝不互相覆盖；看板 KPI/CPA/CPM/ROAS 无需改动。
 */
const VERSION = /^v\d+(\.\d+)?$/.test(String(process.env.GOOGLE_ADS_API_VERSION || ''))
  ? String(process.env.GOOGLE_ADS_API_VERSION)
  : 'v26';
const BASE = `https://googleads.googleapis.com/${VERSION}`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DEFAULT_RATE = 7.2;

interface GoogleAdsConfig {
  developerToken: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  customerId: string;      // 10 位数字，去掉横杠
  loginCustomerId: string; // MCC 经理账号 ID，可选
  exchangeRate: number;
}

function normalizeCustomerId(v: any) { return String(v ?? '').replace(/[^\d]/g, ''); }

/** Google Ads REST 的错误体是 { error: { message, details: [{ errors: [{ errorCode, message }] }] } }，取最内层真实原因。 */
function errorOf(data: any, status: number) {
  const details = Array.isArray(data?.error?.details) ? data.error.details : [];
  const errs = details.flatMap((d: any) => (Array.isArray(d?.errors) ? d.errors : []));
  const first = errs[0] || {};
  const code = first?.errorCode ? String(Object.values(first.errorCode)[0] ?? '') : '';
  const message = String(first?.message || data?.error?.message || `HTTP ${status}`);
  let hint = '';
  if (code === 'DEVELOPER_TOKEN_NOT_APPROVED' || /developer token.*not approved/i.test(message)) {
    hint = '（开发者令牌尚未获批：可先用测试经理账号调用，或等 Google 审批通过后再读正式广告账号）';
  } else if (code === 'USER_PERMISSION_DENIED' || code === 'CUSTOMER_NOT_FOUND') {
    hint = '（OAuth 授权的 Google 账号没有该客户 ID 的读取权限，或客户 ID 填错；用 MCC 时请填 MCC 的登录客户 ID）';
  } else if (code === 'OAUTH_TOKEN_EXPIRED' || code === 'OAUTH_TOKEN_INVALID') {
    hint = '（刷新令牌失效，请重新做一次 OAuth 授权并更新 Refresh Token）';
  }
  return { message: message + hint, code, status, requestId: String(data?.error?.request_id || data?.requestId || '') };
}

function numeric(v: any) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

@Injectable()
export class GoogleAdsService {
  constructor(private audit: AuditService) {}
  // access_token 进程内缓存：有效期内复用，避免每次同步都换一次令牌。
  private tokenCache: { token: string; exp: number } | null = null;

  private async row() {
    const rows = await db.select().from(schema.integrations).where(eq(schema.integrations.type, 'google'));
    return rows[0];
  }

  private async cfg(): Promise<GoogleAdsConfig | null> {
    const row = await this.row();
    if (!row?.credentialsEnc) return null;
    try {
      const o = JSON.parse(decrypt(row.credentialsEnc));
      return {
        developerToken: o.developerToken || '',
        clientId: o.clientId || '',
        clientSecret: o.clientSecret || '',
        refreshToken: o.refreshToken || '',
        customerId: normalizeCustomerId(row.accountId || o.customerId),
        loginCustomerId: normalizeCustomerId(o.loginCustomerId),
        exchangeRate: numeric(o.exchangeRate) > 0 ? numeric(o.exchangeRate) : DEFAULT_RATE,
      };
    } catch { return null; }
  }

  async getConfig() {
    const row = await this.row();
    const c = await this.cfg();
    return {
      ok: true,
      apiVersion: VERSION,
      configured: !!c?.developerToken && !!c?.clientId && !!c?.clientSecret && !!c?.refreshToken && !!c?.customerId,
      developerTokenMasked: c ? maskSecret(c.developerToken) : '',
      clientId: c?.clientId || row?.appId || '',
      clientSecretMasked: c ? maskSecret(c.clientSecret) : '',
      refreshTokenMasked: c ? maskSecret(c.refreshToken) : '',
      customerId: c?.customerId || row?.accountId || '',
      loginCustomerId: c?.loginCustomerId || '',
      exchangeRate: c?.exchangeRate ?? DEFAULT_RATE,
      updatedAt: row?.createdAt || 0,
    };
  }

  async saveConfig(body: {
    developerToken?: string; clientId?: string; clientSecret?: string; refreshToken?: string;
    customerId?: string; loginCustomerId?: string; exchangeRate?: number | string;
  }, user: AuthUser, ctx: AuditCtx) {
    if (!user.isSuper) throw new BadRequestException('仅总管理员可修改 Google Ads 投流配置');
    const customerId = normalizeCustomerId(body.customerId);
    if (!/^\d{10}$/.test(customerId)) throw new BadRequestException('客户 ID 应为 10 位纯数字（Google Ads 右上角那串 123-456-7890，去掉横杠）');
    const loginCustomerId = normalizeCustomerId(body.loginCustomerId);
    if (loginCustomerId && !/^\d{10}$/.test(loginCustomerId)) throw new BadRequestException('登录客户 ID（MCC）应为 10 位纯数字');
    const rate = Number(body.exchangeRate);
    if (!Number.isFinite(rate) || rate <= 0) throw new BadRequestException('汇率必须大于 0');
    const old = await this.cfg();
    const pick = (k: keyof GoogleAdsConfig, v: any) => String(v ?? '').trim() || String((old as any)?.[k] || '');
    const developerToken = pick('developerToken', body.developerToken);
    const clientId = pick('clientId', body.clientId);
    const clientSecret = pick('clientSecret', body.clientSecret);
    const refreshToken = pick('refreshToken', body.refreshToken);
    const missing = [
      ['开发者令牌', developerToken], ['OAuth Client ID', clientId],
      ['OAuth Client Secret', clientSecret], ['Refresh Token', refreshToken],
    ].filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) throw new BadRequestException('请填写：' + missing.join('、'));
    const enc = encrypt(JSON.stringify({ developerToken, clientId, clientSecret, refreshToken, loginCustomerId, exchangeRate: rate }));
    const patch: any = { appId: clientId, accountId: customerId, credentialsEnc: enc, status: 'active' };
    const row = await this.row();
    if (row) await db.update(schema.integrations).set(patch).where(eq(schema.integrations.id, row.id));
    else await db.insert(schema.integrations).values({
      id: newId('int'), tenantId: '', type: 'google', scope: 'platform', ...patch, createdAt: Date.now(),
    } as any);
    this.tokenCache = null;
    await this.audit.log('保存 Google Ads 投流配置', 'system', ctx);
    return this.getConfig();
  }

  /** OAuth2 刷新令牌换临时 access_token（带进程内缓存）。 */
  private async accessToken(c: GoogleAdsConfig): Promise<string> {
    if (this.tokenCache && this.tokenCache.exp > Date.now() + 30000) return this.tokenCache.token;
    let res: Response;
    try {
      res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', client_id: c.clientId,
          client_secret: c.clientSecret, refresh_token: c.refreshToken,
        }).toString(),
        signal: AbortSignal.timeout(20000),
      } as any);
    } catch (e: any) { throw new BadRequestException(`Google OAuth 换取令牌网络失败：${e?.message || e}`); }
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || !data?.access_token) {
      const msg = String(data?.error_description || data?.error || `HTTP ${res.status}`);
      const hint = data?.error === 'invalid_grant' ? '（Refresh Token 已失效或被撤销，请重新做一次 OAuth 授权并更新）' : '';
      throw new BadRequestException(`Google OAuth 换取令牌失败：${msg}${hint}`);
    }
    this.tokenCache = { token: String(data.access_token), exp: Date.now() + (numeric(data.expires_in) || 3600) * 1000 };
    return this.tokenCache.token;
  }

  /** GAQL 查询，自动翻页；把 Google 的原始错误整理成可读信息。 */
  private async gaql(c: GoogleAdsConfig, query: string): Promise<any[]> {
    const token = await this.accessToken(c);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'developer-token': c.developerToken,
    };
    if (c.loginCustomerId) headers['login-customer-id'] = c.loginCustomerId;
    const out: any[] = [];
    let pageToken = '';
    let guard = 0;
    while (guard++ < 10) {
      const body: any = { query, pageSize: 10000 };
      if (pageToken) body.pageToken = pageToken;
      const res = await fetch(`${BASE}/customers/${c.customerId}/googleAds:search`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
      } as any);
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(errorOf(data, res.status).message);
      out.push(...(Array.isArray(data?.results) ? data.results : []));
      pageToken = String(data?.nextPageToken || '');
      if (!pageToken) break;
    }
    return out;
  }

  /** 账户结算币种与名称：CNY 账户花费按 1:1，外币按配置汇率换算。读失败时降级到按配置汇率换算。 */
  private async accountMeta(c: GoogleAdsConfig): Promise<{ name: string; currency: string; rate: number; needConvert: boolean }> {
    const fallback = { name: '', currency: 'USD', rate: c.exchangeRate, needConvert: true };
    try {
      const rows = await this.gaql(c, 'SELECT customer.id, customer.descriptive_name, customer.currency_code FROM customer');
      const r = rows[0] || {};
      const currency = String(r?.customer?.currencyCode ?? r?.customer?.currency_code ?? '').toUpperCase();
      const name = String(r?.customer?.descriptiveName ?? r?.customer?.descriptive_name ?? '');
      if (!currency) return fallback;
      return currency === 'CNY'
        ? { name, currency, rate: 1, needConvert: false }
        : { name, currency, rate: c.exchangeRate, needConvert: true };
    } catch { return fallback; }
  }

  /** 测试连接：换令牌 + 读账户名与结算币种。 */
  async test(user: AuthUser, ctx: AuditCtx) {
    const c = await this.requireCfg();
    try {
      const meta = await this.accountMeta(c);
      await this.audit.log('测试 Google Ads 投流连接', 'system', ctx, 'success');
      return {
        ok: true, name: meta.name, currency: meta.currency, needConvert: meta.needConvert,
        customerId: c.customerId, apiVersion: VERSION,
      };
    } catch (e: any) {
      await this.audit.log('测试 Google Ads 投流连接', 'system', ctx, 'failed');
      throw new BadRequestException(`连接失败：${e?.message || e}`);
    }
  }

  /** 诊断：逐步透传原始响应，排查「测试正常但同步无数据」。结构与 Meta 诊断一致，前端复用同一弹窗。 */
  async probe(user: AuthUser, ctx: AuditCtx) {
    const c = await this.requireCfg();
    const until = new Date().toISOString().slice(0, 10);
    const since = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const call = async (label: string, query: string) => {
      const started = Date.now();
      try {
        const rows = await this.gaql(c, query);
        return { label, ok: true, status: 200, url: `${BASE}/customers/${c.customerId}/googleAds:search`,
          rowCount: rows.length, sample: rows.slice(0, 8), rawError: null, elapsedMs: Date.now() - started };
      } catch (e: any) {
        return { label, ok: false, status: 0, url: `${BASE}/customers/${c.customerId}/googleAds:search`,
          rowCount: 0, sample: [], rawError: { message: e?.message || String(e) }, elapsedMs: Date.now() - started };
      }
    };
    const checks = await Promise.all([
      call('账户信息', 'SELECT customer.id, customer.descriptive_name, customer.currency_code FROM customer'),
      call('按天(基础字段)', `SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks FROM customer WHERE segments.date BETWEEN '${since}' AND '${until}'`),
      call('按天(含转化)', `SELECT segments.date, customer.currency_code, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM customer WHERE segments.date BETWEEN '${since}' AND '${until}'`),
      call('广告系列层', `SELECT campaign.id, campaign.name, campaign.status, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}'`),
    ]);
    await this.audit.log('Google Ads 连接诊断', 'system', ctx);
    return {
      ok: true, version: VERSION, accountId: c.customerId, since, until, checks,
      configuredEvent: '', convAnalysis: [],
      resultBasis: '成效取 metrics.conversions（转化次数）；花费取 metrics.cost_micros ÷ 1,000,000 后按账户币种换算成人民币',
    };
  }

  private async requireCfg(): Promise<GoogleAdsConfig> {
    const c = await this.cfg();
    if (!c?.developerToken || !c?.clientId || !c?.clientSecret || !c?.refreshToken || !c?.customerId) {
      throw new BadRequestException('尚未配置 Google Ads 凭证，请先到「系统设置 → Google Ads 投流」填写开发者令牌、OAuth 客户端与刷新令牌');
    }
    return c;
  }

  /** 按天 GAQL 查询：不同账户/版本对字段组合支持不一，逐套降级尝试。 */
  private async fetchDaily(c: GoogleAdsConfig, since: string, until: string) {
    const win = `segments.date BETWEEN '${since}' AND '${until}'`;
    const variants = [
      `SELECT segments.date, customer.currency_code, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM customer WHERE ${win}`,
      `SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM customer WHERE ${win}`,
      `SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.all_conversions FROM customer WHERE ${win}`,
      `SELECT segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks FROM customer WHERE ${win}`,
    ];
    let lastErr = '';
    let anySuccess = false;
    for (const query of variants) {
      try {
        const rows = await this.gaql(c, query);
        anySuccess = true;
        if (rows.length) return rows;
      } catch (e: any) { lastErr = e?.message || String(e); }
    }
    if (!anySuccess && lastErr) throw new Error(lastErr);
    return [];
  }

  /** 官方 API 同步：按天聚合后 upsert 到 ads_daily，platform='google'，与 Meta 行严格隔离。 */
  async sync(body: { since?: string; until?: string }, user: AuthUser, ctx: AuditCtx) {
    const c = await this.requireCfg();
    const until = body.until || new Date().toISOString().slice(0, 10);
    const since = body.since || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const acct = await this.accountMeta(c);
    let rows: any[];
    try { rows = await this.fetchDaily(c, since, until); }
    catch (e: any) { throw new BadRequestException(`Google Ads 接口拉取失败：${e?.message || e}`); }
    if (!rows.length) return {
      ok: true, added: 0, updated: 0, skipped: 0, since, until, rawRows: 0,
      message: `Google Ads 接口在 ${since} ~ ${until} 返回 0 条数据。可点「诊断 Google」查看原始响应，确认是账户无消耗、日期范围还是权限/开发者令牌问题。`,
    };
    const byDate = new Map<string, { cost: number; imp: number; clicks: number; conv: number; currency: string }>();
    for (const r of rows) {
      const date = String(r?.segments?.date || '').slice(0, 10);
      if (!date) continue;
      const m = r?.metrics || {};
      const v = byDate.get(date) || { cost: 0, imp: 0, clicks: 0, conv: 0, currency: '' };
      v.cost += numeric(m.costMicros ?? m.cost_micros) / 1e6;
      v.imp += numeric(m.impressions);
      v.clicks += numeric(m.clicks);
      v.conv += numeric(m.conversions ?? m.allConversions ?? m.all_conversions);
      const cur = String(r?.customer?.currencyCode ?? r?.customer?.currency_code ?? '').toUpperCase();
      if (cur && !v.currency) v.currency = cur;
      byDate.set(date, v);
    }
    const existing = await db.select().from(schema.bizRecords).where(eq(schema.bizRecords.bizType, 'ads_daily'));
    const index = new Map<string, any>();
    for (const r of existing) {
      let p: any = {}; try { p = JSON.parse(r.payload || '{}'); } catch { /* ignore */ }
      if (p.platform === 'google') index.set(String(p.date || ''), r);
    }
    let added = 0, updated = 0;
    for (const [date, v] of byDate.entries()) {
      const currency = v.currency || acct.currency;
      const rate = currency === 'CNY' ? 1 : acct.rate;
      const spend = Number((v.cost * rate).toFixed(2));
      const payload = {
        platform: 'google', date, spend,
        spendOriginal: Number(v.cost.toFixed(2)), currency, exchangeRate: rate,
        imp: v.imp, reach: 0, clicks: v.clicks, conv: Number(v.conv.toFixed(2)), countries: '',
        convEvent: 'conversions', convLabel: '转化次数（Google Ads）', convCandidates: {},
        resultSource: 'api', resultLabel: '转化次数（metrics.conversions）',
        costPerResult: v.conv ? Number((spend / v.conv).toFixed(2)) : 0,
        source: 'api', syncedAt: Date.now(),
      };
      const hit = index.get(date);
      if (hit) {
        await db.update(schema.bizRecords).set({ payload: JSON.stringify(payload), title: `Google Ads ${date}`, updatedAt: Date.now() }).where(eq(schema.bizRecords.id, hit.id));
        updated++;
      } else {
        const id = newId('biz');
        await db.insert(schema.bizRecords).values({
          id, tenantId: user.tenantId || '', storeId: '', bizType: 'ads_daily',
          title: `Google Ads ${date}`, payload: JSON.stringify(payload), status: 'active',
          createdAt: Date.now(), updatedAt: Date.now(),
        });
        index.set(date, { id });
        added++;
      }
    }
    await this.audit.log(`同步 Google Ads 投流数据 ${added}+${updated} 条`, 'ads', ctx);
    return {
      ok: true, added, updated, rawRows: rows.length, since, until, rate: acct.rate,
      accountCurrency: acct.currency, needConvert: acct.needConvert,
      convEvents: ['转化次数（metrics.conversions）'], configuredEvent: '',
    };
  }

  /** CSV 兜底：Google Ads 后台导出报表（或从 Excel 复制）按日期聚合，写 platform='google'。不依赖开发者令牌审批。 */
  async importCsv(body: { csv?: string; exchangeRate?: number | string }, user: AuthUser, ctx: AuditCtx) {
    const text = String(body.csv || '').replace(/^\uFEFF/, '').trim();
    if (!text) throw new BadRequestException('CSV 内容为空');
    const c = await this.cfg();
    let rate = numeric(body.exchangeRate) > 0 ? numeric(body.exchangeRate) : 0;
    let acctCurrency = '';
    if (c?.developerToken && c?.clientId && c?.refreshToken && c?.customerId) {
      const acct = await this.accountMeta(c);
      acctCurrency = acct.currency;
      if (!rate) rate = acct.rate;
    }
    if (!rate) rate = c?.exchangeRate || DEFAULT_RATE;
    const lines = parseCsv(text);
    if (lines.length < 2) throw new BadRequestException('CSV 至少需要表头和一行数据');
    const head = lines[0].map((h) => normalizeHeader(h));
    const col = (names: string[]) => head.findIndex((h) => names.some((n) => h.includes(n)));
    const iDate = col(['date', 'day', '日期', 'report start', 'start']);
    const iSpend = col(['cost', 'spend', '花费', '广告支出', 'amount spent', '费用']);
    const iImp = col(['impressions', '曝光', '展示次数']);
    const iClick = col(['clicks', '点击']);
    const iConv = col(['conversions', 'all conv', '转化', '成效', 'conv', 'results']);
    const iCountry = col(['country', '国家', '地区']);
    if (iDate < 0 || iSpend < 0) throw new BadRequestException('未找到「日期 / Day」或「花费 / Cost」列，请确认是 Google Ads 后台导出的报表');
    const agg = new Map<string, { spend: number; imp: number; clicks: number; conv: number; countries: Map<string, number> }>();
    for (const line of lines.slice(1)) {
      const date = parseDate(line[iDate] || '');
      if (!date) continue;
      const v = agg.get(date) || { spend: 0, imp: 0, clicks: 0, conv: 0, countries: new Map() };
      v.spend += parseNum(line[iSpend]);
      v.imp += parseNum(line[iImp]);
      v.clicks += parseNum(line[iClick]);
      v.conv += parseNum(line[iConv]);
      if (iCountry >= 0) {
        const k = String(line[iCountry] || '').trim();
        if (k) v.countries.set(k, (v.countries.get(k) || 0) + parseNum(line[iSpend]));
      }
      agg.set(date, v);
    }
    if (!agg.size) throw new BadRequestException('没有解析到有效日期行');
    const effectiveRate = acctCurrency === 'CNY' ? 1 : rate;
    const existing = await db.select().from(schema.bizRecords).where(eq(schema.bizRecords.bizType, 'ads_daily'));
    const index = new Map<string, any>();
    for (const r of existing) {
      let p: any = {}; try { p = JSON.parse(r.payload || '{}'); } catch { /* ignore */ }
      if (p.platform === 'google') index.set(String(p.date || ''), r);
    }
    let added = 0, updated = 0;
    for (const [date, v] of agg.entries()) {
      const spend = Number((v.spend * effectiveRate).toFixed(2));
      const payload = {
        platform: 'google', date, spend,
        spendOriginal: Number(v.spend.toFixed(2)), currency: acctCurrency || '', exchangeRate: effectiveRate,
        imp: v.imp, reach: 0, clicks: v.clicks, conv: v.conv,
        resultSource: 'csv_conversions', resultLabel: 'CSV 转化列',
        countries: [...v.countries.entries()].map(([k, s]) => `${k}:${(v.conv * 520 / (s || 1)).toFixed(1)}`).slice(0, 8).join(', '),
        costPerResult: v.conv ? Number((spend / v.conv).toFixed(2)) : 0,
        source: 'csv', syncedAt: Date.now(),
      };
      const hit = index.get(date);
      if (hit) {
        await db.update(schema.bizRecords).set({ payload: JSON.stringify(payload), updatedAt: Date.now() }).where(eq(schema.bizRecords.id, hit.id));
        updated++;
      } else {
        await db.insert(schema.bizRecords).values({
          id: newId('biz'), tenantId: user.tenantId || '', storeId: '', bizType: 'ads_daily',
          title: `Google Ads ${date}`, payload: JSON.stringify(payload), status: 'active',
          createdAt: Date.now(), updatedAt: Date.now(),
        });
        added++;
      }
    }
    await this.audit.log(`导入 Google Ads CSV ${added}+${updated} 天`, 'ads', ctx);
    return { ok: true, added, updated, days: agg.size, rate: effectiveRate, accountCurrency: acctCurrency || '' };
  }

  /** 广告系列表现：按 campaign 聚合，列状态与花费口径与 Meta 系列表一致（不落库）。 */
  async fetchCampaigns(since?: string, until?: string) {
    const c = await this.requireCfg();
    const untilD = until || new Date().toISOString().slice(0, 10);
    const sinceD = since || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const acct = await this.accountMeta(c);
    const win = `segments.date BETWEEN '${sinceD}' AND '${untilD}'`;
    const variants = [
      `SELECT campaign.id, campaign.name, campaign.status, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE ${win}`,
      `SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE ${win}`,
      `SELECT campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE ${win}`,
    ];
    let list: any[] = []; let lastErr = '';
    for (const query of variants) {
      try { list = await this.gaql(c, query); if (list.length) break; }
      catch (e: any) { lastErr = e?.message || String(e); }
    }
    const map = new Map<string, any>();
    for (const r of list) {
      const id = String(r?.campaign?.id || '').trim();
      const key = id || String(r?.campaign?.name || '未知系列');
      const m = r?.metrics || {};
      const v = map.get(key) || { campaignId: id, name: String(r?.campaign?.name || ''), status: String(r?.campaign?.status || ''),
        spend: 0, imp: 0, reach: 0, clicks: 0, conv: 0, convEvent: '', resultSource: '' };
      v.spend += numeric(m.costMicros ?? m.cost_micros) / 1e6 * acct.rate;
      v.imp += numeric(m.impressions);
      v.clicks += numeric(m.clicks);
      v.conv += numeric(m.conversions);
      if (!v.status && r?.campaign?.status) v.status = String(r.campaign.status);
      if (!v.name && r?.campaign?.name) v.name = String(r.campaign.name);
      map.set(key, v);
    }
    const campaigns = [...map.values()]
      .filter((v) => !v.status || v.status === 'ENABLED')
      .map((v) => ({ ...v, ...finalizeAggregated(v) }))
      .sort((a, b) => b.spend - a.spend);
    return {
      ok: true, since: sinceD, until: untilD,
      accountCurrency: acct.currency, rate: acct.rate, needConvert: acct.needConvert,
      campaigns, statusFiltered: true, totals: { campaigns: campaigns.length },
      rawRows: list.length,
      message: campaigns.length ? '' : `Google Ads 在 ${sinceD} ~ ${untilD} 未返回广告系列数据${lastErr ? '：' + lastErr : '。可点「诊断 Google」排查'}。`,
    };
  }
}

function normalizeHeader(h: string) { return String(h || '').toLowerCase().replace(/[\s_"']/g, ''); }
function parseNum(v: any) { const n = Number(String(v ?? '').replace(/[¥$,%\s,]/g, '')); return Number.isFinite(n) ? n : 0; }
function parseDate(v: any) {
  const s = String(v || '').trim();
  if (!s) return '';
  let m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return '';
}

/** 轻量 CSV 解析：支持引号包裹、字段内逗号、换行。 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; continue; }
    if (ch === '\r') continue;
    field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim()));
}
