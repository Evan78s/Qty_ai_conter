import { Injectable } from '@nestjs/common';
import fs from 'fs';
import path from 'path';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { configFilePath, getSecret } from '../runtime-config';
import { db, schema } from '../db';

/**
 * AI 生成媒体（图片 / 视频）的统一落地层。
 *
 * 背景：上游 Agent（方舟 Seedream / Seedance 等）生图生视频后，只在回复文本里塞一段
 * `![生成的图片](https://...tos-cn-beijing.volces.com/...?X-Tos-Expires=86400)`。
 * 这类链接是 TOS 临时签名，24 小时就过期；跨域 `<a download>` 也会被浏览器当成打开新页。
 * 因此后端在收到回复时把媒体抓下来存到 `data/media/`，之后对话框预览与下载都走本地签名 URL：
 *   - 同源，可直接 `<img>` / `<video>` 内联预览，浏览器原生流式加载；
 *   - `dl=1` 带 Content-Disposition: attachment，点按钮直接保存原始文件；
 *   - 保存的是上游返回的原始字节，系统不做压缩、不叠加任何水印。
 *
 * 数据边界：媒体是系统生成的文件缓存，不写 MySQL 业务表；仅 ai_messages.media 存一份轻量元数据
 * （id / 类型 / 文件名 / 签名 URL），用于历史会话回看。
 */

export type MediaKind = 'image' | 'video';
export type MediaLink = { url: string; kind: MediaKind; title: string };
export type MediaItem = {
  id: string; kind: MediaKind; name: string; filename: string; mime: string; size: number;
  createdAt: number; previewUrl: string; downloadUrl: string;
};

const KEEP_DAYS = 30;
const SIGN_MS = KEEP_DAYS * 24 * 3600 * 1000;
const MAX_ITEMS = 6;
const MAX_IMAGE = 25 * 1024 * 1024;
const MAX_VIDEO = 200 * 1024 * 1024;
const FETCH_TIMEOUT = 60000;
const CACHE_DIR = path.resolve(path.dirname(configFilePath()), 'media');

