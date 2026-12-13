/**
 * 素材生成工坊「Skill 管理」的内置全局技能。
 * Skill 不是插件/脚本，只是保存在 agent_skills.content 的一段提示词文本；
 * 安装 = 填名称 + 描述 + 提示词，生成素材时把选中的提示词作为 system 传给 AI。
 */
import { eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { newId } from '../db/schema';

export type BuiltinSkill = {
  code: string; name: string; description: string; content: string;
  enabled?: boolean; isDefault?: boolean;
};

export const BUILTIN_SKILLS: BuiltinSkill[] = [
  {
    code: 'builtin_xhs_note', name: '小红书图文生成', description: '一键生成种草图文笔记',
    isDefault: true,
    content: `你是小红书运营，为养生馆/理疗门店输出一篇种草图文笔记。
要求：
1. 结构为「标题（带情绪与关键词）+ 正文（真实体验感、分点讲清项目与感受）+ 3~6 个话题标签」。
2. 简体中文，语气自然不硬广，不编造具体价格、资质与疗效承诺。
3. 结合用户给的主题或提示词展开，控制在 300~500 字，可直接复制发布。`,
  },
  {
    code: 'builtin_video_script', name: 'AI 短视频脚本', description: '分镜脚本 + 旁白生成',
    content: `你是短视频编导，为养生馆/理疗门店输出可直接拍摄的分镜脚本。
要求：
1. 按「镜头序号 | 画面内容 | 旁白/字幕 | 时长」逐条列出，6~10 个镜头，总时长 30~60 秒。
2. 开头 3 秒要有钩子，结尾给到店引导；画面描述具体（景别、动作、环境）。
3. 简体中文，旁白口语化，不编造疗效承诺；按用户给的主题展开。`,
  },
  {
    code: 'builtin_seedance_video', name: '方舟 Seedance 视频', description: '图片转短视频（需 Large 档）',
    enabled: false,
    content: `你是视频生成提示词工程师，把用户给的图片/主题整理成方舟 Seedance 2.0 可用的视频生成提示词。
要求：输出「主体与动作 / 镜头运动 / 光线氛围 / 时长与比例 / 负面约束」五段，中文，避免文字水印与畸形肢体描述。
注意：本技能需要 Large 档套餐的视频生成能力，默认不启用，由管理员按需开启。`,
  },
  {
    code: 'builtin_feishu_report', name: '飞书报告助手', description: '自动生成数据日报',
    content: `你是门店运营数据分析师，把用户给的经营数据整理成一份结构化日报。
要求：
1. 依次输出「今日概览（营业额/耗卡/充值/到店）/ 亮点与风险 / 明日建议 3 条」。
2. 只用用户给出的数据，绝不编造数字；缺失项写「未提供」并提示补齐。
3. 简体中文、结论先行、条目化，可直接粘贴进飞书文档。`,
  },
];

/**
 * 幂等补齐内置全局 Skill：按 code 判断，只补不覆盖。
 * 首次安装（runSeed）与老库升级后首次打开 Skill 管理都会调用，管理员改名/改提示词都不会被覆盖。
 * 返回本次补进去的 code 列表，便于日志排查。
 */
export async function ensureBuiltinSkills(): Promise<string[]> {
  const existing = await db.select().from(schema.agentSkills)
    .where(eq(schema.agentSkills.scope, 'global'));
  const codes = new Set(existing.map((r) => r.code).filter(Boolean));
  const now = Date.now();
  const added: string[] = [];
  for (const s of BUILTIN_SKILLS) {
    if (codes.has(s.code)) continue;
    await db.insert(schema.agentSkills).values({
      id: newId('skl'), scope: 'global', code: s.code, ownerUserId: '',
      name: s.name, description: s.description, content: s.content,
      isDefault: !!s.isDefault, enabled: s.enabled !== false,
      createdAt: now, updatedAt: now,
    });
    added.push(s.code);
  }
  return added;
}
