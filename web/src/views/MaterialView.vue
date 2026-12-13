<template>
  <div>
    <div class="page-head"><div><div class="page-title">素材生成工坊</div><div class="page-desc">AI 生成图文与视频脚本 · 素材库保存本机 · 需先在「AI 模型与密钥」配置 Key</div></div></div>
    <div class="grid g2">
      <div class="card"><div class="card-h"><h3>✨ AI 创作</h3><span class="tag g">调用已配置模型</span></div><div class="card-b">
        <el-form label-position="top">
          <el-form-item label="素材类型"><el-radio-group v-model="type"><el-radio-button value="image">图文笔记</el-radio-button><el-radio-button value="video">短视频脚本</el-radio-button></el-radio-group></el-form-item>
          <el-form-item label="使用 Skill"><el-select v-model="selectedSkill" clearable placeholder="不套用（使用系统内置提示词）" style="width:100%"><el-option v-for="s in enabledSkills" :key="s.id" :label="skillLabel(s)" :value="s.id" /></el-select><div class="mini-note" style="margin-top:4px">默认走管理员设定的全局 Skill；可临时切到自己的 Skill。Skill 就是一段提示词，不执行任何脚本。</div></el-form-item>
          <el-form-item label="主题 / 提示词"><el-input v-model="prompt" type="textarea" :rows="4" placeholder="例如：秋季肩颈理疗套餐种草…"/></el-form-item>
          <el-form-item v-if="type==='video'" label="视频供应商"><el-select v-model="vendor" style="width:100%"><el-option label="方舟 · Seedance 2.0" value="ark"/><el-option label="即梦" value="jimeng"/><el-option label="可灵" value="kling"/></el-select></el-form-item>
        </el-form>
        <el-button type="primary" @click="gen" :loading="loading"><el-icon><MagicStick /></el-icon>生成素材</el-button>
      </div></div>
      <div class="card"><div class="card-h"><h3>Skill 管理</h3><span class="page-desc">全局默认由管理员设定 · 你只能装/改自己的</span></div><div class="card-b">
        <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap"><el-button size="small" type="primary" :disabled="!canInstall" @click="openInstall">＋ 安装 Skill</el-button><span class="mini-note" style="margin:0">安装 = 填「名称 + 描述 + 一段提示词」，存系统库，全端生效</span></div>
        <div v-if="!canInstall" class="mini-note" style="color:#B4472E;margin-bottom:8px">当前角色没有「自媒体 AI」编辑权限，只能查看 Skill 列表；如需安装自己的 Skill，请让管理员在「权限管理」开放该模块的编辑位。</div>
        <div v-for="s in skills" :key="s.id" class="skill-row">
          <div style="width:36px;height:36px;border-radius:9px;background:var(--green-l);color:var(--green);display:flex;align-items:center;justify-content:center;flex:none">✨</div>
          <div style="flex:1;min-width:0">
            <div style="font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap">{{ s.name }}<span class="tag" :class="s.scope==='global'?'g':'y'" style="font-size:10px">{{ s.scope==='global'?'全局':'我的' }}</span><span v-if="s.isDefault" class="tag g" style="font-size:10px">全局默认</span><span v-if="!s.enabled" class="tag" style="font-size:10px">已停用</span></div>
            <div style="font-size:12px;color:var(--ink2)">{{ s.description || '（无描述）' }}</div>
            <div v-if="s.scope==='global' && !app.isSuper" style="font-size:11px;color:var(--ink3);margin-top:2px">管理员设定 · 只读</div>
          </div>
          <div style="display:flex;gap:4px;flex:none;flex-wrap:wrap;justify-content:flex-end;max-width:190px">
            <el-button v-if="app.isSuper && s.scope==='global' && !s.isDefault && s.enabled" size="small" text type="primary" @click="setDefault(s)">设为默认</el-button>
            <el-button v-if="s.canEdit" size="small" text @click="openEdit(s)">编辑</el-button>
            <el-button v-if="s.canEdit" size="small" text @click="toggleEnabled(s)">{{ s.enabled ? '停用' : '启用' }}</el-button>
            <el-button v-if="s.canEdit && !s.builtin" size="small" text type="danger" @click="uninstall(s)">卸载</el-button>
          </div>
        </div>
        <div v-if="!skills.length" style="padding:20px;text-align:center;color:var(--ink2)">暂无 Skill，点「安装 Skill」添加。</div>
      </div></div>
    </div>
    <div class="card" style="margin-top:16px"><div class="card-h"><h3>素材库（{{ materials.length }}）</h3><span class="page-desc">点击卡片查看生成内容</span></div><div class="card-b"><div class="grid g4">
      <div v-for="m in materials" :key="m.id" style="border:1px solid var(--line);border-radius:10px;overflow:hidden">
        <div style="height:90px;background:linear-gradient(135deg,var(--green-l),var(--gold-l));display:flex;align-items:center;justify-content:center;color:var(--green);font-size:12px;cursor:pointer" @click="view(m)">{{m.payload?.type==='video'?'▶ 视频脚本':'图文预览'}}</div>
        <div style="padding:10px"><div style="font-size:12.5px;font-weight:600">{{m.title}}</div><div style="font-size:11px;color:var(--ink3);margin-top:4px">{{ m.payload?.type==='video'?'视频脚本':'图文' }} · {{fmtDate(m.createdAt)}}</div><el-button size="small" text type="danger" @click="del(m)">删除</el-button></div>
      </div>
    </div><div v-if="!materials.length" style="padding:24px;text-align:center;color:var(--ink2)">素材库为空，生成素材后会保存在这里。</div></div></div>

    <el-dialog v-model="viewDialog" :title="viewTitle" width="640px"><div style="white-space:pre-wrap;line-height:1.9;font-size:13.5px;color:var(--ink)">{{ viewContent }}</div><template #footer><el-button @click="viewDialog=false">关闭</el-button></template></el-dialog>

    <el-dialog v-model="skillDialog" :title="skillEditing ? '编辑 Skill' : '安装 Skill'" width="600px">
      <el-form label-position="top">
        <el-form-item label="名称"><el-input v-model="skillForm.name" maxlength="64" show-word-limit placeholder="例如：节气养生图文" /></el-form-item>
        <el-form-item label="描述"><el-input v-model="skillForm.description" maxlength="255" placeholder="一句话说明这个 Skill 做什么" /></el-form-item>
        <el-form-item label="Skill 提示词"><el-input v-model="skillForm.content" type="textarea" :rows="9" placeholder="粘贴一段提示词：角色设定 + 输出结构 + 约束。生成素材时会作为 system 传给 AI。" /></el-form-item>
        <el-form-item v-if="app.isSuper && !skillEditing" label="归属"><el-switch v-model="asGlobal" active-text="全公司可用的全局 Skill" inactive-text="只装给我自己" /><div class="mini-note" style="margin-top:4px">全局 Skill 普通用户只读；只有管理员能设定全局默认。用户安装的 Skill 只对自己可见。</div></el-form-item>
      </el-form>
      <template #footer><el-button @click="skillDialog=false">取消</el-button><el-button type="primary" :loading="skillSaving" @click="saveSkill">{{ skillEditing ? '保存修改' : '安装' }}</el-button></template>
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { MagicStick } from '@element-plus/icons-vue';
import { api } from '../api';
import { useAppStore } from '../stores/app';

