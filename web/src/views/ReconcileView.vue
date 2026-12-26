<template>
  <div>
    <div class="page-head">
      <div><div class="page-title">每日对账录入</div><div class="page-desc">识别对账文本/截图 · 读写飞书「门店每日台账」· 本地 MySQL 同步留痕</div></div>
      <div style="display:flex;gap:10px;align-items:center">
        <span class="tag g">当前门店：{{ storeName }}</span>
        <el-button :loading="loadingRemote" @click="loadRemote">读取台账</el-button>
      </div>
    </div>

    <div class="grid g2">
      <!-- Agent 对话窗口 -->
      <div class="card"><div class="card-h"><h3>对账 Agent</h3><span class="page-desc">识别台账字段 · 可上传图片解读 · 使用管理员配置的 Skill</span></div><div class="card-b" style="padding:0">
        <div class="conv-bar">
          <el-select v-model="currentId" placeholder="新对话（未保存）" size="small" clearable @change="openConversation" style="flex:1;min-width:0">
            <el-option v-for="c in conversations" :key="c.id" :label="convLabel(c)" :value="c.id" />
          </el-select>
          <el-button size="small" @click="newConversation">新建</el-button>
          <el-button v-if="currentId" size="small" link title="重命名" @click="renameConversation">✎</el-button>
          <el-button v-if="currentId" size="small" link title="删除" @click="deleteConversation">🗑</el-button>
          <span class="conv-count" title="对话信息保留 15 天，15 天前自动清除">近 15 天 {{ conversations.length }}/{{ MAX_CONVS }}</span>
        </div>
        <div ref="chatBody" class="agent-body" :class="{ dragging: dragging }" @dragenter.prevent="onDragEnter" @dragover.prevent="onDragOver" @dragleave.prevent="onDragLeave" @drop.prevent="onDrop">
          <div v-if="!messages.length" class="agent-empty">
            <div class="empty-icon">✦</div>
            <div class="empty-title">把对账单交给 Agent</div>
            <div class="empty-desc">粘贴收银文本、上传截图或直接拖图片进来，识别台账字段。对话自动保存 15 天，左上角下拉可回看历史会话；15 天前自动清除。</div>
            <div class="quick-group"><span>对账</span><div class="quick-list">
              <button v-for="q in reconcilePrompts" :key="q" class="quick" @click="input = q">{{ q }}</button>
            </div></div>
          </div>
          <div v-for="(m, i) in messages" :key="m.id || i" class="msg" :class="m.role">
            <div class="avatar">{{ m.role === 'user' ? '我' : 'AI' }}</div>
            <div class="bubble">
              <div class="role">{{ m.role === 'user' ? '你' : m.role === 'error' ? '系统提示' : '对账 Agent' }}</div>
              <div v-if="m.images && m.images.length" class="msg-images">
                <el-image v-for="(img, ii) in m.images" :key="ii" :src="img" :preview-src-list="m.images" fit="cover" class="msg-img" />
              </div>
              <div class="content">{{ m.content }}</div>
              <div v-if="m.fields" class="field-chips">
                <span v-for="(v, k) in m.fields" :key="k" class="chip flat">{{ k }}：{{ v }}</span>
              </div>
            </div>
          </div>
          <div v-if="sending" class="msg assistant"><div class="avatar">AI</div><div class="bubble"><div class="typing">正在核对…</div></div></div>
          <div v-if="dragging" class="drop-mask">松开即可上传图片 / 文本</div>
        </div>
        <div v-if="pendingImages.length" class="img-preview">
          <div v-for="(im, idx) in pendingImages" :key="idx" class="img-thumb">
            <img :src="im.url" :alt="im.name" />
            <span class="img-remove" title="移除" @click="removeImage(idx)">×</span>
          </div>
          <span class="img-note">{{ pendingImages.length }} 张图片待发送（最多 9 张）</span>
        </div>
        <div class="agent-input" :class="{ dragging: dragging }" @dragenter.prevent="onDragEnter" @dragover.prevent="onDragOver" @dragleave.prevent="onDragLeave" @drop.prevent="onDrop">
          <el-input v-model="input" type="textarea" :rows="3" resize="none" :disabled="sending" placeholder="粘贴对账文本、拖入图片…（Enter 发送，Shift+Enter 换行）" @keydown.enter.exact.prevent="sendAgent" />
          <div class="agent-actions">
            <input ref="fileInput" type="file" multiple accept=".txt,.csv,.md,text/plain,image/*" style="display:none" @change="onFiles" />
            <el-button size="small" :disabled="sending" @click="fileInput?.click()">上传图片/文本</el-button>
            <span v-if="fileName" class="mini-note" style="margin:0">{{ fileName }}</span>
            <el-button size="small" :disabled="sending || (!messages.length && !pendingImages.length)" @click="clearChat">清空</el-button>
            <el-button size="small" type="primary" :loading="sending" :disabled="!input.trim() && !pendingImages.length" @click="sendAgent">发送给 Agent</el-button>
          </div>
        </div>
      </div></div>

      <!-- 结果与台账 -->
      <div class="card"><div class="card-h"><h3>核对结果与台账</h3><span class="tag" :class="lastFields ? 'g' : 'y'">{{ lastFields ? '已识别' : '待核对' }}</span></div><div class="card-b">
        <el-form label-position="top">
          <el-form-item :label="bizDate ? `对账日期（已自动选报账原文：${bizDate}）` : '对账日期'"><el-date-picker v-model="date" type="date" style="width:100%" value-format="YYYY-MM-DD" /></el-form-item>
        </el-form>
        <div class="ledger-info">
          <div>台账子表：<b>{{ tableId || '自动匹配「门店每日台账」' }}</b></div>
          <div>飞书记录：<b>{{ remoteRecords.length }}</b> 条</div>
          <div v-if="remoteError" class="err">⚠ {{ remoteError }}</div>
        </div>
        <div v-if="lastFields" class="result-box">
          <b>Agent 识别字段</b>
          <div class="field-chips"><span v-for="(v, k) in lastFields" :key="k" class="chip flat">{{ k }}：{{ v }}</span></div>
          <!-- 反馈确认：写入前展示 Skill 写入计划里每张表将要写入的字段，用户点头才写入 -->
          <div class="write-plan">
            <div class="wp-head">
              <b>写入方案（严格按 Skill 写入计划）</b>
              <el-button size="small" :loading="previewing" @click="runPreview">重新检查</el-button>
            </div>
            <div v-if="previewing" class="wp-tip">正在检查并自动纠错…</div>
            <template v-else-if="writePlans.length">
              <div v-if="skillDriven" class="wp-img">✅ 本次由管理员 Skill 的「写入计划」指定写入 <b>{{ writePlans.length }}</b> 张表；系统不做表名映射、字段别名、固定列或张数限制。</div>
              <div v-if="skillTableCount" class="wp-img">📋 对账 Skill 点名 <b>{{ skillTableCount }}</b> 张表：{{ skillTables.map(t => t.name).join('、') }}；方案已覆盖 <b>{{ writePlans.length }}</b> 张，其中 <b>{{ planWriteCount }}</b> 张本次真写入、{{ writePlans.length - planWriteCount }} 张本次无字段不写入（周月汇总类表由系统自动重算，不写空行）。</div>
              <div v-if="missingTables.length" class="wp-img-warn">⚠️ AI 本次漏列了 {{ missingTables.length }} 张 Skill 点名的表（{{ missingTables.map(t => t.name).join('、') }}），系统已按 Skill 把它们补进方案（字段为空、不会写入空壳行）。要让这些表也写入字段，请在 Skill 里明确每张表要填的字段，或让 Agent 重新识别一次。</div>
              <div v-if="!skillDriven" class="wp-img-warn">⚠️ 本次 Skill 没有输出「写入计划」，已按兼容兜底把扁平字段写入「系统设置 → 门店表格绑定」里勾选的目标表。建议在后台「AI 模型与密钥 → 场景 → 对账核对 Skill」里补上写入计划要求。</div>
              <div v-if="toolTrace.length" class="wp-img">🔎 已按后台绑定的表核对（Agent 自主查表 / 系统自动读表复核）：{{ toolTrace.join(' → ') }}</div>
              <div v-if="selfCheck.hasPlan" :class="selfCheck.ok ? 'wp-img' : 'wp-img-warn'">{{ selfCheck.ok ? `✅ 写入计划自检通过（${selfCheck.itemCount} 项）` : `⚠️ 本轮自检发现 ${selfCheck.problems.length} 处理解偏差，已让 Agent 复核一轮：${selfCheck.problems.join('；')}` }}</div>
              <div v-if="sessionImages.length" class="wp-img">📷 本次会话已收集 <b>{{ sessionImages.length }}</b> 张手抄工单图（仅同一次会话内有效，刷新或切换会话后需重新发图）</div>
              <div v-else class="wp-img-warn">📷 本次会话没有工单图：确认写入时不会上传任何图片。若你刚发过图，请检查是否刷新过页面、切换过会话或新开了会话，然后在同一次会话里重新发图再确认。</div>
              <div v-if="imageAttachLabel" class="wp-img">📷 工单图写入表：<b>{{ imageAttachLabel }}</b>（由 Skill 写入计划里标注「工单图」的表决定）</div>
              <div v-for="(p, pi) in writePlans" :key="p.tableId || pi" class="wp-table">
                <div class="wp-table-h">
                  <span class="wp-table-name">目标表 {{ pi + 1 }}：<b>{{ p.tableName || p.tableId }}</b><span v-if="p.action" class="mini-note" style="margin-left:6px">（{{ p.action === 'update' ? '只更新已有行' : p.action === 'create' ? '总是新增' : '按' + (p.matchKey || '日期') + '覆盖/新增' }}）</span></span>
                  <span class="tag" :class="p.ok ? (p.skippedWhole ? '' : (p.fields && Object.keys(p.fields).length ? 'g' : '')) : 'r'">{{ p.ok ? (p.skippedWhole ? '本次不写入' : (p.fields && Object.keys(p.fields).length ? '可写入' : '无有效字段')) : '读取失败' }}</span>
                </div>
                <div v-if="!p.ok" class="wp-err">⚠ {{ p.error }}</div>
                <template v-else>
                  <div v-if="p.skippedWhole" class="wp-tip">{{ p.skipReason ? `Agent 判定：${p.skipReason}` : (p.reason || '本次没有有效字段，不写入') }}<span v-if="p.fromSkill"> · 由 Skill 点名表补齐</span><span v-if="p.skipReason">（系统已自动读表复核；若判定有误，可让 Agent 重新识别一次）</span></div>
                  <div class="wp-cols"><span v-for="(v, k) in p.fields" :key="k" class="chip flat">{{ k }}：{{ v }}</span></div>
                  <div v-if="p.skipped && p.skipped.length" class="wp-skip">已按飞书真实列类型跳过：{{ p.skipped.join('、') }}</div>
                  <div v-if="p.attachKey" class="wp-img">📎 「{{ p.attachKey }}」：{{ p.imageCount ? `将存入 ${p.imageCount} 张手抄工单图` : '本次无工单图，附件列保持原样' }}</div>
                  <div v-else-if="p.attachSkipReason && sessionImages.length" class="wp-img-warn">⚠️ 工单图未写入「{{ p.tableName || p.tableId }}」：{{ p.attachSkipReason }}<span v-if="p.attachColumns && p.attachColumns.length">（该表附件列：{{ p.attachColumns.join('、') }}）</span><br/>请确认该列在飞书里的字段类型是「附件」而不是文本/超链接；或按 Skill 要求把「工单图」标到有附件列的表。</div>
                </template>
              </div>
              <div v-if="autoFixNote" class="wp-fix">🔧 {{ autoFixNote }}</div>
            </template>
            <div v-else class="wp-tip">识别到字段后会自动生成写入方案，请稍候…</div>
            <el-button type="primary" style="margin-top:12px;width:100%" :loading="saving" :disabled="!writePlans.length" @click="saveReconcile">
              确认写入 {{ planWriteCount }} 张表并保存本地
            </el-button>
            <div class="wp-tip" style="margin-top:6px">确认前可核对上表；系统只做飞书列类型转换，不改字段名、不补固定列、不映射表名；手抄工单图只写入计划里标注的表。</div>
          </div>
        </div>
        <div v-else class="hint-box">在左侧把对账单发给 Agent，识别后系统自动生成写入方案，确认后写入对账目标表、自动重算当月周月汇总并保存本地，无需再点重算按钮。</div>
        <el-collapse style="margin-top:12px">
          <el-collapse-item title="故障排查 · 手动重算当月汇总（正常流程无需点）" name="rollup">
            <div class="rollup-box">
              <div class="rollup-tip">只按「对账日期」所属月份重算（含跨月的 ISO 周）：周=ISO周(周一起)、月=自然月，营业天数按有记录天数算；以「门店每日台账」为唯一事实源，只覆盖/新增该月周期，<b>绝不删其它月份的历史行</b>。正常对账在上方点一次「确认写入」就会自动带上这步；<b>仅当提示「当月汇总重算未成功」时在这里手动补做</b>。重复执行结果一致，不会翻倍。</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <el-button :loading="rolling" @click="previewRollup">预览当月重算</el-button>
                <el-button type="primary" :loading="rolling" @click="runRollup">重算当月并写入汇总</el-button>
              </div>
            </div>
          </el-collapse-item>
          <el-collapse-item title="故障排查 · 纠正历史写错的日期（仅修日期，不动金额）" name="repair-date">
            <div class="rollup-box">
              <div class="rollup-tip">用于修复「AI 把对账日算错，整天的账写到另一天」的历史脏数据：系统<b>扫描全部本地对账留痕</b>，找出「留痕日期 ≠ 报账原文业务日」的记录，默认修最近一条（已正确的留痕自动跳过）；只改台账那行的日期列，不删行、不动金额，随后自动重算当月周月汇总。<b>业务日已存在台账行时会拒绝覆盖</b>，避免冲掉正确数据。</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <el-button :loading="repairing" @click="runRepairDate()">按业务日纠正写错的日期</el-button>
                <el-button :loading="repairing" @click="scanRepairDate">只扫描待纠正留痕</el-button>
                <el-input v-model="repairDateInput" placeholder="可选：指定业务日 YYYY-MM-DD" style="width:210px" />
              </div>
              <div v-if="repairNote" class="wp-img" style="margin-top:8px">{{ repairNote }}</div>
              <div v-if="repairCandidates.length" style="margin-top:10px">
                <div class="mini-note" style="margin-bottom:6px">待纠正留痕（{{ repairRemaining }} 条，按时间从近到远）：</div>
                <div v-for="c in repairCandidates" :key="c.id" style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid var(--line2);font-size:12px">
                  <span style="flex:1">{{ c.from }} → {{ c.to }} <span style="color:var(--ink2)">（{{ fmtTime(c.updatedAt) }} · {{ c.id }}）</span></span>
                  <el-button size="small" text type="primary" :loading="repairing" @click="runRepairDate(c.id)">修这条</el-button>
                </div>
              </div>
            </div>
          </el-collapse-item>
        </el-collapse>
      </div></div>
    </div>

    <div class="card" style="margin-top:16px"><div class="card-h"><h3>飞书「门店每日台账」记录</h3>
      <div class="col-actions">
        <span class="page-desc">{{ tableId ? 'table_id: ' + tableId : '未连接' }} · 共 {{ remoteRows.length }} 条 · 显示 {{ cols.visibleColumns.value.length }}/{{ cols.allColumns.value.length }} 字段</span>
        <el-button size="small" :title="rowSort === 'write' ? '当前：最近写入的排最前（Agent 刚对账写入/覆盖的记录置顶）' : '当前：按台账业务日期从新到旧排列'" @click="toggleRowSort">
          <el-icon><Sort /></el-icon>{{ rowSort === 'write' ? '写入优先' : '日期优先' }}
        </el-button>
        <el-popover placement="bottom-end" :width="290" trigger="click">
          <template #reference><el-button size="small"><el-icon><Tools /></el-icon>列设置</el-button></template>
          <div class="col-panel">
            <div class="col-panel-h"><b>显示字段</b><span>最多 9 列 · 加一先隐藏一</span></div>
            <div class="col-ops">
              <el-button link type="primary" size="small" @click="cols.selectAll()">全选</el-button>
              <el-button link size="small" @click="cols.clearAll()">清空</el-button>
              <el-button link size="small" @click="cols.resetAuto()">按排版推荐</el-button>
            </div>
            <div class="col-list">
              <el-checkbox v-for="c in cols.allColumns.value" :key="c" :model-value="cols.selected.value.includes(c)" @change="onToggle(c)">{{ c }}</el-checkbox>
              <div v-if="!cols.allColumns.value.length" class="page-desc">暂无字段，点「读取台账」拉取</div>
            </div>
          </div>
        </el-popover>
      </div>
    </div><div class="card-b" style="padding:0">
      <div style="overflow-x:auto"><table class="ledger-table"><thead><tr>
        <th>日期</th><th>门店</th><th v-for="c in cols.visibleColumns.value" :key="c">{{ c }}</th>
      </tr></thead><tbody>
        <tr v-for="(r, i) in remoteRows" :key="r.recordId || i">
          <td class="nowrap">{{ remoteDateOf(r) }}</td>
          <td class="nowrap">{{ remoteStoreOf(r) }}</td>
          <td v-for="c in cols.visibleColumns.value" :key="c" :class="cols.isMoney(c) ? 'num' : ''">{{ cols.valueOf(r, c) }}</td>
        </tr>
        <tr v-if="!remoteRows.length"><td :colspan="cols.visibleColumns.value.length + 2" style="text-align:center;padding:24px;color:var(--ink2)">暂无飞书台账记录（可能未绑定表格或未配置「门店每日台账」子表）。</td></tr>
      </tbody>
      <tfoot v-if="remoteRows.length"><tr>
        <td colspan="2" style="text-align:right;padding:10px 12px;font-weight:700">合计（{{ remoteRows.length }} 条）</td>
        <td v-for="c in cols.visibleColumns.value" :key="c" :class="cols.isMoney(c) ? 'num' : ''" style="padding:10px 12px">
          {{ cols.isMoney(c) ? '¥' + cols.sumOf(remoteRows, c).toLocaleString() : cols.sumOf(remoteRows, c) || '—' }}
        </td>
      </tr></tfoot>
      </table></div>
    </div></div>

    <div class="card" style="margin-top:16px"><div class="card-h"><h3>本地对账留痕</h3><span class="page-desc">每次确认都会在本地 MySQL 保存一份</span><el-button size="small" plain :loading="deduping" style="margin-left:auto" @click="dedupeLocal"><el-icon><Delete /></el-icon>清理重复</el-button></div><div class="card-b" style="padding:0">
      <table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr><th v-for="h in ['日期','门店','总营业额','识别字段','同步状态','创建时间']" :key="h" style="text-align:left;padding:11px 12px;background:#FAFBF9">{{h}}</th></tr></thead><tbody>
        <tr v-for="r in records" :key="r.id"><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{ r.payload?.date }}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{ storeNameOf(r.storeId) }}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">¥{{ r.payload?.revenue || '—' }}</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{ Object.keys(r.payload?.fields || {}).length }} 个</td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)"><span class="tag" :class="r.payload?.syncError ? 'r' : 'g'">{{ r.payload?.syncError ? '飞书同步失败' : '已同步' }}</span></td><td style="padding:11px 12px;border-bottom:1px solid var(--line2)">{{ fmtTime(r.createdAt) }}</td></tr>
      </tbody></table>
      <div v-if="!records.length" style="padding:24px;text-align:center;color:var(--ink2)">暂无本地对账记录。</div>
    </div></div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Delete } from '@element-plus/icons-vue';
