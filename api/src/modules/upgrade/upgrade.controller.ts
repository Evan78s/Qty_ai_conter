import {
  Controller, Get, Post, Req, Query, UseGuards, ForbiddenException, ServiceUnavailableException,
} from '@nestjs/common';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { Request } from 'express';
import { AuthGuard } from '../../common/guards/auth.guard';
import { AuthUser } from '../../common/context';
import { PERM } from '../../common/constants';
import { RequirePerm } from '../../common/decorators/require-perm.decorator';
import { AuditService } from '../../common/audit.service';

/**
 * 后台一键升级：只读状态/日志 + 仅超管触发。
 * 真正的 git pull / 构建 / 重启由 root 权限的 /usr/local/bin/qty-upgrade 脚本执行，
 * 本控制器只负责写初始状态、异步拉起脚本、把结果读给前端。
 */
@Controller('api/upgrade')
@UseGuards(AuthGuard)
export class UpgradeController {
  constructor(private audit: AuditService) {}

  private get appDir(): string {
    // 后端工作目录是 <app>/api，源码根目录是其上一级
    return path.resolve(process.cwd(), '..');
  }
  private get statusFile(): string {
    return path.join(this.appDir, 'api', 'data', 'upgrade-status.json');
  }
  private get logFile(): string {
    return path.join(this.appDir, 'api', 'data', 'upgrade.log');
  }
  private get versionFile(): string {
    return path.join(this.appDir, 'web', 'src', 'version.ts');
  }
  private get upgradeBin(): string { return '/usr/local/bin/qty-upgrade'; }

  private readJson(): any {
    try { return JSON.parse(fs.readFileSync(this.statusFile, 'utf8')); }
    catch { return { state: 'idle', stage: '', message: '', ok: true }; }
  }

