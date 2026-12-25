/**
 * AI 会话保留策略（v2.8.82）：对话信息保留 15 天，15 天前自动清除。
 *
 * 会话/消息存 MySQL 的 ai_conversations / ai_messages，按 userId 隔离；
 * 业务数据仍在飞书，这里清的只是「对话缓存」，不影响台账、写入留痕与审计。
 * 清理入口有两处，互为兜底：
 *  1) main.ts 启动后跑一次 + 每 6 小时定时跑（服务一直开着也能自动清）；
 *  2) 会话列表/新建会话时惰性触发（1 小时节流，定时任务没跑到也不会留着旧数据）。
 */
import { inArray, lt } from 'drizzle-orm';
import { db, schema } from '../db';

/** 保留天数：固定 15 天，与前端文案、说明书一致。 */
export const AI_CONV_RETENTION_DAYS = 15;
export const AI_CONV_RETENTION_MS = AI_CONV_RETENTION_DAYS * 24 * 3600 * 1000;

export function retentionCutoff(now = Date.now()): number {
  return now - AI_CONV_RETENTION_MS;
}

/** 进程内节流：定时清理与惰性清理共用，避免每次请求都扫表。 */
let lastPurgeAt = 0;
export const PURGE_INTERVAL_MS = 60 * 60 * 1000; // 惰性清理最多每小时一次
export function purgeIfDue(force = false): Promise<PurgeResult> {
  const now = Date.now();
  if (!force && now - lastPurgeAt < PURGE_INTERVAL_MS) return Promise.resolve(emptyResult(now));
  lastPurgeAt = now;
  return purgeExpiredConversations(now).catch((e: any) => {
    // 清理失败绝不影响正常对话；记一行日志便于排查，节流时间戳保留，避免每请求重试打爆 DB。
    console.error('[API] 会话过期清理失败:', e?.message || e);
    return emptyResult(now);
  });
}

export interface PurgeResult { conversations: number; cutoff: number; at: number }
const emptyResult = (at: number): PurgeResult => ({ conversations: 0, cutoff: retentionCutoff(at), at });

/**
 * 删除 15 天前更新过的会话及其消息；同时清掉 15 天前的所有消息（含历史遗留的孤儿消息）。
 * 以会话 updatedAt（最后一条消息时间）为准，正在使用的会话不会被清。
 */
export async function purgeExpiredConversations(now = Date.now()): Promise<PurgeResult> {
  const cutoff = retentionCutoff(now);
  const expired = await db.select({ id: schema.aiConversations.id })
    .from(schema.aiConversations)
    .where(lt(schema.aiConversations.updatedAt, cutoff));
  let conversations = 0;
  // 分批删，避免一次 inArray 拼接出过长的 SQL（历史上 100 会话上限，正常不会太多）。
  for (let i = 0; i < expired.length; i += 200) {
    const ids = expired.slice(i, i + 200).map((r) => r.id);
    if (!ids.length) continue;
    await db.delete(schema.aiMessages).where(inArray(schema.aiMessages.conversationId, ids));
    await db.delete(schema.aiConversations).where(inArray(schema.aiConversations.id, ids));
    conversations += ids.length;
  }
  // 兜底：会话被删过但消息没删干净的孤儿行，以及任何 15 天前的残留消息。
  await db.delete(schema.aiMessages).where(lt(schema.aiMessages.createdAt, cutoff));
  if (conversations || expired.length) {
    console.log(`[API] 已清除 ${conversations} 个 15 天前的 AI 会话及其消息（cutoff ${new Date(cutoff).toISOString()}）`);
  }
  return { conversations, cutoff, at: now };
}