const app = useAppStore();
const type = ref('image'); const vendor = ref('ark');
const prompt = ref('秋季养生 · 肩颈理疗套餐种草笔记，突出专业手法与放松氛围');
const loading = ref(false);
const materials = ref<any[]>([]);
const viewDialog = ref(false); const viewTitle = ref(''); const viewContent = ref('');

/** Skill：全局由超管设定（用户只读），用户只能增删改自己安装的。 */
const skills = ref<any[]>([]);
const defaultId = ref('');
const selectedSkill = ref('');
const enabledSkills = computed(() => skills.value.filter((s) => s.enabled));
const canInstall = computed(() => app.can('social', 2));
function skillLabel(s: any) { return `${s.name}${s.isDefault ? '（全局默认）' : s.scope === 'user' ? '（我的）' : '（全局）'}`; }

async function load() {
  try { materials.value = await api.bizList('material'); }
  catch (e: any) { ElMessage.error(e.message || '加载素材失败'); }
}
async function loadSkills() {
  try {
    const d: any = await api.agentSkills();
    skills.value = Array.isArray(d?.skills) ? d.skills : [];
    defaultId.value = d?.defaultId || '';
    // 首次进入默认选全局默认；用户切过的选择在当前页面内保留
    if (!selectedSkill.value && defaultId.value && enabledSkills.value.some((s) => s.id === defaultId.value)) selectedSkill.value = defaultId.value;
  } catch (e: any) { ElMessage.error(e.message || '加载 Skill 失败'); }
}
onMounted(() => { load(); loadSkills(); });

