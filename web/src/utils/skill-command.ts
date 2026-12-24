/**
 * 判断一句话是不是「改 Skill / 改对账规则」的指令（对账页与 AI 助手共用）。
 *
 * 命中后交给 /agent-skills/command 解析并落库，不当作对账数据或普通聊天送进模型。
 * 词表分三档，避免把一段对账营业数据误判成指令：
 *  1) 明确提到 skill / 技能 / 提示词 + 修改动作；
 *  2) 提到 规则 / 口径 / 流程 / 标准 / 指令 + 修改动作（且不是对账数据）；
 *  3) 口语化规则补充：「以后…都要…」「记住…」「不要再…」并带领域名词。
 */

const SKILL_NOUN = /(skill|技能|提示词)/i;
const RULE_NOUN = /(规则|口径|流程|标准|写法|指令)/;
const DOMAIN_NOUN = /(规则|口径|标准|流程|skill|技能|提示词|判断|识别|写入|记录|回写|台账|预约表|汇总)/i;
// 「加进 / 写进 / 写入 / 存到 / 补到 / 记到」是用户说「更新规则到 skill 里」最常见的说法，
// 早期词表没有这些词 → 指令没进 /agent-skills/command，被当成对账内容发给模型，
// 模型只在会话上下文里照着新规则回答，后台 Skill 提示词一个字没变。
const VERB = /(安装|新增|添加|装一个|修改|更新|改成|改为|加上|加一条|加进|加到|写进|写入|存到|补到|记到|纳入|收录|放进|追加|删掉|删除|卸载|停用|启用|重写|精简|压缩|设为默认|设为|改一下|调整|补充|以后|今后|下次|记住|别再|不要|必须|一律|每次)/;
const FUTURE = /(以后|今后|从今以后|下次|记住|别再|不要再)/;
const ACTION = /(都|一律|必须|要|不要|别|改成|改为|加上|加一条|新增|删除|删掉|按|照|每次)/;
/** 典型对账营业数据字段：出现就说明这是一段数据，不当规则指令处理。 */
const RECONCILE_DATA = /(总营业额|实操总金额|卡扣金额|耗卡|充值金额|到店人数|好评|美团|收款码|POS|pos机|现金收入)/;

export function looksLikeSkillCommand(s: string): boolean {
  const t = String(s || '').trim();
  if (!t || t.length > 1200) return false;
  if (RECONCILE_DATA.test(t)) return false;
  if (SKILL_NOUN.test(t) && VERB.test(t)) return true;
  if (RULE_NOUN.test(t) && VERB.test(t)) return true;
  if (FUTURE.test(t) && ACTION.test(t) && DOMAIN_NOUN.test(t) && t.length <= 300) return true;
  return false;
}