/** 判断链接是否指向媒体；普通网页链接一律不处理。 */
export function kindOfMediaUrl(raw: string): MediaKind | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const p = (u.pathname || '').toLowerCase();
  const q = (u.search || '').toLowerCase();
  const all = `${p}${q}`;
  if (/\.(mp4|webm|mov|m4v|mkv|avi|m3u8)(\?|$|&)/.test(all) || /seedance|\/video\//.test(p)) return 'video';
  if (/\.(jpe?g|png|webp|gif|bmp|heic|tiff?|avif|svg)(\?|$|&)/.test(all)) return 'image';
  // 火山方舟 TOS 签名图片：路径为 /.../Image/xxx，query 带 X-Tos-Signature
  if (/x-tos-(signature|algorithm|credential)/.test(q) && /\/image\//.test(p)) return 'image';
  if (/seedream|\/image\//.test(p)) return 'image';
  return null;
}

/** 只允许公网 http(s)，挡掉私网/本机/内网地址，避免把签名链接当成 SSRF 入口。 */
export function isSafeMediaUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const h = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return false;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return false;
  const m = /^172\.(\d+)\./.exec(h);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return false;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return false;
  return true;
}

const MD_MEDIA = /(!?)\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL = /https?:\/\/[^\s<>"'()\[\]{}]+/g;

/**
 * 从模型回复里提取媒体链接，并把这些语法从正文中移除（正文只留人话）。
 * 覆盖三种写法：markdown 图片、markdown 链接指向媒体、裸 URL。
 */
export function extractMediaLinks(content: string): { text: string; links: MediaLink[] } {
  const src = String(content || '');
  const links: MediaLink[] = [];
  const seen = new Set<string>();
  const push = (url: string, kind: MediaKind, title: string) => {
    const clean = url.replace(/[.,;!?。，；！？、]+$/, '');
    if (!clean || seen.has(clean) || !isSafeMediaUrl(clean)) return;
    const kind2 = kindOfMediaUrl(clean);
    if (!kind2) return;
    seen.add(clean);
    links.push({ url: clean, kind: kind2, title: (title || '').trim().slice(0, 60) });
  };
  // 先处理 markdown 语法，命中的整段从文本里删掉；裸媒体 URL 也删掉（已被卡片替代）。
  let text = src.replace(MD_MEDIA, (full, bang: string, label: string, url: string) => {
    const kind = bang ? 'image' : kindOfMediaUrl(url);
    if (!kind || !isSafeMediaUrl(url)) return full;
    push(url, kind as MediaKind, label);
    return '';
  });
  text = text.replace(BARE_URL, (full) => {
    const url = full.replace(/[.,;!?。，；！？、]+$/, '');
    const kind = kindOfMediaUrl(url);
    if (!kind || !isSafeMediaUrl(url)) return full;
    push(url, kind, '');
    return '';
  });
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return { text, links: links.slice(0, MAX_ITEMS) };
}

function extOf(url: string, kind: MediaKind, mime: string): string {
  try {
    const last = path.basename(new URL(url).pathname || '');
    const m = /\.([a-z0-9]{2,5})$/i.exec(last);
    if (m) return m[1].toLowerCase();
  } catch { /* ignore */ }
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('webm')) return 'webm';
  return kind === 'video' ? 'mp4' : 'jpeg';
}

function safeName(s: string): string {
  return String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || 'AI生成';
}

@Injectable()
export class AiMediaService {
  private lastSweep = 0;

  private dir(): string {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    return CACHE_DIR;
  }

  private metaPath(id: string) { return path.join(this.dir(), `${id}.json`); }

  /** HMAC 签名：id + 过期时间 + 是否下载，三者绑定，不能拿预览签名去改下载参数。 */
  private sign(id: string, exp: number, dl: boolean): string {
    return createHmac('sha256', getSecret('jwtSecret'))
      .update(`${id}.${exp}.${dl ? 1 : 0}`).digest('base64url');
  }

  verify(id: string, exp: number, sig: string, dl: boolean): boolean {
    if (!/^[a-f0-9]{32}$/.test(id) || !Number.isFinite(exp) || exp < Date.now() || !sig) return false;
    const want = this.sign(id, exp, dl);
    const a = Buffer.from(want), b = Buffer.from(sig);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  urls(id: string) {
    const exp = Date.now() + SIGN_MS;
    const base = `/api/ai-media/file/${id}?exp=${exp}`;
    return {
      previewUrl: `${base}&sig=${this.sign(id, exp, false)}`,
      downloadUrl: `${base}&dl=1&sig=${this.sign(id, exp, true)}`,
    };
  }

  describe(id: string): (MediaItem & { file: string }) | null {
    if (!/^[a-f0-9]{32}$/.test(id)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(this.metaPath(id), 'utf8'));
      const file = path.join(this.dir(), `${id}.${meta.ext}`);
      if (!fs.existsSync(file)) return null;
      return { ...meta, ...this.urls(id), file };
    } catch { return null; }
  }

  /**
   * 生图/生视频的系统级要求（管理员可关）：默认要求上游把 watermark 设为 false，
   * 从源头不出「AI 生成」水印；同时统一要求以 markdown 链接回贴，系统才能解析成卡片。
   * 只注入 assistant / social 两个场景，不增加对账等重提示词的负担。
   */
  async mediaHint(): Promise<string> {
    let watermarkFree = true;
    try {
      const [row] = await db.select().from(schema.platformSettings).limit(1);
      const cfg = JSON.parse((row as any)?.aiMediaConfig || '{}');
      if (cfg?.watermarkFree === false) watermarkFree = false;
    } catch { /* 老库 / 未配置：默认无水印 */ }
    const wm = watermarkFree
      ? '必须设置 watermark=false（不添加「AI 生成」水印，画面右下角不要有任何标识）'
      : '水印参数按上游默认设置';
    return `\n\n【媒体生成要求（系统统一）】若本次需要调用生图或生视频工具：${wm}；响应格式用 response_format=url；生成完成后把每个结果用 ![名称](图片URL) 或 [名称](视频URL) 的 markdown 格式直接贴在回复正文里（不要只给 JSON、任务 ID 或纯文本说明），系统会自动把链接渲染成可预览、可下载的卡片。`;
  }

  /** 把回复里的媒体链接抓成本地缓存，返回给前端的结构化描述；单条失败不影响其余与正常回答。 */
  async build(links: MediaLink[]): Promise<MediaItem[]> {
    if (!links.length) return [];
    this.sweep();
    const done = await Promise.all(links.slice(0, MAX_ITEMS).map(async (link) => {
      try { return await this.cache(link); }
      catch { return null; } // 上游链接已过期/不可达：跳过该条，正文与下载按钮照常可用
    }));
    return done.filter((x): x is MediaItem => !!x);
  }

  private async cache(link: MediaLink): Promise<MediaItem> {
    const res = await fetch(link.url, {
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
      redirect: 'follow',
    } as any);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const limit = link.kind === 'video' ? MAX_VIDEO : MAX_IMAGE;
    if (mime && !(mime.startsWith('image/') || mime.startsWith('video/') || mime === 'application/octet-stream')) {
      throw new Error('不是媒体文件');
    }
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > limit) throw new Error('文件过大');
    if (!res.body) throw new Error('响应为空');

    const id = randomBytes(16).toString('hex');
    const ext = extOf(link.url, link.kind, mime);
    const dir = this.dir();
    const tmp = path.join(dir, `${id}.${ext}.tmp`);
    const final = path.join(dir, `${id}.${ext}`);
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > limit) cb(new Error('文件过大'));
        else cb(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(res.body as any), counter, fs.createWriteStream(tmp));
      fs.renameSync(tmp, final);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
    const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const filename = `AI生成_${stamp}_${id.slice(0, 6)}.${ext}`;
    const meta: any = {
      id, kind: link.kind, name: safeName(link.title) || (link.kind === 'video' ? '生成的视频' : '生成的图片'),
      filename, mime: mime || (link.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
      size, createdAt: Date.now(), ext,
    };
    fs.writeFileSync(this.metaPath(id), JSON.stringify(meta), { mode: 0o600 });
    const { previewUrl, downloadUrl } = this.urls(id);
    return {
      id, kind: meta.kind, name: meta.name, filename: meta.filename,
      mime: meta.mime, size: meta.size, createdAt: meta.createdAt, previewUrl, downloadUrl,
    };
  }

  /** 过期缓存清理：最多每小时扫一次，保留 30 天，避免目录无限膨胀。 */
  private sweep() {
    const now = Date.now();
    if (now - this.lastSweep < 3600 * 1000) return;
    this.lastSweep = now;
    try {
      const dir = this.dir();
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (meta?.createdAt && now - meta.createdAt > KEEP_DAYS * 24 * 3600 * 1000) {
            for (const p of [path.join(dir, `${meta.id}.${meta.ext}`), path.join(dir, f)]) {
              try { fs.unlinkSync(p); } catch { /* ignore */ }
            }
          }
        } catch { /* 坏元数据跳过 */ }
      }
    } catch { /* ignore */ }
  }
}
