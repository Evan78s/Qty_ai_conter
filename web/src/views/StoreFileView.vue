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
          <el-button v-if="canEditPrice" size="small" type="primary" @click="openPrice('')"><el-icon><Plus /></el-icon>新增项目</el-button>
        </div>
      </div>
      <div class="card-b" style="padding:0">
        <div style="overflow-x:auto"><table class="price-table"><thead><tr>
          <th v-for="c in priceCols.visibleColumns.value" :key="c" :class="isLongText(c) ? 'wrap-th' : ''">{{ priceLabel(c) }}</th>
          <th v-if="canEditPrice">操作</th>
        </tr></thead><tbody>
          <tr v-for="p in prices" :key="p.id">
            <td v-for="c in priceCols.visibleColumns.value" :key="c" :class="[priceCols.isMoney(c) ? 'num' : '', isLongText(c) ? 'wrap-col' : '']">
              <el-tooltip v-if="isLongText(c)" :content="String(priceCols.valueOf(p, c) ?? '')" placement="top" :show-after="300" popper-class="price-cell-tip"><span class="wrap-text">{{ priceCols.valueOf(p, c) }}</span></el-tooltip>
              <template v-else>{{ priceCols.valueOf(p, c) }}</template>
            </td>
            <td v-if="canEditPrice"><el-button size="small" text @click="openPrice(p)">编辑</el-button><el-button size="small" text type="danger" @click="removePrice(p)">删除</el-button></td>
          </tr>
          <tr v-if="!prices.length"><td :colspan="priceCols.visibleColumns.value.length + (canEditPrice ? 1 : 0)" style="text-align:center;padding:24px;color:var(--ink2)">暂无价目项目，点「新增项目」添加。</td></tr>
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

    <!-- 新增/编辑价目项目弹窗：按飞书表真实字段动态渲染，覆盖全部可写列 -->
    <el-dialog v-model="priceDialog" :title="editingPrice ? '编辑项目 · 全部字段' : '新增项目 · 全部字段'" width="600px" :close-on-click-modal="false">
      <template v-if="editableFields.length && !priceLocalMode">
        <div class="price-edit-note">
          已按飞书表格真实字段列出 <b>{{ editableFields.length }}</b> 个可编辑字段，保存后直接写回飞书（含清空某列）。
          数字列请勿填文字；日期列用 YYYY-MM-DD；多选列多个值用「、」分隔。留空即清空该列。
        </div>
        <div v-if="readonlyFields.length" class="price-edit-note" style="background:var(--green-l,#EAF5F0)">
          不可编辑字段 {{ readonlyFields.length }} 个（自动编号 / 公式 / 附件 / 人员 / 创建时间等系统列，飞书不允许直接写入）：
          <span v-for="c in readonlyFields" :key="c" class="price-col-real" style="margin-right:8px">{{ priceLabel(c) }}</span>
        </div>
        <el-form label-position="top" :model="priceForm">
          <div class="grid g2">
            <el-form-item v-for="c in editableFields" :key="c" :label="priceLabel(c) + (priceLabel(c) !== c ? '（' + c + '）' : '')">
              <el-input-number v-if="fieldType(c) === 2" v-model="priceForm.fields[c]" :controls="false" style="width:100%" placeholder="留空清空" />
              <el-switch v-else-if="fieldType(c) === 7" v-model="priceForm.fields[c]" />
              <el-input v-else-if="fieldType(c) === 5" v-model="priceForm.fields[c]" placeholder="YYYY-MM-DD" />
              <el-input v-else v-model="priceForm.fields[c]" :type="isLongText(c) ? 'textarea' : 'text'" :rows="isLongText(c) ? 3 : undefined"
                :placeholder="fieldType(c) === 4 ? '多个值用、分隔，留空清空' : '留空清空'"
                :disabled="c === priceIdField && !!editingPrice" />
              <span v-if="c === priceIdField && editingPrice" class="price-col-real">ID 为记录标识，编辑时不可修改</span>
            </el-form-item>
          </div>
        </el-form>
      </template>
      <!-- 拿不到飞书字段元数据（未绑定/接口故障）时退回本地录入，不阻断使用 -->
      <template v-else>
        <div class="price-edit-note">暂时读不到飞书表格字段（请先到「系统设置 → 门店表格绑定」检查绑定），本次按本地精简字段录入。</div>
        <el-form label-position="top" :model="priceForm">
          <el-form-item label="项目名称" required><el-input v-model="priceForm.name" placeholder="如：肩颈理疗·单次" /></el-form-item>
          <el-form-item label="类别"><el-select v-model="priceForm.category" style="width:100%"><el-option label="理疗" value="理疗"/><el-option label="SPA" value="SPA"/><el-option label="艾灸" value="艾灸"/><el-option label="美容" value="美容"/><el-option label="其他" value="其他"/></el-select></el-form-item>
          <div class="grid g2">
            <el-form-item label="售价(¥)"><el-input-number v-model="priceForm.price" :min="0" style="width:100%"/></el-form-item>
            <el-form-item label="耗卡价(¥)"><el-input-number v-model="priceForm.cardPrice" :min="0" style="width:100%"/></el-form-item>
          </div>
          <el-form-item label="时长"><el-input v-model="priceForm.duration" placeholder="如：60分钟 / 10次"/></el-form-item>
          <el-form-item label="状态"><el-select v-model="priceForm.status" style="width:100%"><el-option label="在售" value="active"/><el-option label="下架" value="disabled"/></el-select></el-form-item>
        </el-form>
      </template>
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
// 价目表全字段编辑是独立授权位：公司总管理员默认拥有，其它角色需超管在权限矩阵开 E 位
const canEditPrice = computed(() => app.can('price', 2));
const stores = ref<any[]>([]);
const prices = ref<any[]>([]);
// 后台（系统设置 → 门店表格绑定）保存的列顺序与别名：默认即飞书表格字段顺序，
// 「ID」字段固定排第一，service-name 显示为「项目名称」但不锁位；调整后全端生效。
const priceOrder = ref<string[]>([]);
const priceLabels = ref<Record<string, string>>({});
const priceIdField = ref('');
// 飞书真实字段类型与生效顺序：编辑弹窗按这个渲染全部可写列，写入由后端按类型规整
const priceFieldTypes = ref<Record<string, number>>({});
const priceFieldOrder = ref<string[]>([]);
function priceLabel(c: string) { return priceLabels.value[c] || c; }
function fieldType(c: string): number { return Number(priceFieldTypes.value[c]); }
// 与后端 isWritableFieldType 对齐，另排除人员列(11)：这些列飞书不允许用文本直接写
const PRICE_READONLY_TYPES = [11, 17, 18, 19, 20, 21, 22, 23, 1001, 1002, 1003];
function isEditableField(c: string): boolean {
  const t = priceFieldTypes.value[c];
  return t !== undefined && !PRICE_READONLY_TYPES.includes(Number(t));
}
const allPriceFields = computed(() => priceFieldOrder.value.length ? priceFieldOrder.value : priceCols.allColumns.value);
const editableFields = computed(() => allPriceFields.value.filter(isEditableField));
const readonlyFields = computed(() => allPriceFields.value.filter((c) => !isEditableField(c)));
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
// 本地降级记录（source != feishu）没有飞书 record_id，编辑时退回精简字段，避免误写飞书
const priceLocalMode = ref(false);
const form = ref<any>({ id: '', name: '', address: '', managerName: '', staffCount: 0 });
const priceForm = ref<any>({ name: '', category: '理疗', price: 0, cardPrice: 0, duration: '', status: 'active', fields: {} as Record<string, any> });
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
    priceFieldTypes.value = cols?.types && typeof cols.types === 'object' ? cols.types : {};
    priceFieldOrder.value = [...priceOrder.value]; // order 已含飞书全部字段且 ID 第一；接口失败时退回 allColumns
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
/** 取某行某列的当前值，并按飞书字段类型转成表单可编辑的值（数字列给 number、复选给 boolean）。 */
function priceCellValue(p: any, c: string): any {
  const f = (p?.payload?.fields || []).find((x: any) => String(x.label).trim() === c);
  const raw = f ? f.value : (p?.payload?.[c] ?? priceCols.valueOf(p, c));
  const t = fieldType(c);
  if (t === 2) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (t === 7) return raw === true || raw === 1 || ['true', '是', '1'].includes(String(raw));
  return raw === undefined || raw === null ? '' : String(raw);
}
function openPrice(p: any) {
  editingPrice.value = p?.id || '';
  priceLocalMode.value = !!p && p.source !== 'feishu';
  const fields: Record<string, any> = {};
  for (const c of editableFields.value) {
    fields[c] = p ? priceCellValue(p, c) : (fieldType(c) === 2 ? null : fieldType(c) === 7 ? false : '');
  }
  priceForm.value = {
    name: p?.title || '', category: p?.payload?.category || '理疗',
    price: p?.payload?.price || 0, cardPrice: p?.payload?.cardPrice || 0,
    duration: p?.payload?.duration || '', status: p?.status || 'active',
    fields,
  };
  priceDialog.value = true;
}
async function submitPrice() {
  saving.value = true;
  try {
    const storeId = app.currentStore && app.currentStore !== 'all' ? app.currentStore : '';
    if (editableFields.value.length && !priceLocalMode.value) {
      // 全字段模式：真实列名 → 值整包提交，后端按飞书类型规整后写入（含清空某列）
      const fields: Record<string, any> = {};
      for (const c of editableFields.value) fields[c] = priceForm.value.fields?.[c];
      const body: any = { storeId, fields };
      if (editingPrice.value) body.recordId = editingPrice.value;
      const res: any = await api.bizRemoteWrite('price', body);
      if (res?.skipped?.length) {
        ElMessage.warning(`已保存 ${res.updated || 0} 个字段；另有 ${res.skipped.length} 个未写入：${res.skipped.slice(0, 3).join('、')}`);
      }
    } else {
      // 精简模式：飞书字段元数据不可用，或本地降级记录 → 沿用本地录入
      if (!priceForm.value.name) return ElMessage.warning('请填写项目名称');
      const body: any = {
        storeId,
        title: priceForm.value.name,
        payload: { category: priceForm.value.category, price: priceForm.value.price, cardPrice: priceForm.value.cardPrice, duration: priceForm.value.duration },
        status: priceForm.value.status,
      };
      if (editingPrice.value) await api.bizUpdate('price', editingPrice.value, body);
      else await api.bizCreate('price', body);
    }
    priceDialog.value = false; ElMessage.success('项目已保存'); await load();
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { saving.value = false; }
}
async function removePrice(p: any) {
  try { await ElMessageBox.confirm(`确定删除项目「${p.title}」吗？`, '删除', { type: 'warning' }); } catch { return; }
  try {
    const storeId = app.currentStore && app.currentStore !== 'all' ? app.currentStore : 'all';
    if (p.source === 'feishu') await api.bizRemoteDelete('price', p.id, storeId);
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
.price-edit-note { font-size: 12px; color: var(--ink2); line-height: 1.7; background: #F6F8F5; border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; }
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
