<template>
  <div>
    <div class="page-head">
      <div><div class="page-title">门店档案</div><div class="page-desc">门店基础信息、员工与项目价目表（数据保存至 MySQL）</div></div>
      <el-button v-if="canEdit" type="primary" @click="openCreate"><el-icon><Plus /></el-icon>新增门店</el-button>
    </div>

    <div class="grid g3">
      <div v-for="s in stores" :key="s.id" class="card">
        <div class="card-h"><h3>{{ s.name }}</h3><span class="tag g">{{ s.status === 'active' ? '营业中' : '已停用' }}</span></div>
        <div class="card-b">
          <div style="font-size:12.5px;color:var(--ink2);line-height:2">
            📍 {{ s.address || '—' }}<br>👤 店长：{{ s.managerName || '—' }}<br>👥 员工：{{ s.staffCount }} 人
          </div>
          <div v-if="canEdit" style="margin-top:12px;display:flex;gap:8px">
            <el-button size="small" @click="openEdit(s)">编辑</el-button>
            <el-button size="small" type="danger" plain @click="removeStore(s)">删除</el-button>
          </div>
        </div>
      </div>
    </div>
    <div v-if="!stores.length" style="padding:32px;text-align:center;color:var(--ink2)">暂无门店数据，点右上角「新增门店」添加。</div>

    <div class="card" style="margin-top:16px">
      <div class="card-h"><h3>项目价目表 · {{ firstStoreName }}</h3>
        <div class="col-actions">
          <span class="page-desc">共 {{ prices.length }} 条 · 显示 {{ priceCols.visibleColumns.value.length }}/{{ priceCols.allColumns.value.length }} 字段（ID 固定第一列，其余按飞书字段顺序，可在系统设置调整）</span>
          <el-popover placement="bottom-end" :width="290" trigger="click">
            <template #reference><el-button size="small"><el-icon><Tools /></el-icon>列设置</el-button></template>
            <div class="col-panel">
              <div class="col-panel-h"><b>显示字段</b><span>最多 9 列 · 加一先隐藏一</span></div>
              <div class="col-ops">
                <el-button link type="primary" size="small" @click="priceCols.selectAll()">全选</el-button>
                <el-button link size="small" @click="priceCols.clearAll()">清空</el-button>
                <el-button link size="small" @click="priceCols.resetAuto()">按排版推荐</el-button>
              </div>
              <div class="price-col-note">列的排列顺序在「系统设置 → 门店表格绑定」里调整，改完全端生效。</div>
              <div class="col-list">
                <el-checkbox v-for="c in priceCols.allColumns.value" :key="c" :model-value="priceCols.selected.value.includes(c)" :disabled="c === priceIdField" @change="onPriceToggle(c)">{{ priceLabel(c) }}<span v-if="priceLabel(c) !== c" class="price-col-real">（{{ c }}）</span><span v-if="c === priceIdField" class="price-col-real"> · 固定第一列</span></el-checkbox>
                <div v-if="!priceCols.allColumns.value.length" class="page-desc">暂无字段，点「读取飞书」拉取表格列</div>
              </div>
            </div>
          </el-popover>
          <el-button v-if="canEdit" size="small" type="primary" @click="openPrice('')"><el-icon><Plus /></el-icon>新增项目</el-button>
        </div>
      </div>
      <div class="card-b" style="padding:0">
        <div style="overflow-x:auto"><table class="price-table"><thead><tr>
          <th v-for="c in priceCols.visibleColumns.value" :key="c" :class="isLongText(c) ? 'wrap-th' : ''">{{ priceLabel(c) }}</th>
          <th v-if="canEdit">操作</th>
        </tr></thead><tbody>
          <tr v-for="p in prices" :key="p.id">
            <td v-for="c in priceCols.visibleColumns.value" :key="c" :class="[priceCols.isMoney(c) ? 'num' : '', isLongText(c) ? 'wrap-col' : '']">
              <el-tooltip v-if="isLongText(c)" :content="String(priceCols.valueOf(p, c) ?? '')" placement="top" :show-after="300" popper-class="price-cell-tip"><span class="wrap-text">{{ priceCols.valueOf(p, c) }}</span></el-tooltip>
              <template v-else>{{ priceCols.valueOf(p, c) }}</template>
            </td>
            <td v-if="canEdit"><el-button size="small" text @click="openPrice(p)">编辑</el-button><el-button size="small" text type="danger" @click="removePrice(p)">删除</el-button></td>
          </tr>
          <tr v-if="!prices.length"><td :colspan="priceCols.visibleColumns.value.length + (canEdit ? 1 : 0)" style="text-align:center;padding:24px;color:var(--ink2)">暂无价目项目，点「新增项目」添加。</td></tr>
        </tbody></table></div>
      </div>
    </div>

    <!-- 新增/编辑门店弹窗 -->
    <el-dialog v-model="dialog" :title="editing ? '编辑门店' : '新增门店'" width="480px" :close-on-click-modal="false">
      <el-form label-position="top" :model="form">
        <el-form-item label="门店名称" required><el-input v-model="form.name" placeholder="如：鵲太醫·静安店" maxlength="128" /></el-form-item>
        <el-form-item label="地址"><el-input v-model="form.address" placeholder="门店详细地址" maxlength="255" /></el-form-item>
        <el-form-item label="店长"><el-input v-model="form.managerName" placeholder="店长姓名" maxlength="64" /></el-form-item>
        <el-form-item label="员工人数"><el-input-number v-model="form.staffCount" :min="0" :max="9999" style="width:100%" /></el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submit">{{ editing ? '保存修改' : '创建门店' }}</el-button>
      </template>
    </el-dialog>

    <!-- 新增/编辑价目项目弹窗 -->
    <el-dialog v-model="priceDialog" :title="editingPrice ? '编辑项目' : '新增项目'" width="460px">
      <el-form label-position="top" :model="priceForm">
        <el-form-item label="项目名称"><el-input v-model="priceForm.name" placeholder="如：肩颈理疗·单次" /></el-form-item>
        <el-form-item label="类别"><el-select v-model="priceForm.category" style="width:100%"><el-option label="理疗" value="理疗"/><el-option label="SPA" value="SPA"/><el-option label="艾灸" value="艾灸"/><el-option label="美容" value="美容"/><el-option label="其他" value="其他"/></el-select></el-form-item>
        <div class="grid g2">
          <el-form-item label="售价(¥)"><el-input-number v-model="priceForm.price" :min="0" style="width:100%"/></el-form-item>
          <el-form-item label="耗卡价(¥)"><el-input-number v-model="priceForm.cardPrice" :min="0" style="width:100%"/></el-form-item>
        </div>
        <el-form-item label="时长"><el-input v-model="priceForm.duration" placeholder="如：60分钟 / 10次"/></el-form-item>
        <el-form-item label="状态"><el-select v-model="priceForm.status" style="width:100%"><el-option label="在售" value="active"/><el-option label="下架" value="disabled"/></el-select></el-form-item>
      </el-form>
      <template #footer><el-button @click="priceDialog=false">取消</el-button><el-button type="primary" :loading="saving" @click="submitPrice">保存</el-button></template>
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus';
import { api } from '../api';
import { ref, onMounted, computed, watch } from 'vue';
import { useAppStore } from '../stores/app';
import { Plus, Tools } from '@element-plus/icons-vue';
import { useTableColumns } from '../composables';

