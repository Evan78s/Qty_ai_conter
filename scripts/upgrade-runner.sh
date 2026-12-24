#!/usr/bin/env bash
# 鵲太醫 AI 运营工作台（连锁店版）· 后台一键升级执行器
# 由 web-deploy.sh 安装并以 sudo 白名单授权，只能由后端以 root 身份触发。
# 流程：git pull → 构建前端 → 构建后端 → 发布前端 → 重启后端；全程写状态文件供前端轮询。
#
# 用法（仅后端内部调用）：sudo /usr/local/bin/qty-upgrade
# 状态：api/data/upgrade-status.json   日志：api/data/upgrade.log
set -uo pipefail

# 参数从 root 专属配置文件读取（sudo 会清理环境变量，不依赖 env 传递）
UPGRADE_ENV="${QTY_UPGRADE_ENV:-/etc/qty-upgrade.env}"
if [ -f "$UPGRADE_ENV" ]; then
  # shellcheck disable=SC1090
  source "$UPGRADE_ENV"
fi
APP_DIR="${QTY_APP_DIR:-/www/wwwroot/quetaiyiai-src}"
WEB_ROOT="${QTY_WEB_ROOT:-/www/wwwroot/quetaiyiai}"
API_PORT="${QTY_API_PORT:-3000}"
SERVICE="${QTY_SERVICE:-qty-api}"
RUN_USER="${QTY_RUN_USER:-www}"
DATA_DIR="$APP_DIR/api/data"
STATUS_FILE="$DATA_DIR/upgrade-status.json"
LOG_FILE="$DATA_DIR/upgrade.log"
LOCK_FILE="/tmp/qty-upgrade.lock"

mkdir -p "$DATA_DIR"

# 状态写入：json 单行，原子替换。参数：state stage message ok
write_status() {
  local state="$1" stage="$2" message="$3" ok="${4:-true}"
  python3 - "$STATUS_FILE" "$state" "$stage" "$message" "$ok" <<'PY'
import json, sys, time, os
path, state, stage, message, ok = sys.argv[1:6]
try:
    with open(path, encoding='utf-8') as f: d = json.load(f)
except Exception:
    d = {}
d.update(state=state, stage=stage, message=message, ok=(ok == 'true'),
         updatedAt=int(time.time()), pid=os.getpid())
tmp = path + '.tmp'
with open(tmp, 'w', encoding='utf-8') as f: json.dump(d, f, ensure_ascii=False)
os.replace(tmp, path)
PY
  # 状态文件由 root 脚本写入，但下次是后端进程（www）来写初始状态；
  # 不把属主改回去，第二次点升级就会 EACCES。
  chown "$RUN_USER":"$RUN_USER" "$STATUS_FILE" 2>/dev/null || true
}

log() {
  echo "[$(date '+%F %T')] $*" >> "$LOG_FILE"
  chown "$RUN_USER":"$RUN_USER" "$LOG_FILE" 2>/dev/null || true
}

# 并发保护：flock -n 拿不到锁就直接退出（前端会看到已在升级中）
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "已有升级任务在运行，本次忽略" >> "$LOG_FILE"
  exit 0
fi

: > "$LOG_FILE"
log "===== 开始升级 ====="
write_status running "准备中" "正在检查更新…"
cd "$APP_DIR" || { write_status error "准备" "源码目录不存在：$APP_DIR" false; exit 1; }
# 升级脚本以 root 运行，而源码目录属主是 www；高版本 Git 会因 dubious ownership 拒绝 pull。
git config --global --add safe.directory "$APP_DIR" >/dev/null 2>&1 || true

# 1. 拉取最新代码
log "git pull --ff-only"
write_status running "拉取代码" "正在拉取最新代码…"
if ! git pull --ff-only >>"$LOG_FILE" 2>&1; then
  log "git pull 失败"
  write_status error "拉取代码" "拉取失败，可能有本地改动冲突，请在服务器手动处理" false
  exit 1
fi
COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
log "当前提交：$COMMIT"
# root 拉取后 .git 属主可能变 root，后端 www 用户再次执行 git 会被 dubious ownership 拒绝。
chown -R "$RUN_USER":"$RUN_USER" "$APP_DIR/.git" 2>/dev/null || true

# 升级器自我更新：git pull 可能带来 upgrade-runner.sh 的修复，
# 但 /usr/local/bin/qty-upgrade 是部署时复制的旧快照，不会自动更新，旧 bug 会永久残留。
# 用「写临时文件 + 原子 mv」替换，避免覆盖正在执行的脚本；sudoers 白名单按路径授权，路径不变即生效。
UPGRADE_BIN="${QTY_UPGRADE_BIN:-/usr/local/bin/qty-upgrade}"
SELF_SRC="$APP_DIR/scripts/upgrade-runner.sh"
if [ -f "$SELF_SRC" ] && [ -f "$UPGRADE_BIN" ] && ! cmp -s "$SELF_SRC" "$UPGRADE_BIN"; then
  if cp "$SELF_SRC" "${UPGRADE_BIN}.new" 2>/dev/null; then
    chown root:root "${UPGRADE_BIN}.new" 2>/dev/null || true
    chmod 750 "${UPGRADE_BIN}.new" 2>/dev/null || true
    if mv -f "${UPGRADE_BIN}.new" "$UPGRADE_BIN" 2>/dev/null; then
      log "升级器已自我更新（新脚本将在下次升级生效）"
    else
      rm -f "${UPGRADE_BIN}.new" 2>/dev/null || true
      log "警告：升级器自我更新失败，本次仍用旧脚本"
    fi
  fi