  private currentVersion(): string {
    try {
      const src = fs.readFileSync(this.versionFile, 'utf8');
      const m = src.match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
      return m ? m[1] : 'unknown';
    } catch { return 'unknown'; }
  }
  /**
   * 本地提交号：优先直接读 .git 文件，不依赖 git 命令。
   * 后端进程以 www 运行，源码由 root 脚本操作后属主可能变 root，
   * 高版本 Git 会报 dubious ownership 并拒绝所有 git 命令——这是「本地提交 —」的根因。
   */
  private currentCommit(): string {
    try {
      const gitDir = path.join(this.appDir, '.git');
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      const refMatch = head.match(/^ref:\s*(.+)$/);
      if (refMatch) {
        try {
          return fs.readFileSync(path.join(gitDir, refMatch[1]), 'utf8').trim().slice(0, 7);
        } catch {
          // 提交可能被打包进 packed-refs
          try {
            const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8');
            const line = packed.split('\n').find((l) => l.endsWith(` ${refMatch[1]}`));
            if (line) return line.split(' ')[0].slice(0, 7);
          } catch { /* ignore */ }
        }
      } else if (/^[0-9a-f]{40}$/i.test(head)) {
        return head.slice(0, 7);
      }
    } catch { /* ignore */ }
    try {
      return execFileSync('git', ['-c', 'safe.directory=*', '-C', this.appDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
    } catch { return ''; }
  }

  /** 远端检测结果带缓存：前端轮询时避免每次都打 GitHub。 */
  private remoteCache: { commit: string; version: string; error: string; at: number } = { commit: '', version: '', error: '', at: 0 };

  /**
   * 版本号比较：v2.3.6 > v2.3.5 > v2.10.0 > v2.3.10，按数字段逐段比。
   * 返回 1 表示 a 新，-1 表示 b 新，0 相等；无法解析返回 null。
   */
  private compareVersion(a: string, b: string): number | null {
    const nums = (s: string) => (s || '').replace(/^v/i, '').split(/[.\-]/).map((x) => parseInt(x, 10));
    const na = nums(a); const nb = nums(b);
    if (!na.length || !nb.length || na.some((n) => isNaN(n)) || nb.some((n) => isNaN(n))) return null;
    for (let i = 0; i < Math.max(na.length, nb.length); i++) {
      const x = na[i] || 0; const y = nb[i] || 0;
      if (x > y) return 1;
      if (x < y) return -1;
    }
    return 0;
  }

  /**
   * 获取远端最新提交号与版本号。
   * 主通道 GitHub API：一次拿 commit，再用同一个 API 读 version.ts（raw 域名在国内常不通，
   * 所以走 api.github.com/contents 拿 base64），版本号比 commit 更直观、也不受 root 属主影响。
   * 失败退回 git ls-remote（20 秒）。
   */
  private async remoteCommit(force = false): Promise<{ commit: string; version: string; error: string; at: number }> {
    const now = Date.now();
    if (!force && this.remoteCache.at && now - this.remoteCache.at < 3 * 60 * 1000) {
      return this.remoteCache;
    }
    let commit = '';
    let version = '';
    let error = '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const headers = { 'User-Agent': 'quetaiyi-upgrade-check', Accept: 'application/vnd.github+json' };
    try {
      const res = await fetch('https://api.github.com/repos/Evan78s/Qty_ai_conter/commits/master', { headers, signal: controller.signal } as any);
      if (res.ok) {
        const data: any = await res.json();
        commit = String(data?.sha || '').slice(0, 7);
      } else {
        error = `GitHub API 返回 ${res.status}`;
      }
    } catch (e: any) {
      error = e?.name === 'AbortError' ? '连接 GitHub 超时' : '无法连接 GitHub';
    } finally {
      clearTimeout(timer);
    }
    // 用同一个 API 读远端版本号（raw.githubusercontent.com 在国内经常连不上）
    if (!error) {
      try {
        const res = await fetch('https://api.github.com/repos/Evan78s/Qty_ai_conter/contents/web/src/version.ts', { headers, signal: AbortSignal.timeout(15000) } as any);
        if (res.ok) {
          const data: any = await res.json();
          const src = Buffer.from(String(data?.content || '').replace(/\s/g, ''), 'base64').toString('utf8');
          const m = src.match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
          version = m ? m[1] : '';
        }
      } catch { /* 版本号拿不到不影响 commit 判断 */ }
    }
    if (!commit) {
      try {
        const out = execFileSync('git', ['-c', 'safe.directory=*', '-C', this.appDir, 'ls-remote', 'origin', 'refs/heads/master'], { encoding: 'utf8', timeout: 20000 });
        commit = out.trim().split(/\s+/)[0]?.slice(0, 7) || '';
        if (commit) error = '';
      } catch { /* 保留上面的错误信息 */ }
    }
    this.remoteCache = { commit, version, error, at: now };
    return this.remoteCache;
  }

  /** 状态查询：前端轮询。 */
  @Get('status')
  async status(@Query('force') force?: string) {
    const st = this.readJson();
    const local = this.currentCommit();
    const localVersion = this.currentVersion();
    const remote = await this.remoteCommit(force === '1');
    // 优先用版本号判断（直观、不受 .git 属主影响）；版本号拿不到再退回 commit 号比对
    const vc = this.compareVersion(remote.version, localVersion);
    const hasUpdate = vc !== null ? vc > 0 : (remote.commit && local ? remote.commit !== local : null);
    return {
      ok: true,
      version: localVersion,
      remoteVersion: remote.version,
      commit: st.commit || local,
      remoteCommit: remote.commit,
      checkError: remote.error,
      checkedAt: remote.at,
      hasUpdate,
      state: st.state || 'idle',        // idle | running | success | error
      stage: st.stage || '',
      message: st.message || '',
      success: st.ok !== false,
      updatedAt: st.updatedAt || 0,
      upgradeAvailable: fs.existsSync(this.upgradeBin),
    };
  }

  /** 升级日志（末尾 200 行）。 */
  @Get('log')
  async log() {
    try {
      const text = fs.readFileSync(this.logFile, 'utf8');
      const lines = text.split('\n');
      return { ok: true, log: lines.slice(-200).join('\n') };
    } catch { return { ok: true, log: '暂无升级日志' }; }
  }

  /** 触发升级（仅超管）。异步 detached，立即返回，避免重启时挂住本次请求。 */
  @Post('trigger')
  @RequirePerm('system', PERM.EDIT)
  async trigger(@Req() req: Request) {
    const user = (req as any).authUser as AuthUser;
    if (!user?.isSuper) throw new ForbiddenException('仅公司总管理员可执行系统升级');
    if (!fs.existsSync(this.upgradeBin)) {
      throw new ServiceUnavailableException('服务器未安装升级组件，请用命令行升级（见文档）');
    }
    // 写初始状态，供前端立刻进入轮询态。
    // 关键：历史遗留情况下该文件可能被 root 脚本写成 root 属主，后端（www）无权覆盖；
    // 这里必须容错，绝不能因为写状态失败就抛裸 500 阻断升级——真实拉起由 root 脚本负责，
    // 它一开始就会自行 write_status 覆盖状态。写不进去仅记录日志、继续触发。
    const init = { state: 'running', stage: '启动', message: '升级任务已启动…', ok: true, updatedAt: Math.floor(Date.now() / 1000) };
    try {
      fs.mkdirSync(path.dirname(this.statusFile), { recursive: true });
      fs.writeFileSync(this.statusFile, JSON.stringify(init), { mode: 0o644 });
    } catch (e: any) {
      console.error('[upgrade] 写初始状态失败（将继续触发升级）：', e?.message || e);
    }

    // detached + unref：父进程（后端）返回响应后不等待子进程；子进程由 init 托管
    let child;
    try {
      child = spawn('sudo', ['-n', this.upgradeBin], {
        detached: true,
        stdio: 'ignore',
        cwd: this.appDir,
      });
    } catch (e: any) {
      throw new ServiceUnavailableException(`无法启动升级组件：${e?.message || e}`);
    }
    child.on('error', (e: any) => {
      // sudo 失败时回写错误状态，让前端能感知
      try {
        const d = this.readJson();
        fs.writeFileSync(this.statusFile, JSON.stringify({ ...d, state: 'error', stage: '启动', message: `无法启动升级组件：${e?.message || '请检查 sudo 配置'}`, ok: false, updatedAt: Math.floor(Date.now() / 1000) }));
      } catch { /* ignore */ }
    });
    child.unref();

    // 审计写入失败不应导致升级触发返回 500（升级已开始，无法回滚）
    try {
      await this.audit.log('触发系统升级', 'system', { userId: user.id, ip: req.ip });
    } catch (e: any) {
      console.error('[upgrade] 审计写入失败：', e?.message || e);
    }
    return { ok: true, message: '升级已启动，请等待完成提示' };
  }
}
