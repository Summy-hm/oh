#!/usr/bin/env bash
# GameHub Termux + Cloudflare 临时公网同步 Hub 一键启动脚本。
# 数据持久化在 ~/gamehub-data；代码在 ~/gamehub-hub。
# 不内置、不打印、不上传 GitHub Token；同步令牌只保存在本机数据目录。
set -euo pipefail

CODE_DIR="$HOME/gamehub-hub"
DATA_DIR="$HOME/gamehub-data"
BIN_DIR="$HOME/.local/bin"
NODE_LOG="$HOME/gamehub-hub.log"
CF_LOG="$HOME/gamehub-cloudflared.log"
NODE_PID="$HOME/gamehub-hub.pid"
CF_PID="$HOME/gamehub-cloudflared.pid"
PORT="${GAMEHUB_HUB_PORT:-3000}"

mkdir -p "$DATA_DIR" "$BIN_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null || true

echo "[1/6] 安装 Termux 依赖..."
(yes || true) | pkg update -y >/dev/null 2>&1 || true
(yes || true) | pkg install -y nodejs git curl openssl qrencode >/dev/null 2>&1 || true
command -v node >/dev/null 2>&1 || { echo "Node.js 安装失败，请检查 Termux pkg 源"; exit 1; }

# 个别 Termux 镜像 DNS 异常时兜底；失败不影响已可用环境。
if [ ! -s "$PREFIX/etc/resolv.conf" ]; then
  echo 'nameserver 223.5.5.5' > "$PREFIX/etc/resolv.conf" 2>/dev/null || true
fi

echo "[2/6] 获取/更新 GameHub 服务端..."
if [ -d "$CODE_DIR/.git" ]; then
  git -C "$CODE_DIR" fetch --depth 1 origin main >/dev/null 2>&1 || true
  git -C "$CODE_DIR" reset --hard origin/main >/dev/null 2>&1 || true
else
  rm -rf "$CODE_DIR"
  git clone --depth 1 -b main https://gitee.com/tot130/oh.git "$CODE_DIR" 2>/dev/null || \
    git clone --depth 1 -b main https://github.com/Summy-hm/oh.git "$CODE_DIR"
fi

cd "$CODE_DIR"

TOKEN_FILE="$DATA_DIR/sync-token"
if [ ! -s "$TOKEN_FILE" ]; then
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 > "$TOKEN_FILE"
  else
    node -e "require('fs').writeFileSync(process.argv[1], require('crypto').randomBytes(32).toString('hex'), {mode:0o600})" "$TOKEN_FILE"
  fi
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
fi
SYNC_TOKEN="$(tr -d '[:space:]' < "$TOKEN_FILE")"

stop_pid() {
  local pid_file="$1"
  if [ -f "$pid_file" ]; then
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      sleep 1
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$pid_file"
  fi
}

echo "[3/6] 启动 Cloudflare 临时隧道..."
stop_pid "$CF_PID"
: > "$CF_LOG"

ARCH="$(uname -m)"
case "$ARCH" in
  aarch64|arm64) CF_ASSET="cloudflared-linux-arm64" ;;
  armv7l|armv6l|arm) CF_ASSET="cloudflared-linux-arm" ;;
  x86_64|amd64) CF_ASSET="cloudflared-linux-amd64" ;;
  *) echo "不支持的 CPU 架构：$ARCH"; exit 1 ;;
esac

CF_BIN="$BIN_DIR/cloudflared"
if ! command -v cloudflared >/dev/null 2>&1 && [ ! -x "$CF_BIN" ]; then
  echo "下载 $CF_ASSET ..."
  curl -fL --retry 3 -o "$CF_BIN" \
    "https://github.com/cloudflare/cloudflared/releases/latest/download/$CF_ASSET"
  chmod +x "$CF_BIN"
fi
if command -v cloudflared >/dev/null 2>&1; then
  CF_CMD="cloudflared"
else
  CF_CMD="$CF_BIN"
fi

nohup "$CF_CMD" tunnel --url "http://127.0.0.1:$PORT" \
  --metrics "127.0.0.1:36565" --no-autoupdate \
  > "$CF_LOG" 2>&1 &
echo $! > "$CF_PID"

PUBLIC_URL=""
for _ in $(seq 1 40); do
  PUBLIC_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$CF_LOG" | head -1 || true)"
  [ -n "$PUBLIC_URL" ] && break
  sleep 1
done

if [ -z "$PUBLIC_URL" ]; then
  echo "Cloudflare 隧道启动失败，最后日志："
  tail -n 40 "$CF_LOG" || true
  exit 1
fi
PUBLIC_URL="${PUBLIC_URL%/}"

echo "[4/6] 启动 GameHub Hub（数据目录：$DATA_DIR）..."
stop_pid "$NODE_PID"
: > "$NODE_LOG"

nohup env \
  DATA_DIR="$DATA_DIR" \
  PORT="$PORT" \
  PUBLIC_BASE_URL="$PUBLIC_URL" \
  GAMEHUB_PUBLIC_URL="$PUBLIC_URL" \
  GAMEHUB_SYNC_ENABLED=1 \
  GAMEHUB_SYNC_URL="http://127.0.0.1:$PORT" \
  GAMEHUB_SYNC_TOKEN="$SYNC_TOKEN" \
  node server.js >> "$NODE_LOG" 2>&1 &
echo $! > "$NODE_PID"

LOCAL_OK=0
for _ in $(seq 1 30); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true)"
  if [ "$CODE" != "000" ]; then LOCAL_OK=1; break; fi
  sleep 1
done

if [ "$LOCAL_OK" != "1" ]; then
  echo "GameHub 启动失败，最后日志："
  tail -n 60 "$NODE_LOG" || true
  exit 1
fi

# Termux 前台/后台保活；失败不影响已启动进程。
termux-wake-lock 2>/dev/null || true

PAIR_PAYLOAD="$(node -e 'console.log(encodeURIComponent(JSON.stringify({v:1,u:process.argv[1],t:process.argv[2]})))' "$PUBLIC_URL" "$SYNC_TOKEN")"
PAIR_URL="http://127.0.0.1:$PORT/#gh-pair=$PAIR_PAYLOAD"

echo
echo "================ GameHub 同步 Hub 已启动 ================"
echo "公网地址：$PUBLIC_URL"
echo "本机地址：http://127.0.0.1:$PORT"
echo "数据目录：$DATA_DIR"
echo "服务日志：$NODE_LOG"
echo "隧道日志：$CF_LOG"
echo
echo "配对载荷（下一版 APK/EXE 扫码/自动发现使用；当前不要发到公开群）："
echo "$PAIR_URL"
if command -v qrencode >/dev/null 2>&1; then
  echo
  qrencode -t ANSIUTF8 "$PAIR_URL" || true
fi
echo "========================================================"
echo
echo "Termux 被系统杀掉后，重新运行本脚本即可；临时域名可能变化。"
