<template>
  <div class="login-page">
    <div class="login-box">
      <div class="login-brand">
        <div class="lg"><img class="m logo-img" :src="BRAND.logo" alt="logo" /><h1>{{ BRAND.name }}</h1></div>
        <p>{{ BRAND.slogan }}<br>{{ BRAND.slogan2 }}</p>
      </div>
      <div class="login-form">
        <template v-if="step === 1">
          <h2>找回密码</h2>
          <div class="sub">通过账号预留的邮箱或手机号重置密码</div>
          <el-form label-position="top" @submit.prevent="sendCode">
            <el-form-item label="登录账号"><el-input v-model="form.account" size="large" placeholder="请输入登录账号" /></el-form-item>
            <el-form-item label="找回方式">
              <el-radio-group v-model="form.channel" size="large">
                <el-radio-button value="email" v-if="channels.email !== false">邮箱</el-radio-button>
                <el-radio-button value="sms" v-if="channels.sms !== false">手机短信</el-radio-button>
              </el-radio-group>
            </el-form-item>
            <el-form-item :label="form.channel === 'email' ? '预留邮箱' : '预留手机号'">
              <el-input v-model="form.target" size="large" :placeholder="form.channel === 'email' ? '请输入账号预留的邮箱' : '请输入账号预留的手机号'" />
            </el-form-item>
          </el-form>
          <button class="btn-login" @click="sendCode" :disabled="sending">{{ sending ? '发送中…' : '获取验证码' }}</button>
          <div v-if="cooldown > 0" class="login-tip">{{ cooldown }} 秒后可重新发送</div>
        </template>

        <template v-else>
          <h2>设置新密码</h2>
          <div class="sub">验证码已发送至 {{ maskTarget(form.target) }}，5 分钟内有效</div>
          <el-form label-position="top" @submit.prevent="doReset">
            <el-form-item label="验证码">
              <el-input v-model="form.code" size="large" maxlength="6" placeholder="6 位数字验证码" />
            </el-form-item>
            <el-form-item label="新密码">
              <el-input v-model="form.newPassword" type="password" show-password size="large" placeholder="至少 8 位" />
            </el-form-item>
            <el-form-item label="确认新密码">
              <el-input v-model="form.confirm" type="password" show-password size="large" placeholder="再输入一次新密码" @keyup.enter="doReset" />
            </el-form-item>
          </el-form>
          <button class="btn-login" @click="doReset" :disabled="resetting">{{ resetting ? '提交中…' : '确认重置' }}</button>
        </template>

        <div class="login-tip"><router-link to="/login" class="back-link">← 返回登录</router-link></div>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { ref, reactive, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { api } from '../api';
import { BRAND } from '../brand';

const router = useRouter();
const step = ref(1);
const sending = ref(false);
const resetting = ref(false);
const cooldown = ref(0);
const channels = reactive({ email: true, sms: true });
const form = reactive({ account: '', channel: 'email', target: '', code: '', newPassword: '', confirm: '' });
let timer: any = null;

onMounted(async () => {
  try {
    const r = await api.forgotChannels();
    if (r?.email !== undefined) channels.email = !!r.email;
    if (r?.sms !== undefined) channels.sms = !!r.sms;
    if (!channels.email && channels.sms) form.channel = 'sms';
  } catch { /* 查询失败时两种都显示，由后端给出明确提示 */ }
});
onUnmounted(() => { if (timer) clearInterval(timer); });

function startCooldown() {
  cooldown.value = 60;
  if (timer) clearInterval(timer);
  timer = setInterval(() => { if (cooldown.value > 0) cooldown.value--; else clearInterval(timer); }, 1000);
}
function maskTarget(t: string) {
  if (!t) return '';
  return t.includes('@') ? t.replace(/^(.{1,3}).*(@.*)$/, '$1***$2') : t.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');
}

async function sendCode() {
  if (!form.account.trim()) return ElMessage.warning('请输入登录账号');
  if (!form.target.trim()) return ElMessage.warning(form.channel === 'email' ? '请输入预留邮箱' : '请输入预留手机号');
  if (form.channel === 'email' && !/^\S+@\S+\.\S+$/.test(form.target.trim())) return ElMessage.warning('邮箱格式不正确');
  if (form.channel === 'sms' && !/^1\d{10}$/.test(form.target.trim())) return ElMessage.warning('请输入 11 位手机号');
  sending.value = true;
  try {
    const r = await api.forgotSendCode({ account: form.account.trim(), channel: form.channel, target: form.target.trim() });
    ElMessage.success(r?.message || '验证码已发送，请查收');
    step.value = 2;
    startCooldown();
  } catch (e: any) { ElMessage.error(e?.message || '发送失败'); }
  finally { sending.value = false; }
}

async function doReset() {
  if (!/^\d{6}$/.test(form.code)) return ElMessage.warning('请输入 6 位数字验证码');
  if (form.newPassword.length < 8) return ElMessage.warning('新密码至少 8 位');
  if (form.newPassword !== form.confirm) return ElMessage.warning('两次输入的密码不一致');
  resetting.value = true;
  try {
    const r = await api.forgotReset({
      account: form.account.trim(), channel: form.channel, target: form.target.trim(),
      code: form.code.trim(), newPassword: form.newPassword,
    });
    ElMessage.success(r?.message || '密码已重置，请用新密码登录');
    router.push('/login');
  } catch (e: any) { ElMessage.error(e?.message || '重置失败'); }
  finally { resetting.value = false; }
}
</script>
<style scoped>
.back-link { color: var(--green); text-decoration: none; }
.back-link:hover { text-decoration: underline; }
</style>