const app = useAppStore();
const canEdit = computed(() => app.can('system', 2));
const stores = ref<any[]>([]);
const prices = ref<any[]>([]);
// 后台（系统设置 → 门店表格绑定）保存的列顺序与别名：默认即飞书表格字段顺序，
// 「ID」字段固定排第一，service-name 显示为「项目名称」但不锁位；调整后全端生效。
const priceOrder = ref<string[]>([]);
const priceLabels = ref<Record<string, string>>({});
const priceIdField = ref('');
function priceLabel(c: string) { return priceLabels.value[c] || c; }
// 长文本列：service_description（流程说明）、effect（功效）。这两列允许换行并限宽，
// 避免 nowrap 把整张表撑出浏览器画幅；最多显示 4 行，悬浮 tooltip 可看全文。
// 真实列名可能与预设不同：先归一化做关键词匹配，再按内容长度兜底（任一单元格 > 24 字）。
function isLongText(c: string): boolean {
  const n = String(c || '').trim().toLowerCase().replace(/[\s_\-()（）]/g, '');
  if (!n) return false;
  if (['servicedescription', '流程说明', 'effect', '功效'].includes(n)) return true;
  if (/流程|功效|介绍|描述|说明|备注|description|effect|intro|remark/.test(n)) return true;
  return prices.value.some((p) => {
    const f = (p?.payload?.fields || []).find((x: any) => String(x.label).trim() === c);
    return String(f?.value ?? p?.payload?.[c] ?? '').length > 24;
  });
}
function orderPriceFields(fs: { label: string; value: any }[]) {
  if (!priceOrder.value.length) return fs;
  const rank = new Map(priceOrder.value.map((c, i) => [c, i]));
  return [...fs].sort((a, b) => (rank.get(a.label) ?? 1e6) - (rank.get(b.label) ?? 1e6));
}

