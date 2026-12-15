<template>
  <div v-if="items.length" class="ai-media">
    <div v-for="(m, i) in items" :key="m.id || i" class="ai-media-item">
      <div class="media-box">
        <el-image
          v-if="m.kind === 'image'"
          :src="m.previewUrl"
          :preview-src-list="imageList"
          :initial-index="imageIndex(m)"
          fit="cover"
          class="media-img"
        />
        <video v-else :src="m.previewUrl" controls playsinline preload="metadata" class="media-video" />
      </div>
      <div class="media-bar">
        <span class="media-name" :title="m.name">{{ m.kind === 'video' ? '🎬' : '🖼' }} {{ m.name || (m.kind === 'video' ? '生成的视频' : '生成的图片') }}</span>
        <span class="media-size">{{ fmtSize(m.size) }}</span>
        <a
          class="media-dl"
          :href="m.downloadUrl"
          :download="m.filename"
          title="下载服务器缓存的原始文件：不压缩、不叠加系统水印；缓存保留 30 天。若画面右下角仍有「AI 生成」标识，是上游生图工具带的水印，请到系统设置 → AI 知识库开启无水印要求"
          @click="onDownload($event, m)"
        >⬇ 无水印下载</a>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { ElMessage } from 'element-plus';

/** AI 生图/生视频的统一预览 + 无水印下载：URL 均由后端下发（同源签名），不接受外部直链。 */
const props = defineProps<{ media?: any[] }>();
const items = computed(() => (Array.isArray(props.media) ? props.media : []).filter((m) => m && m.previewUrl && m.downloadUrl));
const imageList = computed(() => items.value.filter((m) => m.kind === 'image').map((m) => m.previewUrl as string));
function imageIndex(m: any) { return Math.max(0, imageList.value.indexOf(m.previewUrl)); }
function fmtSize(n: number) {
  const v = Number(n || 0);
  if (!v) return '';
  return v >= 1024 * 1024 ? `${(v / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(v / 1024))} KB`;
}
function onDownload(e: MouseEvent, m: any) {
  const q = new URLSearchParams(String(m.downloadUrl || '').split('?')[1] || '');
  const exp = Number(q.get('exp') || 0);
  if (exp && exp < Date.now()) {
    e.preventDefault();
    ElMessage.warning('下载链接已过期（媒体缓存保留 30 天），请重新生成该内容');
  }
}
</script>

<style scoped>
.ai-media { display: flex; flex-direction: column; gap: 10px; margin: 8px 0 6px; }
.ai-media-item { border: 1px solid var(--line2); border-radius: 9px; overflow: hidden; background: #fff; max-width: 420px; }
.media-box { background: #f6f7f9; display: flex; align-items: center; justify-content: center; }
.media-img { width: 100%; max-height: 320px; min-height: 120px; cursor: zoom-in; display: block; }
.media-video { width: 100%; max-height: 320px; display: block; background: #111; }
.media-bar { display: flex; align-items: center; gap: 8px; padding: 7px 9px; border-top: 1px solid var(--line2); }
.media-name { flex: 1; min-width: 0; font-size: 11.5px; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.media-size { font-size: 11px; color: var(--ink2); white-space: nowrap; }
.media-dl { flex: none; font-size: 11.5px; font-weight: 600; color: #fff; background: var(--green-d); border-radius: 6px; padding: 5px 9px; text-decoration: none; cursor: pointer; white-space: nowrap; }
.media-dl:hover { opacity: .88; }
</style>