fi

# 2. 构建前端
log "构建前端"
write_status running "构建前端" "正在构建前端（约 30 秒）…"
if ! (cd "$APP_DIR/web" && npm ci --no-audit --no-fund && npm run build) >>"$LOG_FILE" 2>&1; then
  write_status error "构建前端" "前端构建失败，请查看升级日志" false
  exit 1
fi

# 3. 构建后端
log "构建后端"
write_status running "构建后端" "正在构建后端…"
if ! (cd "$APP_DIR/api" && npm ci --no-audit --no-fund && npm run build) >>"$LOG_FILE" 2>&1; then
  write_status error "构建后端" "后端构建失败，请查看升级日志" false
  exit 1
fi

# 4. 发布前端
log "发布前端到 $WEB_ROOT"
write_status running "发布前端" "正在发布前端文件…"
mkdir -p "$WEB_ROOT"
if ! cp -r "$APP_DIR/web/dist/." "$WEB_ROOT/" >>"$LOG_FILE" 2>&1; then
  write_status error "发布前端" "前端发布失败，请查看升级日志" false
  exit 1
fi
# 清掉旧版本残留的带哈希静态资源：历史发布是 cp -r 覆盖、不删旧文件，
# 旧 chunk 会一直留在 WEB_ROOT 并被 PWA「缓存优先」命中，浏览器升级后仍加载旧 JS，
# 表现就是「修好了但还是老样子」。只删新构建里没有的条目，且放在 cp 成功之后，
# 前端发布失败时不会把站点清空。
python3 - "$APP_DIR/web/dist/assets" "$WEB_ROOT/assets" <<'PY'
import os, sys, shutil
src, dst = sys.argv[1], sys.argv[2]
keep = set(os.listdir(src)) if os.path.isdir(src) else set()
if os.path.isdir(dst):
    for name in os.listdir(dst):
        if name in keep:
            continue
        path = os.path.join(dst, name)
        try:
            shutil.rmtree(path) if os.path.isdir(path) else os.remove(path)
        except OSError:
            pass
PY
# SW 壳版本随每次升级变化：只改发布产物，不动源码。
# 旧版 sw.js 内容常年不变（VERSION='v3'），浏览器即使 reg.update() 也拿不到"新的" SW，
# 旧 SW 继续按缓存优先返回旧 assets；而本脚本刚把服务器上旧哈希文件删掉，
# 于是表现为「一键升级后新标签页不出现、懒加载页面 404 打不开」。
# 注入 commit 后：sw.js 每次升级必然变化 → 浏览器装新 SW → activate 清掉旧缓存
# → controllerchange 触发 index.html 里的自动 reload → 拿到新 HTML/新 JS，无需用户手动清缓存。
SW_VER="v${COMMIT}"
if [ -f "$WEB_ROOT/sw.js" ]; then
  if sed -i "s/const VERSION = '[^']*';/const VERSION = '${SW_VER}';/" "$WEB_ROOT/sw.js"; then
    log "Service Worker 壳版本已注入：${SW_VER}"
  else
    log "警告：Service Worker 壳版本注入失败，升级后可能需要手动强刷一次"
  fi
fi
# 版本文件：index.html 内联脚本比对 commit 变化即可清缓存 + 注销旧 SW，
# 不依赖任何 JS chunk（旧 chunk 被缓存时，主 JS 里的自愈逻辑根本跑不起来）。
python3 - "$WEB_ROOT/version.json" "$COMMIT" <<'PY'
import json, sys, time
path, commit = sys.argv[1], sys.argv[2]
with open(path, 'w', encoding='utf-8') as f:
    json.dump({'commit': commit, 'at': int(time.time() * 1000)}, f, ensure_ascii=False)
PY
log "已写入前端版本文件 version.json：${COMMIT}"
chown -R "$RUN_USER":"$RUN_USER" "$WEB_ROOT" 2>/dev/null || true

# 5. 重启后端（最后一步，重启会让本次 HTTP 连接断开，前端靠轮询感知完成）
log "重启后端服务 $SERVICE（端口 $API_PORT）"
write_status running "重启服务" "正在重启服务，即将完成…"
systemctl restart "$SERVICE" >>"$LOG_FILE" 2>&1 || {
  write_status error "重启服务" "服务重启失败，请查看升级日志" false
  exit 1
}

sleep 2
write_status success "完成" "升级完成，请刷新页面" true
# ok=true 额外写 commit，供前端展示
# 关键：这段 python 以 root 运行，os.replace 会让状态文件属主变成 root。
# 若不 chown 回运行用户，后端（www）下次写初始状态会 EACCES，
# 前端表现就是「点一键升级 → Internal server error」。这就是该 500 的根因。
python3 - "$STATUS_FILE" "$COMMIT" "$RUN_USER" <<'PY'
import json, sys, os, pwd, grp
path, commit, run_user = sys.argv[1:4]
try:
    d = json.load(open(path, encoding='utf-8'))
except Exception:
    d = {}
d['commit'] = commit
tmp = path + '.tmp'
with open(tmp, 'w', encoding='utf-8') as f: json.dump(d, f, ensure_ascii=False)
os.replace(tmp, path)
try:
    u = pwd.getpwnam(run_user)
    os.chown(path, u.pw_uid, u.pw_gid)
except Exception:
    pass
PY
# 兜底：确保下次后端可写（write_status 内已 chown，此处覆盖 commit 写入后的属主）
chown "$RUN_USER":"$RUN_USER" "$STATUS_FILE" 2>/dev/null || true
log "===== 升级完成：$COMMIT ====="
exit 0