// 价目表列完全按飞书表格实际字段生成：normalizeRecord 已把每行真实列摊平成
// payload.fields=[{label,value}]，同时把每列平铺到 payload[k]。优先用 fields（顺序即表列顺序），
// 本地降级记录没有 fields 时再回退到旧的 category/price/cardPrice/duration 结构，保证兼容。
function priceFieldsOf(p: any): { label: string; value: any }[] {
  const pay = p?.payload || {};
  const fields = p?.payload?.fields;
  if (Array.isArray(fields) && fields.length) {
    const out = [...fields];
    // normalizeRecord 把「状态」归入 reserved 不放进 fields，但价目表的在售/下架是有意义的列，这里补回
    if (!out.some((f: any) => f.label === '状态')) {
      const statusVal = pay['状态'] ?? (p?.status === 'active' ? '在售' : p?.status === 'disabled' ? '下架' : '');
      if (statusVal !== '' && statusVal !== undefined && statusVal !== null) out.push({ label: '状态', value: statusVal });
    }
    return orderPriceFields(out);
  }
  const fallback: { label: string; value: any }[] = [];
  const known = ['项目名称', '类别', '售价', '耗卡价', '时长', '状态'];
  for (const k of known) {
    let v: any = '';
    if (k === '项目名称') v = p?.title || pay['项目名称'] || pay.name || '';
    else if (k === '售价') v = pay.price ?? pay['售价'] ?? '';
    else if (k === '耗卡价') v = pay.cardPrice ?? pay['耗卡价'] ?? '';
    else if (k === '状态') v = p?.status === 'active' ? '在售' : p?.status === 'disabled' ? '下架' : (pay['状态'] || '');
    else v = pay[k] ?? '';
    if (v !== '' && v !== undefined && v !== null) fallback.push({ label: k, value: v });
  }
  // 本地记录可能还有其它自定义列，一并带上（排除内部键）
  for (const [k, v] of Object.entries(pay)) {
    if (['date', 'fields', 'text', 'result', 'status', 'name', 'category', 'price', 'cardPrice', 'duration'].includes(k)) continue;
    if (fallback.some((f) => f.label === k)) continue;
    if (v !== '' && v !== undefined && v !== null) fallback.push({ label: k, value: v });
  }
  return orderPriceFields(fallback);
}
// 默认顺序 = 飞书表格字段顺序（后台可调，见 priceOrder）；不再用硬编码推荐列打乱顺序
const priceCols = useTableColumns({
  storageKey: 'yyh.storefile.price.columns.v1',
  records: prices,
  fieldsOf: priceFieldsOf,
  preferred: [],
  moneyPattern: /价|金额|费|收款|卡扣|充值|price|amount|fee|cost/i,
});
function onPriceToggle(c: string) {
  if (c === priceIdField.value) return; // ID 固定第一列，不允许隐藏
  if (!priceCols.toggle(c)) ElMessage.warning('最多显示 9 列，请先隐藏一列');
}
// 老版本浏览器可能存过不含 ID 的勾选集合；补上 ID 并放回第一列，保证「固定第一列」始终成立
function ensureIdFirst() {
  const id = priceIdField.value;
  if (!id) return;
  const sel = [...priceCols.selected.value];
  if (sel.includes(id)) return;
  if (sel.length >= 9) sel.pop();
  sel.unshift(id);
  priceCols.selected.value = priceCols.allColumns.value.filter((c) => sel.includes(c));
}
const dialog = ref(false); const editing = ref(false); const saving = ref(false);
const priceDialog = ref(false); const editingPrice = ref('');
const form = ref<any>({ id: '', name: '', address: '', managerName: '', staffCount: 0 });
const priceForm = ref<any>({ name: '', category: '理疗', price: 0, cardPrice: 0, duration: '', status: 'active' });
const firstStoreName = computed(() => app.stores.find((s: any) => s.id === app.currentStore)?.name || (stores.value[0]?.name || '公司'));