const skillDialog = ref(false); const skillSaving = ref(false);
const skillEditing = ref(''); // 非空=编辑该 id
const asGlobal = ref(false);
const skillForm = ref({ name: '', description: '', content: '' });
function openInstall() { skillEditing.value = ''; asGlobal.value = false; skillForm.value = { name: '', description: '', content: '' }; skillDialog.value = true; }
function openEdit(s: any) { skillEditing.value = s.id; skillForm.value = { name: s.name, description: s.description || '', content: s.content || '' }; skillDialog.value = true; }
async function saveSkill() {
  const f = skillForm.value;
  if (!f.name.trim() || !f.content.trim()) return ElMessage.warning('请填写名称与 Skill 提示词');
  skillSaving.value = true;
  try {
    if (skillEditing.value) await api.updateAgentSkill(skillEditing.value, { name: f.name, description: f.description, content: f.content });
    else await api.installAgentSkill({ name: f.name, description: f.description, content: f.content, scope: asGlobal.value ? 'global' : 'user' });
    ElMessage.success(skillEditing.value ? 'Skill 已保存' : 'Skill 已安装');
    skillDialog.value = false;
    await loadSkills();
  } catch (e: any) { ElMessage.error(e.message || '保存失败'); }
  finally { skillSaving.value = false; }
}
async function uninstall(s: any) {
  try { await ElMessageBox.confirm(`确定卸载 Skill「${s.name}」吗？已生成的素材不受影响。`, '卸载 Skill', { type: 'warning' }); } catch { return; }
  try { await api.deleteAgentSkill(s.id); ElMessage.success('已卸载'); if (selectedSkill.value === s.id) selectedSkill.value = ''; await loadSkills(); }
  catch (e: any) { ElMessage.error(e.message || '卸载失败'); }
}
async function toggleEnabled(s: any) {
  try { await api.updateAgentSkill(s.id, { enabled: !s.enabled }); ElMessage.success(s.enabled ? '已停用' : '已启用'); await loadSkills(); }
  catch (e: any) { ElMessage.error(e.message || '操作失败'); }
}
async function setDefault(s: any) {
  try { await api.setDefaultAgentSkill(s.id); ElMessage.success(`「${s.name}」已设为全局默认`); await loadSkills(); }
  catch (e: any) { ElMessage.error(e.message || '设定失败'); }
}

async function gen() {
  if (!prompt.value.trim()) return ElMessage.warning('请输入主题或提示词');
  loading.value = true;
  try {
    const baseSystem = type.value === 'video'
      ? '你是短视频编导，输出分镜脚本（镜头/画面/旁白/时长），中文，可直接拍摄。'
      : '你是小红书运营，输出一篇种草图文笔记（标题+正文+话题标签），中文，真实自然。';
    // 选中的 Skill 提示词主导，创作类型作为补充约束；不选则沿用内置提示词
    const skill = enabledSkills.value.find((s) => s.id === selectedSkill.value);
    const system = skill?.content ? `${skill.content}\n\n【本次创作类型要求】${baseSystem}` : baseSystem;
    const data = await api.aiChat({ prompt: prompt.value, system, scene: 'social' });
    const title = prompt.value.slice(0, 24) + (type.value === 'video' ? '·视频脚本' : '·图文');
    await api.bizCreate('material', {
      storeId: '', title,
      payload: { type: type.value, prompt: prompt.value, vendor: type.value === 'video' ? vendor.value : '', content: data.content, model: data.model, skill: skill?.name || '' },
    });
    ElMessage.success(`${type.value === 'video' ? '短视频脚本' : '图文笔记'}已生成并保存到素材库`);
    await load();
  } catch (e: any) {
    const msg = e.message || '生成失败';
    if (msg.includes('Key') || msg.includes('配置')) {
      ElMessage.warning('请先到「系统设置 → AI 模型与密钥」配置 API Key 后再生成');
    } else ElMessage.error(msg);
  } finally { loading.value = false; }
}
function view(m: any) { viewTitle.value = m.title; viewContent.value = m.payload?.content || '（无内容）'; viewDialog.value = true; }
async function del(m: any) {
  try { await ElMessageBox.confirm(`确定删除素材「${m.title}」吗？`, '删除', { type: 'warning' }); } catch { return; }
  try { await api.bizDelete('material', m.id); ElMessage.success('已删除'); await load(); }
  catch (e: any) { ElMessage.error(e.message || '删除失败'); }
}
function fmtDate(ts: number) { return ts ? new Date(ts).toLocaleDateString('zh-CN') : '—'; }
</script>
<style scoped>
.skill-row { display:flex; align-items:center; gap:12px; padding:11px 0; border-bottom:1px solid var(--line2); }
</style>
