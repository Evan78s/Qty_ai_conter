import { Injectable, BadRequestException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { db, schema } from '../../db';
import { encrypt, decrypt, maskSecret } from '../../common/crypto';
import { newId } from '../../db/schema';
import type { AuthUser } from '../../common/context';
import type { AuditCtx } from '../../common/audit.service';
import { AuditService } from '../../common/audit.service';
// 指标换算纯函数抽到 ./metrics：原始 insights 行走 metricsOf()，
// 已按 campaign_id 累加的汇总行走 finalizeAggregated()，两者绝不能混用。
import { pickResults, finalizeAggregated } from './metrics';

// 使用较新的稳定版本。v21.0 已较旧，Meta 自 2026-07 起启用 Marketing API 自动升级，
// 老版本 insights 的字段/行为可能已变化，导致「测试连接正常但 insights 为空」。
const GRAPH = 'https://graph.facebook.com/v24.0';

interface MetaConfig {
  accessToken: string;
  businessId: string;
  accountId: string;
  exchangeRate: number;
  conversionAction: string;
  /** 客单价（元）：仅在看板没有真实成交数据时用于 ROAS 估算 */
  aov: number;
}
const DEFAULT_AOV = 400;

function normalizeAct(id: string) {
  const s = String(id || '').trim().replace(/^act_/i, '');
  return s ? `act_${s}` : '';
}

@Injectable()
export class MetaService {
  constructor(private audit: AuditService) {}

  private async row() {
    const rows = await db.select().from(schema.integrations).where(eq(schema.integrations.type, 'meta'));
    return rows[0];
  }

  private async cfg(): Promise<MetaConfig | null> {
    const row = await this.row();
    if (!row?.credentialsEnc) return null;
    try {
      const o = JSON.parse(decrypt(row.credentialsEnc));
      return {
        accessToken: o.accessToken || '',
        businessId: row.appId || '',
        accountId: row.accountId || '',
        exchangeRate: Number(o.exchangeRate) > 0 ? Number(o.exchangeRate) : 7.2,
        conversionAction: o.conversionAction || '',
        aov: Number(o.aov) > 0 ? Number(o.aov) : DEFAULT_AOV,
      };
    } catch {
      return null;
    }
  }

  async getConfig() {
    const row = await this.row();
    const c = await this.cfg();
    return {
      ok: true,
      configured: !!c?.accessToken && !!c?.accountId,
      accessTokenMasked: c ? maskSecret(c.accessToken) : '',
      businessId: c?.businessId || row?.appId || '',
      accountId: c?.accountId || row?.accountId || '',
      exchangeRate: c?.exchangeRate ?? 7.2,
      conversionAction: c?.conversionAction || '',
      aov: c?.aov ?? DEFAULT_AOV,
      updatedAt: row?.createdAt || 0,
    };
  }

  async saveConfig(body: {
    accessToken?: string; businessId?: string; accountId?: string;
    exchangeRate?: number | string; conversionAction?: string; aov?: number | string;
  }, user: AuthUser, ctx: AuditCtx) {
    if (!user.isSuper) throw new BadRequestException('仅总管理员可修改 Meta 投流配置');
    const accountId = String(body.accountId || '').trim().replace(/^act_/i, '');
    if (!/^\d+$/.test(accountId)) throw new BadRequestException('广告账户 ID 应为纯数字（URL 里 act= 后面那段）');
    const rate = Number(body.exchangeRate);
    if (!Number.isFinite(rate) || rate <= 0) throw new BadRequestException('汇率必须大于 0');
    const row = await this.row();
    const old = await this.cfg();
    const token = String(body.accessToken || '').trim() || old?.accessToken || '';
    if (!token) throw new BadRequestException('请填写 Meta Access Token');
    const aovNum = Number(body.aov);
    const aov = Number.isFinite(aovNum) && aovNum > 0 ? aovNum : (old?.aov || DEFAULT_AOV);
    const enc = encrypt(JSON.stringify({
      accessToken: token,
      exchangeRate: rate,
      conversionAction: String(body.conversionAction || '').trim(),
      aov,
    }));
    const patch: any = {
      appId: String(body.businessId || '').trim(),
      accountId,
      credentialsEnc: enc,
      status: 'active',
    };
    if (row) await db.update(schema.integrations).set(patch).where(eq(schema.integrations.id, row.id));
    else await db.insert(schema.integrations).values({
      id: newId('int'), tenantId: '', type: 'meta', scope: 'platform', ...patch, createdAt: Date.now(),
    } as any);
    await this.audit.log('保存 Meta 投流配置', 'system', ctx);
    return this.getConfig();
  }

  /** 测试：读广告账户名称与状态，验证 Token 与账户权限。 */
  async test(user: AuthUser, ctx: AuditCtx) {
    const c = await this.cfg();
    if (!c?.accessToken || !c.accountId) throw new BadRequestException('尚未配置 Meta Token 或广告账户 ID');
    const url = `${GRAPH}/${normalizeAct(c.accountId)}?fields=name,account_status,currency,timezone_name&access_token=${encodeURIComponent(c.accessToken)}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) } as any);
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      await this.audit.log('测试 Meta 投流连接', 'system', ctx, 'success');
      return { ok: true, name: data.name || '', accountStatus: data.account_status, currency: data.currency || '', timezone: data.timezone_name || '' };
    } catch (e: any) {
      await this.audit.log('测试 Meta 投流连接', 'system', ctx, 'failed');
      throw new BadRequestException(`连接失败：${e?.message || e}`);
    }
  }

  /**
   * 诊断：把 Graph API 的原始响应透传出来，用于排查「测试连接正常但看板无数据」。
   * 分别请求账户信息、最简 insights、带 actions 的完整 insights，记录每步的 URL/状态/原始错误。
   */
  async probe(user: AuthUser, ctx: AuditCtx) {
    const c = await this.cfg();
    if (!c?.accessToken || !c.accountId) throw new BadRequestException('尚未配置 Meta Token 或广告账户 ID');
    const act = normalizeAct(c.accountId);
    const until = new Date().toISOString().slice(0, 10);
    const since = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const token = c.accessToken;
    const mask = (u: string) => u.replace(/access_token=[^&]+/, 'access_token=***');

    const call = async (label: string, url: string) => {
      const started = Date.now();
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) } as any);
        const rawText = await res.text();
        let data: any; try { data = JSON.parse(rawText); } catch { data = { raw: rawText.slice(0, 500) }; }
        const rows = Array.isArray(data?.data) ? data.data : [];
        return {
          label, ok: res.ok, status: res.status, url: mask(url),
          rowCount: rows.length,
          sample: rows.slice(0, 8),
          rawError: data?.error ? { message: data.error.message, code: data.error.code, type: data.error.type, subcode: data.error.error_subcode, fbtrace_id: data.error.fbtrace_id } : null,
          elapsedMs: Date.now() - started,
        };
      } catch (e: any) {
        return { label, ok: false, status: 0, url: mask(url), rowCount: 0, sample: [], rawError: { message: e?.message || String(e) }, elapsedMs: Date.now() - started };
      }
    };

    const accountUrl = `${GRAPH}/${act}?fields=name,account_status,currency,timezone_name&access_token=${encodeURIComponent(token)}`;
    const insightBase = `${GRAPH}/${act}/insights?` + new URLSearchParams({
      level: 'account', time_range: JSON.stringify({ since, until }), limit: '5', access_token: token,
    }).toString();
    const insightMinimal = `${GRAPH}/${act}/insights?` + new URLSearchParams({
      level: 'account', time_increment: '1', time_range: JSON.stringify({ since, until }),
      fields: 'date_start,spend,impressions,clicks', limit: '5', access_token: token,
    }).toString();
    const insightFull = `${GRAPH}/${act}/insights?` + new URLSearchParams({
      level: 'account', time_increment: '1', time_range: JSON.stringify({ since, until }),
      fields: 'date_start,spend,impressions,reach,clicks,actions,objective_results,objective', limit: '5', access_token: token,
    }).toString();
    const insightCountry = `${GRAPH}/${act}/insights?` + new URLSearchParams({
      level: 'account', breakdowns: 'country', time_range: JSON.stringify({ since, until }),
      // country 由 breakdowns 返回，不能写进 fields（新版 API 会报 #100）
      fields: 'spend,clicks,actions,objective_results', limit: '5', access_token: token,
    }).toString();
    // 层级原始样本：核对「成效」口径必须看 campaign / adset 层的原始 actions，
    // account 层无法反映某一具体系列/广告组的成效事件构成。
    const insightCampaign = `${GRAPH}/${act}/insights?` + new URLSearchParams({
      level: 'campaign', time_range: JSON.stringify({ since, until }),
      fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions,objective_results,objective', limit: '8', access_token: token,
    }).toString();
    const insightAdset = `${GRAPH}/${act}/insights?` + new URLSearchParams({
      level: 'adset', time_range: JSON.stringify({ since, until }),
      fields: 'campaign_id,adset_id,adset_name,spend,impressions,clicks,actions,objective_results,objective', limit: '8', access_token: token,
    }).toString();

    const checks = await Promise.all([
      call('账户信息', accountUrl),
      call('insights-最简(无time_increment/无字段)', insightBase),
      call('insights-按天(基础字段)', insightMinimal),
      call('insights-按天(含reach/actions)', insightFull),
      call('insights-按国家(breakdowns=country)', insightCountry),
      call('insights-广告系列层(含actions)', insightCampaign),
      call('insights-广告组层(含actions)', insightAdset),
    ]);
    // 从所有含 actions 的样本里算出「成效」口径：账户层、广告系列层、广告组层都要看，
    // 才能真正定位「系列显示 1、Ads Manager 显示 176」这类层级口径不一致的问题。
    const convAnalysis = checks
      .filter((ck) => ck.label.includes('actions') && ck.sample?.length)
      .flatMap((ck) => ck.sample.map((s: any) => {
        const p = pickResults(s, c.conversionAction);
        const scope = ck.label.includes('广告系列') ? '广告系列' : ck.label.includes('广告组') ? '广告组' : ck.label.includes('国家') ? '国家' : '账户';
        const name = String(s.campaign_name || s.adset_name || s.country || '');
        return { scope, name, event: p.event, label: p.label, results: p.results, source: p.source, candidates: p.candidates };
      }));
    await this.audit.log('Meta 连接诊断', 'system', ctx);
    return {
      ok: true, version: GRAPH, accountId: act, since, until, checks,
      configuredEvent: c.conversionAction || '', convAnalysis,
      resultBasis: '优先取 Meta 官方成效 objective_results，缺失时回退到转化事件/白名单',
    };
  }

  private async fetchInsights(c: MetaConfig, since: string, until: string) {
    // 先带官方成效字段；若账户/API 版本不支持该字段则降级到旧字段组合，不能让同步整体失败。
    const fieldVariants = [
      'date_start,spend,impressions,reach,clicks,actions,objective_results,objective',
      'date_start,spend,impressions,reach,clicks,actions',
    ];
    let lastErr = '';
    let anySuccess = false;
    for (const fields of fieldVariants) {
      const url = `${GRAPH}/${normalizeAct(c.accountId)}/insights?` + new URLSearchParams({
        level: 'account', time_increment: '1', time_range: JSON.stringify({ since, until }),
        fields, limit: '500', access_token: c.accessToken,
      }).toString();
      try {
        const rows = await this.fetchGraphList(url);
        anySuccess = true;
        if (rows.length) return rows;
      } catch (e: any) { lastErr = e?.message || String(e); }
    }
    if (!anySuccess && lastErr) throw new Error(lastErr);
    return [];
  }

  /** 通用 Graph 列表分页拉取（最多 10 页），供体系结构与层级 insights 共用。 */
  private async fetchGraphList(url: string): Promise<any[]> {
    const out: any[] = [];
    let next: string | undefined = url;
    let guard = 0;
    while (next && guard++ < 10) {
      const res = await fetch(next, { signal: AbortSignal.timeout(60000) } as any);
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      out.push(...(Array.isArray(data?.data) ? data.data : []));
      next = data?.paging?.next;
    }
    return out;
  }

  /** 拉取当前在跑（ACTIVE）的系列/广告组/广告，建立状态集合与归属关系。 */
  private async fetchActiveTree(c: MetaConfig) {
    const act = normalizeAct(c.accountId);
    const url = (node: string, fields: string) => `${GRAPH}/${act}/${node}?`
      + new URLSearchParams({ fields, limit: '500', access_token: c.accessToken }).toString();
    // 不同 API 版本对 campaign_id / adset_id 直出字段支持不一，失败时换嵌套对象写法
    const nodeList = async (node: string, variants: string[]) => {
      for (const fields of variants) {
        try {
          const rows = await this.fetchGraphList(url(node, fields));
          if (rows.length) return rows;
        } catch { /* 换下一套字段 */ }
      }
      return [] as any[];
    };
    const [camps, adsets, ads] = await Promise.all([
      nodeList('campaigns', ['id,name,effective_status,status']),
      nodeList('adsets', ['id,name,campaign_id,effective_status,status', 'id,name,campaign{id},effective_status,status']),
      nodeList('ads', ['id,name,campaign_id,adset_id,effective_status,status', 'id,name,campaign{id},adset{id},effective_status,status']),
    ]);
    // 系列状态一个都读不到时不能按「全部关闭」处理，交由调用方降级显示全部
    if (!camps.length) return null;
    const active = (r: any) => String(r?.effective_status || r?.status || '').toUpperCase() === 'ACTIVE';
    const cid = (r: any) => String(r?.campaign_id || r?.campaign?.id || '');
    const aid = (r: any) => String(r?.adset_id || r?.adset?.id || '');
    const activeAdsets = adsets.filter(active);
    const activeAds = ads.filter(active);
    const adsetsByCampaign = new Map<string, number>();
    const adsByCampaign = new Map<string, number>();
    const adsetMeta = new Map<string, { name: string; campaignId: string }>();
    const adMeta = new Map<string, { name: string; campaignId: string; adsetId: string }>();
    for (const a of activeAdsets) {
      const id = String(a.id || ''); const cc = cid(a);
      if (cc) adsetsByCampaign.set(cc, (adsetsByCampaign.get(cc) || 0) + 1);
      if (id) adsetMeta.set(id, { name: String(a.name || ''), campaignId: cc });
    }
    for (const a of activeAds) {
      const id = String(a.id || ''); const cc = cid(a);
      if (cc) adsByCampaign.set(cc, (adsByCampaign.get(cc) || 0) + 1);
      if (id) adMeta.set(id, { name: String(a.name || ''), campaignId: cc, adsetId: aid(a) });
    }
    return {
      campaignIds: new Set(camps.filter(active).map((r) => String(r.id || ''))),
      campaignNames: new Map(camps.filter(active).map((r) => [String(r.id || ''), String(r.name || '')])),
      adsetIds: new Set(adsetMeta.keys()), adIds: new Set(adMeta.keys()),
      adsetsByCampaign, adsByCampaign, adsetMeta, adMeta,
    };
  }

  /** 拉取广告组/广告层级的 insights，只保留 ACTIVE 实体对应的行；失败返回空数组不影响主流程。 */
  private async fetchTreeInsights(c: MetaConfig, level: 'adset' | 'ad', since: string, until: string) {
    const variants = level === 'adset'
      ? [
          'campaign_id,adset_id,adset_name,spend,impressions,reach,clicks,actions,objective_results',
          'campaign_id,adset_id,adset_name,spend,impressions,reach,clicks,actions',
          'adset_id,spend,impressions,clicks,actions',
        ]
      : [
          'campaign_id,adset_id,ad_id,ad_name,spend,impressions,reach,clicks,actions,objective_results',
          'campaign_id,adset_id,ad_id,ad_name,spend,impressions,reach,clicks,actions',
          'ad_id,spend,impressions,clicks,actions',
        ];
    for (const fields of variants) {
      try {
        const out = await this.fetchGraphList(`${GRAPH}/${normalizeAct(c.accountId)}/insights?`
          + new URLSearchParams({ level, time_range: JSON.stringify({ since, until }), fields, limit: '500', access_token: c.accessToken }).toString());
        if (out.length) return out;
      } catch { /* 换下一套字段 */ }
    }
    return [];
  }

  /**
   * 按广告系列(campaign)拉取数据，供「广告系列表现」表格使用。
   * Meta Marketing API 用 level=campaign + fields=campaign_id,campaign_name,... 返回每个系列汇总。
   * 与按天数据一样：成效优先取 Meta 官方 objective_results，缺失回退转化事件白名单；花费按账户结算币种换算成人民币。
   * 多套字段降级尝试，兼容不同 API 版本对 campaign_name 的支持差异。
   */
  async fetchCampaigns(since?: string, until?: string) {
    const c = await this.cfg();
    if (!c?.accessToken || !c.accountId) throw new BadRequestException('尚未配置 Meta Token 或广告账户 ID');
    const untilD = until || new Date().toISOString().slice(0, 10);
    const sinceD = since || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const acct = await this.accountCurrency(c);
    // 并行拉取：在跑的系列/广告组/广告状态 + 层级效果数据；任一失败都降级，不影响主看板数据
    const [activeTree, adsetRows, adRows] = await Promise.all([
      this.fetchActiveTree(c).catch(() => null),
      this.fetchTreeInsights(c, 'adset', sinceD, untilD).catch(() => [] as any[]),
      this.fetchTreeInsights(c, 'ad', sinceD, untilD).catch(() => [] as any[]),
    ]);

    // 字段组合降级：带 campaign_name 优先，退到只有 campaign_id
    const fieldVariants = [
      'campaign_id,campaign_name,spend,impressions,reach,clicks,actions,objective_results,objective',
      'campaign_id,campaign_name,spend,impressions,reach,clicks,actions,objective_results',
      'campaign_id,campaign_name,spend,impressions,reach,clicks,actions',
      'campaign_id,campaign_name,spend,impressions,clicks,actions',
      'campaign_id,spend,impressions,clicks,actions',
      'campaign_id,spend,clicks,actions',
    ];
    let list: any[] = [];
    let lastErr = '';
    for (const fields of fieldVariants) {
      try {
        const url = `${GRAPH}/${normalizeAct(c.accountId)}/insights?` + new URLSearchParams({
          level: 'campaign',
          time_range: JSON.stringify({ since: sinceD, until: untilD }),
          fields,
          limit: '500',
          access_token: c.accessToken,
        }).toString();
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) } as any);
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok) { lastErr = data?.error?.message || `HTTP ${res.status}`; continue; }
        list = Array.isArray(data?.data) ? data.data : [];
        if (list.length) break;
      } catch (e: any) { lastErr = e?.message || String(e); }
    }

    // 按 campaign_id 聚合（API 通常已按系列汇总，这里兜底合并同名/分页的重复项）
    const map = new Map<string, any>();
    const convEvents = new Set<string>();
    for (const r of list) {
      const id = String(r.campaign_id || r.id || '').trim();
      const key = id || String(r.campaign_name || '未知系列');
      const v = map.get(key) || {
        campaignId: id, name: String(r.campaign_name || r.name || ''),
        // spend 已在下面乘过 acct.rate 换算成人民币，finalizeAggregated 绝不再乘一次。
        spend: 0, imp: 0, reach: 0, clicks: 0, conv: 0, convEvent: '', resultSource: '',
      };
      const spendOrig = Number(r.spend) || 0;
      v.spend += spendOrig * acct.rate;
      v.imp += Number(r.impressions) || 0;
      v.reach += Number(r.reach) || 0;
      v.clicks += Number(r.clicks) || 0;
      const pick = pickResults(r, c.conversionAction);
      v.conv += pick.results;
      if (!v.convEvent && pick.label) v.convEvent = pick.label;
      if (!v.resultSource) v.resultSource = pick.source;
      if (pick.event && pick.source !== 'objective_results') convEvents.add(`${pick.event}（${pick.label}）`);
      if (!v.name && r.campaign_name) v.name = String(r.campaign_name);
      map.set(key, v);
    }
    // 只保留当前在跑（ACTIVE）的系列；读取状态失败时降级显示全部，避免白屏
    const campaigns = [...map.values()]
      .filter((v) => !activeTree || !v.campaignId || activeTree.campaignIds.has(v.campaignId))
      .map((v) => ({
        ...v,
        // 汇总行必须用 finalizeAggregated：它保留已累加的 imp / conv，且不再二次换算汇率。
        // 旧代码对汇总行调 metricsOf(v, ...)，汇总行没有 actions / impressions 字段，
        // 导致系列层转化与曝光恒为 0 → CPA / CPM 全显示 ¥0。
        ...finalizeAggregated(v),
        activeAdsets: activeTree?.adsetsByCampaign.get(v.campaignId) || 0,
        activeAds: activeTree?.adsByCampaign.get(v.campaignId) || 0,
      }))
      .sort((a, b) => b.spend - a.spend);

    // 层级 insights 可能按天/分页返回同一实体的多行，必须按 id 累加后再算 CPA/CPM。
    // 旧代码用 find() 只取第一行，会漏掉后续行的花费与转化，明细也会偏低。
    const aggregateBy = (rows: any[], idKey: string) => {
      const map = new Map<string, any>();
      for (const r of rows) {
        const id = String(r?.[idKey] || r?.id || '').trim();
        if (!id) continue;
        const v = map.get(id) || { spend: 0, imp: 0, reach: 0, clicks: 0, conv: 0, convEvent: '', resultSource: '', name: '' };
        v.spend += (Number(r.spend) || 0) * acct.rate;
        v.imp += Number(r.impressions) || 0;
        v.reach += Number(r.reach) || 0;
        v.clicks += Number(r.clicks) || 0;
        const pick = pickResults(r, c.conversionAction);
        v.conv += pick.results;
        if (!v.convEvent && pick.label) v.convEvent = pick.label;
        if (!v.resultSource) v.resultSource = pick.source;
        if (!v.name) v.name = String(r.adset_name || r.ad_name || r.name || '');
        map.set(id, v);
      }
      return map;
    };
    const adsetAgg = aggregateBy(adsetRows, 'adset_id');
    const adAgg = aggregateBy(adRows, 'ad_id');
    const emptyAgg: any = { spend: 0, imp: 0, reach: 0, clicks: 0, conv: 0, convEvent: '', resultSource: '', name: '' };

    // 在跑的广告组 / 广告明细（只列 ACTIVE 实体，效果取层级 insights 的同日期范围）
    const adsets = activeTree ? [...activeTree.adsetMeta.entries()].map(([id, m]) => {
      const agg = adsetAgg.get(id) || emptyAgg;
      return {
        id, name: m.name || agg.name || id,
        campaignId: m.campaignId, campaignName: activeTree.campaignNames.get(m.campaignId) || '',
        ...finalizeAggregated(agg),
      };
    }).sort((a, b) => b.spend - a.spend) : [];
    const ads = activeTree ? [...activeTree.adMeta.entries()].map(([id, m]) => {
      const agg = adAgg.get(id) || emptyAgg;
      return {
        id, name: m.name || agg.name || id,
        campaignId: m.campaignId, campaignName: activeTree.campaignNames.get(m.campaignId) || '',
        adsetId: m.adsetId, adsetName: activeTree.adsetMeta.get(m.adsetId)?.name || '',
        ...finalizeAggregated(agg),
      };
    }).sort((a, b) => b.spend - a.spend) : [];

    return {
      ok: true, since: sinceD, until: untilD,
      accountCurrency: acct.currency, rate: acct.rate, needConvert: acct.needConvert,
      campaigns, adsets, ads,
      statusFiltered: !!activeTree,
      totals: { campaigns: campaigns.length, adsets: adsets.length, ads: ads.length },
      rawRows: list.length,
      convEvents: [...convEvents],
      message: campaigns.length
        ? (activeTree ? '' : '未能读取广告投放状态，已显示全部系列（可能含已关闭系列）')
        : `Meta 在 ${sinceD} ~ ${untilD} 未返回广告系列数据${lastErr ? '：' + lastErr : '。可点「诊断 Meta」排查'}。`,
    };
  }

  /**
   * 按国家取花费与转化，供「投放国家/地区表现」使用；失败不影响主流程。
   * 不同账户对 breakdowns=country 的字段组合支持不一，逐套尝试直到拿到数据。
   */
  private async fetchCountries(c: MetaConfig, since: string, until: string): Promise<string> {
    const base: any = {
      level: 'account', breakdowns: 'country',
      time_range: JSON.stringify({ since, until }),
      limit: '500', access_token: c.accessToken,
    };
    // 关键：新版 Graph API 下 country 由 breakdowns 返回，不能再写进 fields，
    // 否则报 "(#100) country is not valid for fields param"。fields 里只放指标。
    const variants = [
      { ...base, fields: 'spend,clicks,actions,objective_results' },
      { ...base, fields: 'spend,clicks,actions' },
      { ...base, fields: 'spend,impressions,clicks' },
      { ...base, fields: 'spend', time_increment: '1' },
      { ...base, fields: 'spend' },
    ];
    for (const params of variants) {
      try {
        const url = `${GRAPH}/${normalizeAct(c.accountId)}/insights?` + new URLSearchParams(params).toString();
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) } as any);
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok) continue;
        const list = Array.isArray(data?.data) ? data.data : [];
        if (!list.length) continue;
        const map = new Map<string, { spend: number; conv: number }>();
        for (const r of list) {
          const k = String(r.country || '其他');
          const v = map.get(k) || { spend: 0, conv: 0 };
          v.spend += Number(r.spend) || 0;
          v.conv += pickResults(r, c.conversionAction).results;
          map.set(k, v);
        }
        const out = [...map.entries()]
          .filter(([, v]) => v.spend > 0)
          .map(([k, v]) => `${k}:${(v.conv * 520 / v.spend).toFixed(1)}`)
          .slice(0, 8).join(', ');
        if (out) return out;
      } catch { /* 尝试下一套 */ }
    }
    return '';
  }

  /**
   * 读取广告账户的结算币种。Meta insights 的 spend 就是该币种的金额，
   * 因此只有外币账户才需要换算；人民币(CNY)账户按 1:1 直接显示。
   * 读取失败时回退到「按配置汇率换算」的旧行为，不影响主流程。
   */
  private async accountCurrency(c: MetaConfig): Promise<{ currency: string; rate: number; needConvert: boolean }> {
    const fallback = { currency: 'USD', rate: c.exchangeRate, needConvert: true };
    try {
      const url = `${GRAPH}/${normalizeAct(c.accountId)}?fields=currency&access_token=${encodeURIComponent(c.accessToken)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) } as any);
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) return fallback;
      const cur = String(data.currency || '').toUpperCase();
      if (!cur) return fallback;
      // 人民币结算：spend 已是人民币，不做任何换算
      if (cur === 'CNY') return { currency: cur, rate: 1, needConvert: false };
      // 其它外币：使用配置的「该币种→人民币」汇率（界面文案已提示按账户币种填写）
      return { currency: cur, rate: c.exchangeRate, needConvert: true };
    } catch {
      return fallback;
    }
  }

  /** Graph API 同步：按天 upsert 到 ads_daily，按账户结算币种决定是否换算成人民币。 */
  async sync(body: { since?: string; until?: string }, user: AuthUser, ctx: AuditCtx) {
    const c = await this.cfg();
    if (!c?.accessToken || !c.accountId) throw new BadRequestException('尚未配置 Meta Token 或广告账户 ID，请先到「系统设置 → Meta 投流」配置');
    const until = body.until || new Date().toISOString().slice(0, 10);
    const since = body.since || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const acct = await this.accountCurrency(c);
    let rows: any[];
    try {
      rows = await this.fetchInsights(c, since, until);
    } catch (e: any) {
      throw new BadRequestException(`Meta 接口拉取失败：${e?.message || e}`);
    }
    if (!rows.length) return {
      ok: true, added: 0, updated: 0, skipped: 0, since, until, rawRows: 0,
      message: `Meta 接口在 ${since} ~ ${until} 返回 0 条数据。可点「诊断 Meta」查看原始响应，确认是账户无消耗、日期范围还是权限/版本问题。`,
    };
    const countries = await this.fetchCountries(c, since, until);
    const existing = await db.select().from(schema.bizRecords).where(eq(schema.bizRecords.bizType, 'ads_daily'));
    const index = new Map<string, any>();
    for (const r of existing) {
      let p: any = {}; try { p = JSON.parse(r.payload || '{}'); } catch { /* ignore */ }
      if ((p.platform || 'meta') === 'meta') index.set(String(p.date || ''), r);
    }
    let added = 0, updated = 0;
    const convEvents = new Set<string>();       // 本次实际采用的成效口径，供前端核对
    for (const r of rows) {
      const date = String(r.date_start || '').slice(0, 10);
      if (!date) continue;
      const spendUsd = Number(r.spend) || 0;
      const pick = pickResults(r, c.conversionAction);
      const conv = pick.results;
      if (pick.source === 'objective_results') convEvents.add('官方成效（objective_results）');
      else if (pick.event) convEvents.add(`${pick.event}（${pick.label}）`);
      const payload = {
        platform: 'meta', date,
        spend: Number((spendUsd * acct.rate).toFixed(2)),
        spendOriginal: spendUsd, currency: acct.currency, exchangeRate: acct.rate,
        imp: Number(r.impressions) || 0,
        reach: Number(r.reach) || 0,
        clicks: Number(r.clicks) || 0,
        conv, countries,
        // 成效口径透明化：官方成效优先；回退时记录采用的事件与候选计数，便于核对数字
        convEvent: pick.event, convLabel: pick.label, convCandidates: pick.candidates,
        resultSource: pick.source, resultLabel: pick.label,
        costPerResult: conv ? Number((spendUsd / conv).toFixed(2)) : 0,
        source: 'api', syncedAt: Date.now(),
      };
      const hit = index.get(date);
      if (hit) {
        await db.update(schema.bizRecords).set({ payload: JSON.stringify(payload), title: `Meta ${date}`, updatedAt: Date.now() }).where(eq(schema.bizRecords.id, hit.id));
        updated++;
      } else {
        const id = newId('biz');
        await db.insert(schema.bizRecords).values({
          id, tenantId: user.tenantId || '', storeId: '', bizType: 'ads_daily',
          title: `Meta ${date}`, payload: JSON.stringify(payload), status: 'active',
          createdAt: Date.now(), updatedAt: Date.now(),
        });
        index.set(date, { id });
        added++;
      }
    }
    await this.audit.log(`同步 Meta 投流数据 ${added}+${updated} 条`, 'ads', ctx);
    return {
      ok: true, added, updated, rawRows: rows.length, since, until, rate: acct.rate,
      accountCurrency: acct.currency, needConvert: acct.needConvert,
      convEvents: [...convEvents], configuredEvent: c.conversionAction || '',
    };
  }

  /** CSV 导入：支持 Ads Manager 导出格式，按日期聚合后 upsert。 */
  async importCsv(body: { csv?: string; exchangeRate?: number | string }, user: AuthUser, ctx: AuditCtx) {
    const text = String(body.csv || '').replace(/^\uFEFF/, '').trim();
    if (!text) throw new BadRequestException('CSV 内容为空');
    const c = await this.cfg();
    // 与 API 同步一致：先读账户结算币种，人民币账户强制 1:1，避免把已人民币的 CSV 金额再乘汇率。
    // 用户在弹窗里显式传入汇率时仍以其为准（高级用法）。
    let rate = Number(body.exchangeRate) > 0 ? Number(body.exchangeRate) : 0;
    let acctCurrency = '';
    if (c?.accessToken && c?.accountId) {
      const acct = await this.accountCurrency(c);
      acctCurrency = acct.currency;
      if (!rate) rate = acct.rate;
    }
    if (!rate) rate = c?.exchangeRate || 7.2;
    const lines = parseCsv(text);
    if (lines.length < 2) throw new BadRequestException('CSV 至少需要表头和一行数据');
    const head = lines[0].map((h) => normalizeHeader(h));
    const col = (names: string[]) => head.findIndex((h) => names.some((n) => h.includes(n)));
    const iDate = col(['date', '日期', 'report start', 'start']);
    const iSpend = col(['amount spent', 'spend', '花费', '花费金额', 'ad spend']);
    const iImp = col(['impressions', '曝光']);
    const iClick = col(['clicks', '点击']);
    const iConv = col(['results', '成效', 'conversions', '转化', '结果']);
    const iReach = col(['reach', '覆盖', '触达']);
    const iCountry = col(['country', '国家', '地区']);
    if (iDate < 0 || iSpend < 0) throw new BadRequestException('未找到「日期」或「花费」列，请确认是 Ads Manager 导出的 CSV');
    const agg = new Map<string, { spend: number; imp: number; clicks: number; conv: number; reach: number; countries: Map<string, number> }>();
    for (const line of lines.slice(1)) {
      const date = parseDate(line[iDate] || '');
      if (!date) continue;
      const v = agg.get(date) || { spend: 0, imp: 0, clicks: 0, conv: 0, reach: 0, countries: new Map() };
      v.spend += parseNum(line[iSpend]);
      v.imp += parseNum(line[iImp]);
      v.clicks += parseNum(line[iClick]);
      v.conv += parseNum(line[iConv]);
      v.reach += parseNum(line[iReach]);
      if (iCountry >= 0) {
        const k = String(line[iCountry] || '').trim();
        if (k) v.countries.set(k, (v.countries.get(k) || 0) + parseNum(line[iSpend]));
      }
      agg.set(date, v);
    }
    if (!agg.size) throw new BadRequestException('没有解析到有效日期行');
    const existing = await db.select().from(schema.bizRecords).where(eq(schema.bizRecords.bizType, 'ads_daily'));
    const index = new Map<string, any>();
    for (const r of existing) {
      let p: any = {}; try { p = JSON.parse(r.payload || '{}'); } catch { /* ignore */ }
      if ((p.platform || 'meta') === 'meta') index.set(String(p.date || ''), r);
    }
    let added = 0, updated = 0;
    for (const [date, v] of agg.entries()) {
      const payload = {
        platform: 'meta', date,
        spend: Number((v.spend * rate).toFixed(2)), spendOriginal: v.spend, currency: acctCurrency || 'USD', exchangeRate: rate,
        imp: v.imp, reach: v.reach, clicks: v.clicks, conv: v.conv,
        resultSource: 'csv_results', resultLabel: 'CSV 成效列',
        countries: [...v.countries.entries()].map(([k, s]) => `${k}:${(v.conv * 520 / (s || 1)).toFixed(1)}`).slice(0, 8).join(', '),
        costPerResult: v.conv ? Number((v.spend / v.conv).toFixed(2)) : 0,
        source: 'csv', syncedAt: Date.now(),
      };
      const hit = index.get(date);
      if (hit) {
        await db.update(schema.bizRecords).set({ payload: JSON.stringify(payload), updatedAt: Date.now() }).where(eq(schema.bizRecords.id, hit.id));
        updated++;
      } else {
        await db.insert(schema.bizRecords).values({
          id: newId('biz'), tenantId: user.tenantId || '', storeId: '', bizType: 'ads_daily',
          title: `Meta ${date}`, payload: JSON.stringify(payload), status: 'active',
          createdAt: Date.now(), updatedAt: Date.now(),
        });
        added++;
      }
    }
    await this.audit.log(`导入 Meta CSV ${added}+${updated} 天`, 'ads', ctx);
    return { ok: true, added, updated, days: agg.size, rate, accountCurrency: acctCurrency || 'USD' };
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