import { api } from '../api';
import { useAppStore } from '../stores/app';
import { useTableColumns, MAX_TABLE_COLUMNS } from '../composables';
import { mapFieldsToLedger, dateFromFields } from '../reconcile-utils';
import { looksLikeSkillCommand } from '../utils/skill-command';

interface Conv { id: string; title: string; model: string; createdAt: number; updatedAt: number }
interface Msg { id?: string; role: 'user' | 'assistant' | 'error'; content: string; fields?: Record<string, any>; model?: string; images?: string[] }
interface PendingImage { url: string; name: string }
const MAX_CONVS = 100;
const app = useAppStore();
const storeName = computed(() => app.currentStore === 'all' ? '全部门店' : (app.stores.find((s: any) => s.id === app.currentStore)?.name || '—'));
function storeNameOf(id: string) { return id ? (app.stores.find((s: any) => s.id === id)?.name || id) : '全部门店'; }

const date = ref(new Date().toISOString().slice(0, 10));
// 台账真实列名（由后端 agent 返回），用于把 AI 的简称键映射成真实列名 + 提取对账日期
const ledgerFields = ref<string[]>([]);
const input = ref('');
const messages = ref<Msg[]>([]);
const lastFields = ref<Record<string, any> | null>(null);
const sending = ref(false);
const saving = ref(false);
// 全自动纠错 + 反馈确认：每张目标表的写入方案（写入前给用户核对）
const writePlans = ref<any[]>([]);
const previewing = ref(false);
const autoFixNote = ref('');
// Skill 写入计划：AI 按管理员 Skill 决定写几张表、每张表写哪些字段；后端严格照此执行
const writePlan = ref<any[] | Record<string, any> | null>(null);
const skillDriven = ref(false);
// Skill 提示词里点名的表清单 + 本次计划覆盖情况（后端解析，前端只展示，不做限定）
const skillTableCount = ref(0);
const skillTables = ref<{ tableId: string; name: string }[]>([]);
const missingTables = ref<{ tableId: string; name: string }[]>([]);
// Agent 工具调用轨迹（读表/核对/提议写入），仅展示，不做任何限定
const toolTrace = ref<string[]>([]);
// 本轮写入计划自检结果：只提示理解偏差，不拦截写入（写什么仍由 Skill 决定）
const selfCheck = ref<{ ok: boolean; hasPlan: boolean; itemCount: number; problems: string[] }>({ ok: true, hasPlan: false, itemCount: 0, problems: [] });
function resetSelfCheck() {
  selfCheck.value = { ok: true, hasPlan: false, itemCount: 0, problems: [] };
}
// 本次对账业务日（用户报账原文里的「日期：12月21日」），优先于 AI 计划里的日期戳
const bizDate = ref('');
const dateFixes = ref<string[]>([]);
const repairing = ref(false);
const repairNote = ref('');
const repairDateInput = ref('');
const repairCandidates = ref<any[]>([]);
const repairRemaining = ref(0);
/** 从最近一条用户输入里提取业务日；AI 自己算的毫秒戳曾把 12/21 算成 12/23，不能信。 */
function bizDateFromMessages(): string {
  const bj = new Date(Date.now() + 8 * 3600 * 1000);
  const year = bj.getUTCFullYear();
  const today = `${year}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
  const pad = (n: any) => String(n).padStart(2, '0');
  const clamp = (y: number, m: any, d: any) => {
    let r = `${y}-${pad(m)}-${pad(d)}`;
    // 相对今天超过 7 天属于未来单据，按跨年（今天 1 月、单据 12 月）回退一年
    if (Date.parse(`${r}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`) > 7 * 86400000) {
      r = `${y - 1}-${pad(m)}-${pad(d)}`;
    }
    return r;
  };
  const lines = messages.value.filter((m) => m.role === 'user').map((m) => m.content || '');
  for (let i = lines.length - 1; i >= 0; i--) {
    const s = lines[i];
    // 报账原文的「日期：12月22日 / 日期：2026-12-22」是权威，优先于文本里任何别的日期
    // （否则用户提到「写到23号去了」或系统日期时会被误取成业务日）。
    const labeled = s.match(/日期\s*[:：]\s*(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/);
    if (labeled) return `${labeled[1]}-${pad(labeled[2])}-${pad(labeled[3])}`;
    const labeledMd = s.match(/日期\s*[:：]\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
    if (labeledMd) return clamp(year, labeledMd[1], labeledMd[2]);
    // 退化：只在明显是报账文本时才取整条消息里的第一个日期
    if (!/实操总金额|总营业额|总到店人数/.test(s)) continue;
    const full = s.match(/(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/);
    if (full) return `${full[1]}-${pad(full[2])}-${pad(full[3])}`;
    const md = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/);
    if (md) return clamp(year, md[1], md[2]);
  }
  return '';
}
// 本次真正会写入飞书的表数（Skill 点名但本次无字段的骨架表不计入）
const planWriteCount = computed(() => writePlans.value.filter((p: any) => p.ok && !p.skippedWhole).length);
// 工单图写入表由计划里标注「工单图」的表决定（无计划时才用后台绑定兜底）
const imageAttachLabel = ref('');
const chatBody = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const fileName = ref('');
const hasImage = ref(false);
// 会话管理（对账 Agent 专属 scene=reconcile，与 AI 助手页互不串）
const conversations = ref<Conv[]>([]);
const currentId = ref('');
// 图片：待发送的图片 dataURL + 拖放高亮
const pendingImages = ref<PendingImage[]>([]);
const dragging = ref(false);
const dragDepth = ref(0);
const records = ref<any[]>([]);
const deduping = ref(false);
const remoteRecords = ref<any[]>([]);
const tableId = ref('');
const remoteError = ref('');
const loadingRemote = ref(false);
// 台账排序口径：date=按业务日期倒序（默认，9日在8日上面）；write=按最近写入/修改时间。
// v2 键：覆盖上一版误存的 write 偏好，确保升级后默认回到「日期优先」。
const rowSortKey = 'yyh.reconcile.rowSort.v2';
const rowSort = ref<'write' | 'date'>((localStorage.getItem(rowSortKey) as 'write' | 'date') || 'date');
function toggleRowSort() {
  rowSort.value = rowSort.value === 'date' ? 'write' : 'date';
  localStorage.setItem(rowSortKey, rowSort.value);
}
const rolling = ref(false);
const reconcilePrompts = ['总营业额 18620，耗卡 6340，充值 9800，请核对', '请帮我检查这段对账文本有没有异常', '把识别结果整理成台账字段'];
/** 只有包含台账字段的 JSON 才视为「可写回台账」，避免普通回答被误识别。 */
// 本次会话上传的手抄工单图（当天原始工单图）：从对话里的用户消息收集，最多 9 张。
// 刷新页面后内存态消失，符合「当天、当次对账」语义，不会把历史旧图重复写进飞书。
const sessionImages = computed(() => {
  const out: string[] = [];
  for (const m of messages.value) {
    if (m.role !== 'user' || !Array.isArray(m.images)) continue;
    for (const u of m.images) if (typeof u === 'string' && u.startsWith('data:image/') && !out.includes(u)) out.push(u);
    if (out.length >= 9) break;
  }
  return out.slice(0, 9);
});
const LEDGER_KEYS = ['日期', '门店', '总营业额', '营业额', '耗卡', '充值', '核对结果', '备注', 'date', 'store', 'revenue'];
// 写入计划的各种键名写法（与后端 parseWritePlan 对齐）
const PLAN_KEYS = ['写入计划', '写入表格', '写表计划', 'writePlan', 'writeTables', 'tables'];
const PLAN_PROTOCOL_KEYS = ['表', '表名', '表格', '子表', '表ID', 'table', 'tableId', 'table_id', 'tableName',
  '操作', '动作', 'action', 'mode', '匹配', '匹配列', '按', 'match', 'matchKey',
  '工单图', '附件', '图片', 'images', 'image', 'attachment', '附件列', '图片列', 'imageColumn', 'attachColumn',
  '字段', '列', 'fields', 'columns'];

function scrollChat() { nextTick(() => { if (chatBody.value) chatBody.value.scrollTop = chatBody.value.scrollHeight; }); }

/** 从 Agent 回复里取最后一个 JSON 对象。 */
function extractAgentJson(content: string): Record<string, any> | null {
  const block = content.match(/```json\s*([\s\S]*?)```/i);
  const plain = content.match(/\{[\s\S]*\}/);
  const raw = block?.[1] || plain?.[0];
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}

/** 取 Skill 写入计划（数组或「表名 → 字段」对象）。 */
function extractPlan(obj: Record<string, any> | null): any[] | Record<string, any> | null {
  if (!obj) return null;
  for (const k of PLAN_KEYS) if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  return null;
}

/** 把写入计划里各表的字段合并成一份扁平对象，仅用于日期提取与气泡展示。 */
function planFlatFields(plan: any): Record<string, any> {
  const out: Record<string, any> = {};
  const items: any[] = Array.isArray(plan) ? plan
    : Object.entries(plan || {}).map(([table, v]) => ({ 表: table, ...(v && typeof v === 'object' && !Array.isArray(v) ? v : {}) }));
  for (const it of items) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
    const f = it['字段'] ?? it['fields'];
    if (f && typeof f === 'object' && !Array.isArray(f)) Object.assign(out, f);
    else for (const [k, v] of Object.entries(it)) if (!PLAN_PROTOCOL_KEYS.includes(k)) out[k] = v;
  }
  return out;
}

/** 旧版扁平 JSON 兼容识别：只有包含台账字段的 JSON 才视为可写回台账。 */
function extractFields(content: string): Record<string, any> | null {
  const obj = extractAgentJson(content);
  if (!obj) return null;
  return Object.keys(obj).some((k) => LEDGER_KEYS.includes(k)) ? obj : null;
}

/** 应用一次 Agent 回复：取 Skill 写入计划 + 扁平字段（用于日期/气泡），并同步日期框。 */
function applyAgentResult(content: string): Record<string, any> | null {
  const obj = extractAgentJson(content);
  const plan = extractPlan(obj);
  writePlan.value = Array.isArray(plan) || (plan && typeof plan === 'object') ? plan : null;
  const flat = obj
    ? (Object.keys(obj).some((k) => LEDGER_KEYS.includes(k)) ? obj : (writePlan.value ? planFlatFields(writePlan.value) : obj))
    : null;
  const fields = flat ? mapFieldsToLedger(flat, ledgerFields.value) : null;
  if (fields) lastFields.value = fields;
  // 右侧「对账日期」只认报账原文的业务日。AI 自己算的毫秒戳不可信
  // （v2.8.79 之前用它回退，把 12/22 的账按 1798051200000 切成了 12-24）。
  // 提取不到时保持上一次/后端返回的业务日，绝不用 AI 时间戳覆盖日期框。
  const bd = bizDateFromMessages();
  if (bd) { bizDate.value = bd; date.value = bd; }
  return fields;
}

function fmtTime(ts: number) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—'; }

// 飞书单元格可能是单选/多选「选择字段」：单选返回字符串，多选返回字符串数组，
// 老表还可能是 [{text:'...'}] 富文本对象。统一摊平成可读文本，避免显示成 [object Object]。
function flatValue(v: any): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v).trim();
  if (Array.isArray(v)) return v.map(flatValue).filter(Boolean).join('、');
  if (typeof v === 'object') return flatValue((v as any).text ?? (v as any).name ?? (v as any).value ?? '');
  return String(v).trim();
}
// 飞书原始字段对象：精确列名优先、包含兜底
function pickField(r: any, names: string[]): string {
  const f = r.fields || {};
  const keys = Object.keys(f);
  for (const n of names) { const k = keys.find((k) => k.trim() === n); if (k !== undefined) return flatValue(f[k]); }
  for (const n of names) { const k = keys.find((k) => k.includes(n)); if (k !== undefined) return flatValue(f[k]); }
  return '';
}
function remoteDateOf(r: any): string {
  const raw = pickField(r, ['日期', '开始日期', '对账日期']);
  if (!raw) return '';
  // 飞书日期列返回毫秒戳（13 位）或秒戳（10 位），按北京时间换算成 YYYY-MM-DD。
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw); const ms = n < 1e11 ? n * 1000 : n;
    const d = new Date(ms + 8 * 3600 * 1000);
    return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }
  const m = raw.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : '';
}
function remoteStoreOf(r: any): string { return pickField(r, ['门店', '门店名称', '店铺']) || storeName.value; }
// 排序口径（默认 date）：按业务日期倒序——12/09 在 12/08 上面，这是台账的自然顺序。
// 同一天内再按写入时间倒序，让当天最新写入/覆盖的那条排前面。
// write 口径：整体按写入时间倒序（可选，表头按钮切换）。
// 无日期的记录永远沉底，绝不因为日期解析失败而插到前面或挡住正常记录。
const remoteRows = computed(() => {
  const rows = [...remoteRecords.value];
  const writeTime = (r: any) => Number(r.modifiedTime || r.createdTime || 0) || 0;
  const byWrite = (a: any, b: any) => {
    const d = writeTime(b) - writeTime(a);
    return d || remoteDateOf(b).localeCompare(remoteDateOf(a));
  };
  const byDate = (a: any, b: any) => {
    const da = remoteDateOf(a), db = remoteDateOf(b);
    if (!da && !db) return writeTime(b) - writeTime(a); // 都无日期：按写入时间
    if (!da) return 1;   // a 无日期 → 沉底
    if (!db) return -1;  // b 无日期 → 沉底
    if (da !== db) return db.localeCompare(da); // 日期倒序：新日期在前
    return writeTime(b) - writeTime(a);          // 同日期：最新写入在前
  };
  return rows.sort(rowSort.value === 'date' ? byDate : byWrite);
});
// 列显示设置：全字段可选、按屏幕排版自动分配默认列数、用户勾选持久化
const PREFERRED_COLS = ['实操总金额', '卡扣金额', '充值金额', '总营业额', '美团收款', '收款码收款', 'Pos收款', '总到店人数', '境外'];
// 日期、门店已作为表格前两列固定展示，从可选列里排除，避免重复列与合计行把门店文本当数字累加
const FIXED_COLS = ['日期', 'date', '对账日期', '开始日期', '门店', '门店名称', '店铺', '店名'];
const cols = useTableColumns({
  storageKey: 'yyh.reconcile.columns.v1',
  records: remoteRows,
  fieldsOf: (r: any) => Object.entries(r.fields || {})
    .filter(([label]) => !FIXED_COLS.includes(String(label).trim()))
    .map(([label, value]) => ({ label, value: flatValue(value) })),
  preferred: PREFERRED_COLS,
});
function onToggle(c: string) { if (!cols.toggle(c)) ElMessage.warning(`最多显示 ${MAX_TABLE_COLUMNS} 列，请先隐藏一个字段再勾选新字段`); }

async function loadLocal() {
  try { records.value = await api.bizList('reconcile'); } catch (e: any) { ElMessage.error(e.message || '加载本地记录失败'); }
}
/** 清理历史重复留痕：同门店+同业务日期只保留最新一条，只动本地留痕，不碰飞书/看板。 */
async function dedupeLocal() {
  try {
    await ElMessageBox.confirm(
      '将清理本地对账留痕里「同一门店、同一日期」的重复记录，每组只保留最新一条。\n只删本地留痕，不会影响飞书台账和看板数据。继续？',
      '清理重复留痕', { type: 'warning', confirmButtonText: '确认清理', cancelButtonText: '取消' },
    );
  } catch { return; }
  deduping.value = true;
  try {
    const res = await api.reconcileDedupeLocal();
    ElMessage.success(`清理完成：删除 ${res?.deleted || 0} 条重复留痕，剩余 ${res?.remaining ?? '—'} 条（飞书数据未改动）`);
    await loadLocal();
  } catch (e: any) { ElMessage.error(e.message || '清理失败'); }
  finally { deduping.value = false; }
}
async function loadRemote() {
  loadingRemote.value = true;
  remoteError.value = '';
  try {
    const data = await api.reconcileRemote(app.currentStore);
    remoteRecords.value = data.records || [];
    tableId.value = data.tableId || '';
  } catch (e: any) {
    remoteRecords.value = [];
    tableId.value = '';
    remoteError.value = e.message || '读取飞书台账失败';
  } finally { loadingRemote.value = false; }
}
// 记住「上次打开的会话」（只存会话 ID，消息正文仍读后端，按用户隔离不串号）
const lastConvKey = computed(() => `reconcile:lastConv:${app.user?.id || 'anon'}`);

// v2.8.82：对话信息保留 15 天（与后端 AI_CONV_RETENTION_DAYS 一致），15 天前自动清除。
const RETENTION_MS = 15 * 24 * 3600 * 1000;
function withinRetention(t: number) { return !!t && Date.now() - t < RETENTION_MS; }
/** 历史会话下拉带日期与相对天数，15 天内的对话一眼能找到。 */
function convLabel(c: Conv): string {
  const t = c.updatedAt || c.createdAt || 0;
  if (!t) return c.title;
  const bj = new Date(t + 8 * 3600 * 1000);
  const md = `${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`;
  const days = Math.max(0, Math.floor((Date.now() - t) / 86400000));
  const rel = days === 0 ? '今天' : days === 1 ? '昨天' : `${days} 天前`;
  return `${md} ${rel} · ${c.title}`;
}

onMounted(async () => {
  loadLocal(); loadRemote();
  await loadConversations();
  // v2.8.82 起：15 天内重新进页面会恢复刚才的会话与历史对话（不再隔天就空白，
  // 免得误以为「没保存历史对话」）；自动恢复时只回看消息，不自动生成写入方案，
  // 避免把上次的对账方案带出来误写。手动从下拉点开历史会话仍会恢复方案。
  const last = localStorage.getItem(lastConvKey.value);
  const lastConv = last ? conversations.value.find((c) => c.id === last) : null;
  if (lastConv && withinRetention(lastConv.updatedAt || lastConv.createdAt)) await openConversation(lastConv.id, false);
  else await newConversation();
});

/* ---------- 会话管理（scene=reconcile，与 AI 助手页隔离） ---------- */
async function loadConversations() {
  try {
    const data = await api.aiConversations('reconcile');
    conversations.value = Array.isArray(data) ? data : [];
  } catch (e: any) { ElMessage.warning(e?.message || '历史会话列表加载失败，请刷新页面重试'); }
}
async function newConversation() {
  currentId.value = '';
  localStorage.removeItem(lastConvKey.value);
  messages.value = [];
  lastFields.value = null;
  writePlan.value = null;
  skillDriven.value = false;
  missingTables.value = [];
  toolTrace.value = []; resetSelfCheck();
  writePlans.value = [];
  autoFixNote.value = '';
  pendingImages.value = [];
  scrollChat();
}
async function openConversation(id: string, restorePlan = true) {
  if (!id || id === currentId.value) return;
  currentId.value = id;
  localStorage.setItem(lastConvKey.value, id);
  messages.value = [];
  lastFields.value = null;
  writePlan.value = null;
  skillDriven.value = false;
  missingTables.value = [];
  toolTrace.value = []; resetSelfCheck();
  writePlans.value = [];
  autoFixNote.value = '';
  pendingImages.value = [];
  try {
    const data = await api.aiMessages(id);
    messages.value = Array.isArray(data) ? data : [];
    // 手动点开历史会话时把最近一条识别到的字段/写入计划恢复到右侧，方便继续写入；
    // 进页面自动恢复（restorePlan=false）只回看消息，不自动带出旧方案。
    if (restorePlan) {
      for (let i = messages.value.length - 1; i >= 0; i--) {
        const content = messages.value[i].content || '';
        const f = extractFields(content);
        const plan = extractPlan(extractAgentJson(content));
        if (f || plan) {
          applyAgentResult(content);
          await runPreview(); // 回看历史也生成写入方案
          break;
        }
      }
    }
    scrollChat();
  } catch (e: any) { ElMessage.error(e?.message || '加载对话失败'); }
}
async function renameConversation() {
  const c = conversations.value.find((x) => x.id === currentId.value);
  if (!c) return;
  let title = '';
  try {
    const res = await ElMessageBox.prompt('给会话起个名字', '重命名', { inputValue: c.title, confirmButtonText: '保存', cancelButtonText: '取消' });
    title = (res.value || '').trim();
  } catch { return; }
  if (!title) return;
  try { await api.aiConversationRename(c.id, title); c.title = title; ElMessage.success('已重命名'); }
  catch (e: any) { ElMessage.error(e?.message || '重命名失败'); }
}
async function deleteConversation() {
  const c = conversations.value.find((x) => x.id === currentId.value);
  if (!c) return;
  try {
    await ElMessageBox.confirm(`删除会话「${c.title}」及其全部对话？删除后无法恢复。`, '删除会话', { type: 'warning' });
  } catch { return; }
  try {
    await api.aiConversationDelete(c.id);
    conversations.value = conversations.value.filter((x) => x.id !== c.id);
    await newConversation();
    ElMessage.success('已删除');
  } catch (e: any) { ElMessage.error(e?.message || '删除失败'); }
}

/* ---------- 图片：多选 / 拖拽 / 压缩为 dataURL ---------- */
function compressImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('图片读取失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        // 长边压到 1280，兼顾识别清晰度与请求体大小
        const maxSide = 1280;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('浏览器不支持图片处理')); return; }
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}
async function addFiles(files: FileList | File[]) {
  const arr = Array.from(files || []);
  if (!arr.length) return;
  let imgCount = 0, textCount = 0;
  for (const f of arr) {
    if (f.type.startsWith('image/')) {
      if (pendingImages.value.length >= 9) { ElMessage.warning('最多上传 9 张图片'); continue; }
      try {
        const url = await compressImage(f);
        pendingImages.value.push({ url, name: f.name });
        hasImage.value = true;
        imgCount++;
      } catch (e: any) { ElMessage.warning(`${f.name}：${e?.message || '读取失败'}`); }
    } else if (/\.(txt|csv|md|json|log)$/i.test(f.name) || f.type.startsWith('text/')) {
      try {
        const t = await f.text();
        input.value += `${input.value ? '\n' : ''}${t.slice(0, 20000)}`;
        textCount++;
      } catch { /* 忽略读不到的文本文件 */ }
    } else {
      ElMessage.warning(`${f.name}：仅支持图片和文本文件`);
    }
  }
  fileName.value = imgCount || textCount ? `${imgCount} 张图片${textCount ? ` / ${textCount} 个文本` : ''}` : '';
  if (imgCount) ElMessage.success(`已附加 ${imgCount} 张图片，可继续输入说明后发送`);
}
async function onFiles(e: Event) {
  await addFiles((e.target as HTMLInputElement).files || []);
  (e.target as HTMLInputElement).value = '';
}
function removeImage(idx: number) { pendingImages.value.splice(idx, 1); }
// 拖放：用计数器嵌套 enter/leave，避免子元素触发导致高亮闪烁
function onDragEnter() { dragDepth.value++; dragging.value = true; }
function onDragOver() { dragging.value = true; }
function onDragLeave() { dragDepth.value = Math.max(0, dragDepth.value - 1); if (!dragDepth.value) dragging.value = false; }
async function onDrop(e: DragEvent) {
  dragDepth.value = 0; dragging.value = false;
  await addFiles(e.dataTransfer?.files || []);
}
function clearChat() {
  messages.value = []; lastFields.value = null; pendingImages.value = [];
  writePlan.value = null; skillDriven.value = false;
  writePlans.value = []; autoFixNote.value = ''; missingTables.value = []; toolTrace.value = []; resetSelfCheck();
}

// 新会话默认名：本地日期 + 从首条内容自动提取的关键词（纯图片用「图片对账」）。
// 不额外调用 AI，避免消耗额度或拖慢发送。
function autoConvTitle(raw: string): string {
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const s = (raw || '').trim();
  let kw = s.startsWith('[图片]')
    ? '图片对账'
    : s.replace(/\s+/g, ' ')
       .replace(/^(请帮我|帮我|请|麻烦|请问|核对一下)/, '')
       .trim()
       .slice(0, 16);
  if (!kw) kw = '对账对话';
  return `${day} · ${kw}`;
}

// 整段输入就是一个本机图片路径时拦下来：AI 读不到本地文件，避免白花钱
function looksLikeImagePath(s: string): boolean {
  const t = (s || '').trim();
  return /^([a-zA-Z]:\\|\/).*\.(jpe?g|png|gif|webp|bmp|heic|tiff?)$/i.test(t);
}

/** 对话落库失败要让用户看见，否则「没保存历史对话」会变成无声故障（v2.8.82）。 */
function reportSaveError(e: any) {
  ElMessage({ type: 'warning', duration: 6000,
    message: `对话保存失败：${e?.message || '网络异常'}。本条可能不在 15 天历史里，请刷新页面后重试；历史会话在左上角下拉回看。` });
}

async function sendAgent() {
  const text = input.value.trim();
  const images = pendingImages.value.map((x) => x.url);
  if ((!text && !images.length) || sending.value) return;
  if (looksLikeImagePath(text) && !images.length) {
    ElMessage.warning('这是一张图片的本机路径，AI 读不到本地文件。请点「上传图片/文本」按钮选图，或把图片直接拖进对话框');
    return;
  }
  input.value = '';
  const userText = text || '[图片] 请识别图中的对账信息';
  // 图片和文本一起进对话气泡：消息对象带上图片 URL（内存态，不当次刷新后不再显示 base64）
  messages.value.push({ role: 'user', content: userText, images: images.length ? [...images] : undefined });
  sending.value = true;
  scrollChat();
  // 没有当前会话时，先用首条消息建会话（自动命名），后续消息都落到该会话
  if (!currentId.value) {
    try {
      const created = await api.aiConversationCreate({ title: autoConvTitle(userText), firstMessage: userText, scene: 'reconcile' });
      currentId.value = created.id;
      localStorage.setItem(lastConvKey.value, created.id);
      await loadConversations();
    } catch (e: any) { reportSaveError(e); }
  }
  const convId = currentId.value;
  // 历史消息排除错误提示；图片只随本次请求发，不重复塞进历史
  const history = messages.value.slice(0, -1)
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
  try {
    // 自然语言改规则 / 改 Skill：命中就直接走 Skill 指令通道（改的是本页用的「对账核对」场景提示词），
    // 不把这句当对账数据送进模型。handled=false 说明其实是普通对账内容，继续正常流程。
    if (looksLikeSkillCommand(text, 'reconcile') && !images.length) {
      let cmd: any = null;
      let cmdErr = '';
      try { cmd = await api.agentSkillCommand({ text, scene: 'reconcile' }); }
      catch (e: any) { cmdErr = e?.message || 'Skill 指令处理失败'; }
      // 未成功落库时不能静默降级成普通对账对话：那样 AI 只会靠本轮会话上下文「照着新规则答」，
      // 后台 Skill 提示词并没有更新，用户从后台复制出来的仍是旧版（换会话/刷新后规则还会丢）。
      const okMsg = cmd?.handled ? `🛠 ${cmd.message}` : '';
      const reply = okMsg || `⚠️ 这条指令没有写入 Skill 提示词（${cmdErr || String(cmd?.reason || '未被识别为有效的规则更新')}）。为避免「AI 说更新了、后台其实没变」，本次不按对账内容继续。请换一种更明确的说法，例如「把……规则追加到对账 skill 里」；若这其实是一段对账数据，请带上日期和金额再发一次。`;
      messages.value.push({ role: 'assistant', content: reply });
      pendingImages.value = [];
      if (convId) {
        await api.aiMessagesAppend(convId, [
          { role: 'user', content: userText },
          { role: 'assistant', content: reply },
        ]).catch((e: any) => reportSaveError(e));
        await loadConversations();
      }
      return;
    }
    const data = await api.reconcileAgent({
      storeId: app.currentStore,
      messages: history,
      text: userText,
      images,
    });
    if (Array.isArray((data as any)?.ledgerFields)) ledgerFields.value = (data as any).ledgerFields;
    toolTrace.value = Array.isArray((data as any)?.toolTrace)
      ? (data as any).toolTrace.filter((x: any) => typeof x === 'string').slice(0, 12) : [];
    const sc = (data as any)?.selfCheck;
    selfCheck.value = sc && typeof sc === 'object'
      ? { ok: !!sc.ok, hasPlan: !!sc.hasPlan, itemCount: Number(sc.itemCount) || 0,
          problems: Array.isArray(sc.problems) ? sc.problems.filter((x: any) => typeof x === 'string').slice(0, 8) : [] }
      : { ok: true, hasPlan: false, itemCount: 0, problems: [] };
    const fields = applyAgentResult(data.content || '');
    messages.value.push({ role: 'assistant', content: data.content || '（无返回）', fields: fields || undefined });
    if (fields || writePlan.value) {
      // 严格按 Skill 写入计划生成写入方案（无计划时才走扁平字段兼容兜底）
      await runPreview();
    }
    pendingImages.value = [];
    // 落库：用户消息 + AI 回复（错误也留痕）
    if (convId) {
      const last = messages.value[messages.value.length - 1];
      // 图片 base64 太大，不落库；用标记记录数量，刷新后历史里仍能看到「当时发了 N 张图」
      const storedUserText = images.length ? `${userText}\n[附带 ${images.length} 张图片]` : userText;
      await api.aiMessagesAppend(convId, [
        { role: 'user', content: storedUserText },
        { role: last.role === 'error' ? 'error' : 'assistant', content: last.content },
      ]).catch((e: any) => reportSaveError(e));
      await loadConversations();
    }
  } catch (e: any) {
    const msg = e?.message || 'Agent 处理失败';
    messages.value.push({ role: 'error', content: `⚠️ ${msg}` });
    if (convId) await api.aiMessagesAppend(convId, [{ role: 'error', content: `⚠️ ${msg}` }]).catch((e: any) => reportSaveError(e));
    if (String(msg).includes('Key')) ElMessage.warning('请先到「AI 模型与密钥」配置系统全局 Key');
    else ElMessage.error(msg);
  } finally {
    sending.value = false;
    scrollChat();
  }
}

/** 写入前检查：把 Skill 写入计划（或旧格式字段）规整成各表真实列，供用户确认。 */
async function runPreview() {
  if (!lastFields.value && !writePlan.value) return;
  previewing.value = true;
  autoFixNote.value = '';
  try {
    const f: any = { ...(lastFields.value as any) };
    // 业务日只取自报账原文或后端已确认的业务日；AI 时间戳不再参与日期选择。
    const finalDate = bizDateFromMessages() || bizDate.value || date.value;
    if (finalDate !== date.value) date.value = finalDate;
    bizDate.value = finalDate;
    const res: any = await api.reconcilePreview({
      storeId: app.currentStore,
      date: finalDate,
      revenue: f['总营业额'] ?? f['营业额'] ?? f['总营业额(元)'] ?? '',
      fields: f,
      plan: writePlan.value || undefined,
      result: f['核对结果'] || '通过',
      // 带「输入/Agent」前缀，后端据此从报账原文提取权威业务日
      text: messages.value.map((m) => `${m.role === 'user' ? '输入' : 'Agent'}：${m.content}`).join('\n').slice(0, 20000),
      imageCount: sessionImages.value.length,
    });
    bizDate.value = res?.bizDate || finalDate;
    dateFixes.value = Array.isArray(res?.dateFixes) ? res.dateFixes : [];
    if (bizDate.value) date.value = bizDate.value;
    writePlans.value = Array.isArray(res?.plans) ? res.plans : [];
    skillDriven.value = !!res?.skillDriven;
    skillTableCount.value = Number(res?.skillTableCount || 0);
    skillTables.value = Array.isArray(res?.skillTables) ? res.skillTables : [];
    missingTables.value = Array.isArray(res?.missingTables) ? res.missingTables : [];
    imageAttachLabel.value = res?.imageAttachTableName || res?.imageAttachTable || '';
    const skipped = [...new Set(writePlans.value.flatMap((p: any) => p.skipped || []))];
    const notes: string[] = [];
    if (skipped.length) notes.push(`按飞书真实列类型跳过 ${skipped.length} 个无效字段（${skipped.slice(0, 4).join('、')}${skipped.length > 4 ? '…' : ''}）`);
    notes.push(skillDriven.value ? '写入表与字段严格按 Skill 写入计划，系统未做任何映射或补充' : '未识别到写入计划，按绑定目标表兼容写入');
    if (bizDate.value) notes.push(`本次对账日 ${bizDate.value}（取自报账原文，右侧日期框已自动切换）`);
    if (dateFixes.value.length) notes.push(`已按业务日纠正 AI 算错的日期：${dateFixes.value.join('；')}`);
    autoFixNote.value = notes.join('；');
  } catch (e: any) {
    writePlans.value = [];
    missingTables.value = [];
    autoFixNote.value = `检查失败：${e?.message || e}`;
  } finally { previewing.value = false; }
}

async function saveReconcile() {
  if (!lastFields.value && !writePlan.value) return;
  const okCount = planWriteCount.value;
  const totalCount = writePlans.value.length;
  const skipCount = totalCount - okCount;
  const scopeNote = skillTableCount.value
    ? `；对账 Skill 点名 ${skillTableCount.value} 张表，本次方案覆盖 ${totalCount} 张${skipCount ? `，其中 ${skipCount} 张本次没有有效字段不写入（不新增空行，周月汇总类表由系统自动重算）` : ''}`
    : (skipCount ? `；另有 ${skipCount} 张表本次没有有效字段，不写入` : '');
  try {
    await ElMessageBox.confirm(
      `将严格按对账 Skill 的写入计划写入 ${okCount} 张飞书表（每张表的字段、匹配列、新增/更新方式均由 Skill 指定，系统不做任何映射或限定${scopeNote}）${sessionImages.value.length ? `，并把 ${sessionImages.value.length} 张手抄工单图存入计划里标注的表${imageAttachLabel.value ? `（${imageAttachLabel.value}）` : ''}` : ''}，` +
      `并自动重算「${(bizDate.value || date.value).slice(0, 7)}」所在月的周/月汇总（只更新该月周期，不动其它月份），同时在本地留痕。确认无误？`,
      '确认写入', { type: 'info', confirmButtonText: '确认写入', cancelButtonText: '再看看' },
    );
  } catch { return; }
  saving.value = true;
  const f: any = { ...(lastFields.value as any) };
  // 门店以系统当前选中门店为准：对账文本里通常不含门店名，不让 AI 猜错或写「未提供」。
  // 用台账真实门店列名写，并清掉可能同时存在的别名键，避免写进两列。
  const storeCol = ledgerFields.value.find((c) => ['门店', '门店名称', '店铺', '店名'].includes(c)) || '门店';
  for (const alias of ['门店', '门店名称', '店铺', '店名', 'store']) if (alias !== storeCol) delete f[alias];
  f[storeCol] = storeName.value === '全部门店' ? '全部门店' : storeName.value;
  const revenue = f['总营业额'] ?? f['营业额'] ?? f['总营业额(元)'] ?? '';
  // 日期以报账原文的业务日为准，后端 sync 还会再按原文纠偏一次；AI 时间戳不参与。
  const finalDate = bizDateFromMessages() || bizDate.value || date.value;
  if (finalDate !== date.value) date.value = finalDate;
  bizDate.value = finalDate;
  try {
    const res = await api.reconcileSync({
      storeId: app.currentStore,
      date: finalDate,
      revenue,
      fields: f,
      plan: writePlan.value || undefined,
      result: f['核对结果'] || '通过',
      text: messages.value.map((m) => `${m.role === 'user' ? '输入' : 'Agent'}：${m.content}`).join('\n').slice(0, 20000),
      hasImage: hasImage.value,
      images: sessionImages.value,
      autoRollup: true,
    });
    const results = Array.isArray(res?.results) ? res.results : [];
    const okN = results.filter((r: any) => r.ok && r.action !== 'skipped').length;
    const skippedRows = results.filter((r: any) => r.action === 'skipped');
    const skippedN = skippedRows.length;
    const skipReasonText = skippedRows.map((r: any) => `${r.tableName || r.tableId}：${r.reason || '本次没有有效字段'}`).join('\n');
    const skipNote = skippedN ? `，另有 ${skippedN} 张表本次未写入（${String(skipReasonText.split('\n')[0]).slice(0, 120)}${skippedN > 1 ? '…' : ''}）` : '';
    const imgNote = res?.imageCount ? `，工单图 ${res.imageUploaded ?? 0}/${res.imageCount} 张已存入「${imageAttachLabel.value || '计划里标注的表'}」` : '';
    const ru = res?.rollup;
    const rollNote = ru
      ? (ru.ok ? `；${ru.month || '当月'}周月汇总已自动重算（覆盖 ${ru.updated} / 新增 ${ru.created} 行）` : `；当月汇总重算未成功：${ru.error || '可在下方「故障排查」手动补做'}`)
      : '';
    if (res.syncError) ElMessage.warning(`本地已保存；${okN}/${results.length || okCount} 张表写入成功${skipNote}${imgNote}${rollNote}，失败：${res.syncError}`);
    else ElMessage.success(`已写入 ${okN || okCount} 张飞书表并保存本地记录${skipNote}${imgNote}${rollNote}`);
    if (ru && !ru.ok) ElMessage.warning(`周月汇总未自动重算：${ru.error || '未知原因'}，可展开下方「故障排查」手动补做`);
    if (Array.isArray(res?.imageErrors) && res.imageErrors.length) ElMessage.warning(`工单图上传部分失败：${res.imageErrors.slice(0, 2).join('；')}`);
    // 未写入的表逐张列出原因（Agent 的跳过原因 / 没找到匹配行），避免只看到「另有 1 张表未写入」却不知道为什么
    if (skippedN) {
      ElMessageBox.alert(skipReasonText, `${skippedN} 张表本次未写入`, { type: 'warning', confirmButtonText: '知道了' }).catch(() => {});
    }
    // 附件列没找到时给出可操作原因（弹窗，避免一闪而过看不清）
    const skipReasons = Array.isArray(res?.attachSkipReasons) ? res.attachSkipReasons : [];
    if (skipReasons.length) {
      ElMessageBox.alert(skipReasons.join('\n\n'), `工单图未写入「${imageAttachLabel.value || '附件目标表'}」`, {
        type: 'warning', confirmButtonText: '知道了',
      }).catch(() => {});
    }
    hasImage.value = false;
    await Promise.all([loadLocal(), loadRemote()]);
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}

/** 预览：先看有多少周/月行会被覆盖或新增、识别到哪些列，再决定是否真写。 */
async function previewRollup() {
  if (rolling.value) return;
  rolling.value = true;
  try {
    const r = await api.reconcileRollup({ storeId: app.currentStore, preview: true, month: date.value.slice(0, 7) });
    const cols = r.columns || {};
    const metricNames = (cols.metrics || []).map((m: any) => m.key).join('、');
    const colText = [cols.period && `周期=「${cols.period}」`, cols.type && `类型=「${cols.type}」`,
      cols.start && `开始日期=「${cols.start}」`, cols.end && `结束日期=「${cols.end}」`,
      metricNames ? `统计列=${metricNames}` : '统计列=未识别'].filter(Boolean).join('；');
    const rowLines = (r.rows || []).map((x: any) =>
      `· ${x.period}（${x.type}）：${x.days} 天 / 营业额 ${x.revenue} / 人数 ${x.visit} → ${x.action}`).join('\n');
    await ElMessageBox.alert(
      `重算范围：${r.month || date.value.slice(0, 7)}（只算该月及覆盖该月的 ISO 周）\n` +
      `台账有效 ${r.ledgerRows} 条 → 本范围生成 ${r.periods} 个周期（覆盖 ${r.toUpdate} / 新增 ${r.toCreate} / 删除残留 ${r.toDelete}）\n` +
      `识别列：${colText || '未识别'}\n` +
      `目标子表：${r.tableId || '—'}\n` +
      (rowLines ? `\n各周期复核：\n${rowLines}\n` : '\n') +
      `口径：日表是唯一事实源，周=ISO周(周一起)、月=自然月；营业天数=有记录天数；日均=营业额÷天数、人均=营业额÷人数。\n` +
      `当月重算：匹配到整行覆盖、新周期新增；不删除其它月份的历史行。`,
      '重算预览', { confirmButtonText: '知道了', type: 'info' },
    );
  } catch (e: any) { ElMessage.error(e.message || '预览失败'); }
  finally { rolling.value = false; }
}

/** 真正写入：二次确认后整表对账写入周月汇总。 */
async function runRollup() {
  if (rolling.value) return;
  try {
    await ElMessageBox.confirm(
      `将按「对账日期」所属月份 ${date.value.slice(0, 7)} 重算并写入「门店周月汇总」：\n` +
      '· 只算该月及覆盖该月的 ISO 周，周期按 ISO 周（周一起）/ 自然月从实际日期推导；\n' +
      '· 匹配到的周期整行覆盖、新周期新增，其它月份的历史行一律不动；\n' +
      '· 日表是唯一事实源，数字有疑问请回日表核对，不要在汇总表直接改。\n\n' +
      '确定继续吗？',
      '确认重算当月并写入', { type: 'warning', confirmButtonText: '确认写入', cancelButtonText: '取消' },
    );
  } catch { return; }
  rolling.value = true;
  try {
    const r = await api.reconcileRollup({ storeId: app.currentStore, month: date.value.slice(0, 7) });
    if (r.forbidden) {
      ElMessage.error(`写入被拒(403)：机器人被移出或降权为协作者。待写数据已存本地，请管理员恢复机器人可编辑权限后重跑。${r.pendingFile ? `文件：${r.pendingFile}` : ''}`);
    } else if (r.failed) {
      ElMessage.warning(`完成：覆盖 ${r.updated} / 新增 ${r.created} / 删除 ${r.deleted} 行，失败 ${r.failed} 行。${r.errors?.[0] || ''}`);
    } else {
      ElMessage.success(`完成：覆盖 ${r.updated} / 新增 ${r.created} / 删除 ${r.deleted} 行（台账 ${r.ledgerRows} 条）`);
    }
  } catch (e: any) { ElMessage.error(e.message || '重算写入失败'); }
  finally { rolling.value = false; }
}

/** 只扫描，不写任何数据：列出所有「留痕日期 ≠ 报账原文业务日」的历史脏行。 */
async function scanRepairDate() {
  repairing.value = true;
  repairNote.value = '';
  try {
    const r: any = await api.reconcileRepairDate({ storeId: app.currentStore, scanOnly: true });
    repairCandidates.value = Array.isArray(r.candidates) ? r.candidates : [];
    repairRemaining.value = Number(r.remaining ?? repairCandidates.value.length);
    repairNote.value = r.message || '扫描完成';
    ElMessage.info(repairNote.value);
  } catch (e: any) { repairNote.value = e.message || '扫描失败'; ElMessage.error(repairNote.value); }
  finally { repairing.value = false; }
}

/** 历史脏数据恢复：把写错日期的台账行改到报账原文的业务日（可指定某条留痕）。 */
async function runRepairDate(id?: string) {
  const want = repairDateInput.value.trim();
  if (want && !/^\d{4}-\d{2}-\d{2}$/.test(want)) return ElMessage.warning('业务日格式应为 YYYY-MM-DD');
  try {
    await ElMessageBox.confirm(
      `将${id ? '针对指定的这条留痕' : '扫描全部本地留痕并修最近一条日期不一致的记录'}，按${want ? `指定业务日 ${want}` : '报账原文里的业务日'}，把台账中日期写错的那一行改到正确日期（只改日期列，不改金额与其它字段），并自动重算当月周月汇总。\n\n确定继续吗？`,
      '纠正历史写错的日期', { type: 'warning', confirmButtonText: '确认纠正', cancelButtonText: '取消' },
    );
  } catch { return; }
  repairing.value = true;
  repairNote.value = '';
  try {
    const r: any = await api.reconcileRepairDate({
      storeId: app.currentStore,
      ...(want ? { date: want } : {}),
      ...(id ? { recordId: id } : {}),
    });
    if (Array.isArray(r.candidates)) repairCandidates.value = r.candidates;
    if (r.remaining !== undefined) repairRemaining.value = Number(r.remaining);
    repairNote.value = (r.message || (r.ok ? '已完成' : '未能修复')) + (r.remaining ? `；还剩 ${r.remaining} 条待纠正` : '');
    if (r.ok && r.changed) {
      bizDate.value = r.bizDate || bizDate.value;
      date.value = r.bizDate || date.value;
      ElMessage.success(repairNote.value);
      await loadRemote();
      await loadLocal();
    } else if (!r.ok) ElMessage.warning(repairNote.value);
    else ElMessage.info(repairNote.value);
  } catch (e: any) { repairNote.value = e.message || '纠正失败'; ElMessage.error(repairNote.value); }
  finally { repairing.value = false; }
}
</script>

<style scoped>
.conv-bar { display: flex; align-items: center; gap: 6px; padding: 10px 12px; border-bottom: 1px solid var(--line2); }
.conv-count { font-size: 11px; color: var(--ink2); white-space: nowrap; }
.agent-body { height: 400px; overflow-y: auto; padding: 10px 14px; position: relative; }
.agent-body.dragging { outline: 2px dashed var(--green-d); outline-offset: -4px; background: var(--green-l); }
.agent-input.dragging { outline: 2px dashed var(--green-d); outline-offset: -4px; background: var(--green-l); }
.drop-mask { position: sticky; bottom: 0; left: 0; right: 0; text-align: center; font-size: 13px; color: var(--green-d); font-weight: 700; background: var(--green-l); border: 1px dashed var(--green-d); border-radius: 8px; padding: 10px; margin-top: 8px; pointer-events: none; }
.img-preview { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 14px 0; }
.img-thumb { position: relative; width: 56px; height: 56px; border-radius: 6px; overflow: visible; border: 1px solid var(--line2); }
.img-thumb img { width: 100%; height: 100%; object-fit: cover; border-radius: 6px; display: block; }
.img-remove { position: absolute; top: -6px; right: -6px; width: 18px; height: 18px; line-height: 16px; text-align: center; border-radius: 50%; background: #c45656; color: #fff; font-size: 13px; cursor: pointer; }
.img-note { font-size: 11px; color: var(--ink2); }
.agent-empty { text-align: center; padding: 36px 10px; color: var(--ink2); }
.empty-icon { font-size: 34px; color: var(--green-d); }
.empty-title { font-size: 15px; font-weight: 700; color: var(--ink); margin-top: 8px; }
.empty-desc { font-size: 12px; margin-top: 4px; }
.quick-group { margin-top: 14px; }
.quick-group > span { display: inline-block; font-size: 11px; color: var(--ink2); border: 1px solid var(--line2); border-radius: 10px; padding: 2px 8px; margin-bottom: 6px; }
.quick-list { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 6px; }
.quick { border: 1px solid var(--line2); background: transparent; color: var(--ink2); border-radius: 18px; padding: 6px 12px; font-size: 12px; cursor: pointer; }
.quick:hover { border-color: var(--green-d); color: var(--green-d); }
.msg { display: flex; gap: 10px; margin: 12px 0; align-items: flex-start; }
.msg.user { flex-direction: row-reverse; }
.avatar { width: 30px; height: 30px; flex: 0 0 30px; border-radius: 8px; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; color: #fff; background: var(--green-d); }
.msg.user .avatar { background: #8a94a6; }
.bubble { max-width: 82%; background: var(--green-l); border: 1px solid var(--line2); border-radius: 10px; padding: 9px 12px; }
.msg.user .bubble { background: #f2f4f7; }
.role { font-size: 11px; color: var(--ink2); margin-bottom: 4px; }
.msg-images { display: flex; gap: 6px; flex-wrap: wrap; margin: 4px 0 8px; }
.msg-img { width: 88px; height: 88px; border-radius: 6px; border: 1px solid var(--line2); cursor: zoom-in; }
.content { font-size: 13px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; color: var(--ink); }
.typing { font-size: 13px; color: var(--ink2); }
.field-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.agent-input { border-top: 1px solid var(--line2); padding: 12px 14px; }
.agent-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
.ledger-info { font-size: 12.5px; color: var(--ink2); line-height: 2; margin: 4px 0 14px; }
.ledger-info b { color: var(--ink); }
.err { color: #c45656; }
.result-box { background: var(--green-l); border-radius: 8px; padding: 12px; font-size: 13px; color: var(--green-d); }
.hint-box { background: #FAFBF9; border: 1px dashed var(--line); border-radius: 8px; padding: 16px; font-size: 12.5px; color: var(--ink2); line-height: 1.8; }
.write-plan { margin-top: 12px; background: #fff; border: 1px solid var(--line2); border-radius: 8px; padding: 10px; }
.wp-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ink); }
.wp-tip { font-size: 11.5px; color: var(--ink2); line-height: 1.7; margin-top: 8px; }
.wp-table { border-top: 1px dashed var(--line2); padding: 8px 0 2px; margin-top: 8px; }
.wp-table-h { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; }
.wp-table-name { color: var(--ink2); }
.wp-cols { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }
.wp-skip { font-size: 11px; color: var(--ink3); margin-top: 6px; line-height: 1.6; }
.wp-img { font-size: 11.5px; color: #2E7D6B; background: #F0F7F4; border-radius: 6px; padding: 5px 8px; margin-top: 6px; line-height: 1.6; }
.wp-img-warn { font-size: 11.5px; color: #9A5B13; background: #FFF7E8; border: 1px solid #F0D9A8; border-radius: 6px; padding: 7px 9px; margin-top: 6px; line-height: 1.7; }
.wp-err { font-size: 11.5px; color: #c45656; margin-top: 6px; }
.wp-fix { font-size: 11.5px; color: var(--green-d); background: var(--green-l); border-radius: 6px; padding: 6px 8px; margin-top: 10px; line-height: 1.6; }
.rollup-box { background: #FAFBF9; border: 1px solid var(--line2); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 10px; align-items: flex-start; }
.rollup-tip { font-size: 12px; color: var(--ink2); line-height: 1.7; }
.col-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.col-panel-h { display: flex; justify-content: space-between; align-items: baseline; font-size: 13px; margin-bottom: 6px; }
.col-panel-h span { font-size: 11px; color: var(--ink2); }
.col-ops { display: flex; gap: 4px; border-bottom: 1px solid var(--line2); padding-bottom: 6px; margin-bottom: 6px; }
.col-list { max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.col-list .el-checkbox { margin-right: 0; height: 26px; }
.ledger-table { width: 100%; border-collapse: collapse; font-size: 12px; min-width: 980px; }
.ledger-table th { text-align: left; padding: 11px 12px; background: #FAFBF9; color: var(--ink2); font-weight: 600; white-space: nowrap; border-bottom: 1px solid var(--line2); }
.ledger-table td { padding: 10px 12px; border-bottom: 1px solid var(--line2); }
.ledger-table tbody tr:hover { background: #FAFBF9; }
.ledger-table tfoot td { background: #F4F7F4; font-weight: 700; border-top: 2px solid var(--line2); }
.ledger-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.ledger-table .nowrap { white-space: nowrap; }
</style>
