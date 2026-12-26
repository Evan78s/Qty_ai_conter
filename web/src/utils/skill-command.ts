/**
 * 判断一句话是不是「改 Skill / 改规则」的指令（对账页与 AI 助手共用）。
 *
 * 命中后交给 /agent-skills/command 解析并落库，不当作对账数据或普通聊天送进模型。
 *
 * v2.8.85 起分场景：
 *  - assistant（AI 助手）严格档：必须明确出现 skill / 技能 / 提示词 + 写入类动作，
 *    否则一律当普通对话。AI 助手页本来就是用来写文案、问问题的，
 *    「暖宫项目流程已经更新，请再出一版」这种创作请求绝不能被写进提示词。
 *  - reconcile（对账 Agent）保留口语规则补充（「以后…都要…」「记住：…」），
 *    但收紧领域名词并排除创作/询问/陈述句式。
 *
 * 原则：没有明确说「写进 / 更新到 / 加进 skill（或规则库）」，就不落库。
 */

const SKILL_NOUN = /(skill|技能|提示词)/i;
/** 明确指向「写入某处」或「改动已有内容」的动作，不含「以后/每次/必须」这类纯语气词。 */
const WRITE_VERB = /(写进|写入|加进|加到|追加|更新到|存到|补到|记到|纳入|收录|放进|安装|新增|添加|修改|更新|改成|改为|重写|精简|压缩|删掉|删除|卸载|停用|启用|设为|调整为|调整|补充|加上|加一条)/;
/** 对账场景专用的业务口径名词（不含「流程/写法/指令」等日常词，也不含「写入/判断」等动词）。 */
const RULE_NOUN = /(规则|口径|标准)/;
/** 明确的「长期生效」语气，只有配上业务对象才可能算规则补充。 */
const PERSIST = /(以后|今后|从今以后|下次|每次|一律|必须|记住|别再|不要再|都要|都按|统一按)/;
const ACTION = /(都|一律|必须|要|不要|别|改成|改为|加上|加一条|新增|删除|删掉|按|照|每次)/;
const RULE_DOMAIN = /(规则|口径|标准|skill|技能|提示词|台账|预约表|汇总|回写|核对|字段|列|赋值)/i;
/** 创作 / 询问 / 单纯陈述句：出现就一定不是规则指令（v2.8.85 新增，误判主因）。 */
const CONTENT_REQUEST = /(请再出|再出一版|再给|再写|帮我写|帮我出|帮我改|生成一|写一版|出一份|给一版|是什么|怎么回事|怎么|如何|吗[？?]?$|已经更新|已更新|更新了|看一下|查一下|告诉我|解释一下)/;
/** 典型对账营业数据字段：出现就说明这是一段数据，不当规则指令处理。 */
const RECONCILE_DATA = /(总营业额|实操总金额|卡扣金额|耗卡|充值金额|到店人数|好评|美团|收款码|POS|pos机|现金收入)/;

/** 严格档：AI 助手等普通聊天场景，必须点名 skill/技能/提示词。 */
function strictCommand(t: string): boolean {
  return SKILL_NOUN.test(t) && WRITE_VERB.test(t);
}

/** 对账档：在严格档之外，额外允许「以后…都要把…写进预约表」这类口语规则补充。 */
function reconcileCommand(t: string): boolean {
  if (strictCommand(t)) return true;
  // 「把对账规则里的 X 改成 Y」「新增一条口径」：点名业务口径 + 明确改动动作即可
  if (RULE_NOUN.test(t) && WRITE_VERB.test(t)) return true;
  // 口语规则补充：长期语气 + 动作 + 业务对象，且必须够短（避免长文误判）
  if (t.length <= 300 && PERSIST.test(t) && ACTION.test(t) && RULE_DOMAIN.test(t)) return true;
  return false;
}

/**
 * @param s 用户输入
 * @param scene 当前对话场景；'reconcile' 走对账档，其它（含 assistant）走严格档
 */
export function looksLikeSkillCommand(s: string, scene = ''): boolean {
  const t = String(s || '').trim();
  if (!t || t.length > 1200) return false;
  if (RECONCILE_DATA.test(t)) return false;
  // 创作 / 询问 / 单纯陈述一律放行到正常对话，优先级最高
  if (CONTENT_REQUEST.test(t)) return false;
  return scene === 'reconcile' ? reconcileCommand(t) : strictCommand(t);
}