async function load() {
  try {
    const [s, p, cols] = await Promise.all([
      api.get('/stores'),
      // 价目表优先读该门店配置的飞书子表；未配置/失败时降级到本地
      api.bizRemote('price', app.currentStore).catch(() => api.bizList('price', app.currentStore)),
      // 列顺序/别名由后台配置；读取失败不阻断数据展示（退回记录本身的字段顺序）
      api.priceColumns(app.currentStore).catch(() => null),
    ]);
    stores.value = Array.isArray(s) ? s : [];
    if (cols && Array.isArray(cols.order)) priceOrder.value = cols.order;
    else priceOrder.value = [];
    priceLabels.value = cols?.labels || {};
    priceIdField.value = cols?.idField || '';
    prices.value = p;
    ensureIdFirst();
  } catch (e: any) { ElMessage.error(e.message || '加载失败'); }
}
onMounted(load);
// 一店一表：切换门店后列顺序也要跟着该门店的绑定配置刷新
watch(() => app.currentStore, () => load());

function openCreate() { editing.value = false; form.value = { id: '', name: '', address: '', managerName: '', staffCount: 0 }; dialog.value = true; }
function openEdit(s: any) { editing.value = true; form.value = { id: s.id, name: s.name, address: s.address || '', managerName: s.managerName || '', staffCount: s.staffCount || 0 }; dialog.value = true; }
async function submit() {
  if (!form.value.name.trim()) return ElMessage.warning('请填写门店名称');
  saving.value = true;
  try {
    const { id, ...body } = form.value;
    if (editing.value) { await api.patch(`/stores/${id}`, body); ElMessage.success('门店信息已保存'); }
    else { await api.post('/stores', body); ElMessage.success('门店已创建'); }
    dialog.value = false; await load();
    window.dispatchEvent(new CustomEvent('stores-changed'));
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function removeStore(s: any) {
  try { await ElMessageBox.confirm(`确定删除门店「${s.name}」吗？此操作不可撤销。`, '删除门店', { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }); } catch { return; }
  saving.value = true;
  try { await api.del(`/stores/${s.id}`); ElMessage.success('门店已删除'); await load(); window.dispatchEvent(new CustomEvent('stores-changed')); }
  catch (e: any) { ElMessage.error(e.message || '删除失败'); }
  finally { saving.value = false; }
}
function openPrice(p: any) {
  editingPrice.value = p?.id || '';
  priceForm.value = p ? { name: p.title, category: p.payload?.category || '理疗', price: p.payload?.price || 0, cardPrice: p.payload?.cardPrice || 0, duration: p.payload?.duration || '', status: p.status || 'active' } : { name: '', category: '理疗', price: 0, cardPrice: 0, duration: '', status: 'active' };
  priceDialog.value = true;
}
async function submitPrice() {
  if (!priceForm.value.name) return ElMessage.warning('请填写项目名称');
  saving.value = true;
  try {
    const body: any = {
      storeId: app.currentStore && app.currentStore !== 'all' ? app.currentStore : '',
      title: priceForm.value.name,
      payload: { category: priceForm.value.category, price: priceForm.value.price, cardPrice: priceForm.value.cardPrice, duration: priceForm.value.duration },
      status: priceForm.value.status,
    };
    if (editingPrice.value) {
      const editing = prices.value.find((p) => p.id === editingPrice.value);
      if (editing?.source === 'feishu') {
        // 飞书记录：直接更新飞书子表，不动本地
        body.recordId = editingPrice.value;
        await api.bizRemoteWrite('price', body);
      } else {
        await api.bizUpdate('price', editingPrice.value, body);
      }
    } else {
      await api.bizCreate('price', body);
    }
    priceDialog.value = false; ElMessage.success('项目已保存'); await load();
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function removePrice(p: any) {
  try { await ElMessageBox.confirm(`确定删除项目「${p.title}」吗？`, '删除', { type: 'warning' }); } catch { return; }
  try {
    if (p.source === 'feishu') await api.bizRemoteDelete('price', p.id);
    else await api.bizDelete('price', p.id);
    ElMessage.success('已删除'); await load();
  } catch (e: any) { ElMessage.error(e.message || '删除失败'); }
}
</script>
<style scoped>
.col-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.col-panel-h { display: flex; justify-content: space-between; align-items: baseline; font-size: 13px; margin-bottom: 6px; }
.col-panel-h span { font-size: 11px; color: var(--ink2); }
.col-ops { display: flex; gap: 4px; border-bottom: 1px solid var(--line2); padding-bottom: 6px; margin-bottom: 6px; }
.col-list { max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.col-list .el-checkbox { margin-right: 0; height: 26px; }
.price-col-note { font-size: 11px; color: var(--ink2); line-height: 1.6; background: var(--green-l, #EAF5F0); border-radius: 6px; padding: 6px 8px; margin-bottom: 6px; }
.price-col-real { font-size: 11px; color: var(--ink3, #9AA8A2); }
.price-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.price-table th { text-align: left; padding: 11px 12px; background: #FAFBF9; color: var(--ink2); font-weight: 600; white-space: nowrap; border-bottom: 1px solid var(--line2); }
.price-table td { padding: 10px 12px; border-bottom: 1px solid var(--line2); white-space: nowrap; }
.price-table tbody tr:hover { background: #FAFBF9; }
.price-table .num { text-align: right; font-variant-numeric: tabular-nums; }
/* 长文本列（service_description / effect）：换行 + 限宽，避免 nowrap 把表格撑出画幅 */
.price-table th.wrap-th { white-space: normal; word-break: break-word; }
.price-table td.wrap-col { white-space: normal; word-break: break-word; overflow-wrap: anywhere; width: clamp(140px, 18vw, 240px); min-width: 140px; max-width: clamp(140px, 18vw, 240px); vertical-align: top; line-height: 1.6; }
/* 表格自动布局下 td 的 max-width 会被内容撑开、不生效；真正限宽必须落在内部盒子上。 */
.price-table td.wrap-col .wrap-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden; white-space: pre-wrap; word-break: break-word; overflow-wrap: anywhere; width: clamp(140px, 18vw, 240px); max-width: clamp(140px, 18vw, 240px); box-sizing: border-box; }
</style>
