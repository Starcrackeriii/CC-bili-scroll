#!/bin/sh
# awesome-bilibili-bot 容器入口脚本
# 容器内 app home 固定为 /data（由宿主机共享文件夹挂载进来），
# 默认监听 0.0.0.0:38473 供内网其他机器上的标准 MCP 客户端用 HTTP 连接
# （HTTP MCP 仍强制 Authorization: Bearer <token> 鉴权）。
set -eu

export BILI_DUTY_HOME="${BILI_DUTY_HOME:-/data}"
export BILI_MEMORY_DIR="${BILI_MEMORY_DIR:-/data/memory}"
export BILI_DAEMON_HOST="${BILI_DAEMON_HOST:-0.0.0.0}"
export BILI_DAEMON_PORT="${BILI_DAEMON_PORT:-38473}"
export BILI_DAEMON_ALLOW_REMOTE="${BILI_DAEMON_ALLOW_REMOTE:-1}"

# 以 root 启动时：根据 /data 宿主机挂载目录的属主自动切换为对应的普通用户；
# 如果目录是 root 所有（例如 Docker 自动新建的绑定目录），chown 成 node(1000:1000) 后再切换。
# 这样用户不需要手动 chown，也不需要设置 --user / compose user。
if [ "$(id -u)" = "0" ]; then
  if [ ! -d "$BILI_DUTY_HOME" ]; then
    mkdir -p "$BILI_DUTY_HOME"
    chown 1000:1000 "$BILI_DUTY_HOME" 2>/dev/null || true
  fi
  owner_uid="$(stat -c '%u' "$BILI_DUTY_HOME" 2>/dev/null || echo 1000)"
  owner_gid="$(stat -c '%g' "$BILI_DUTY_HOME" 2>/dev/null || echo 1000)"
  if [ "$owner_uid" = "0" ]; then
    chown -R 1000:1000 "$BILI_DUTY_HOME" 2>/dev/null || true
    owner_uid=1000
    owner_gid=1000
  fi
  if [ "$owner_uid" != "0" ] && command -v setpriv >/dev/null 2>&1; then
    export HOME="$BILI_DUTY_HOME"
    exec setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups "$0" "$@"
  fi
fi

mkdir -p "$BILI_DUTY_HOME" 2>/dev/null || true
if [ ! -d "$BILI_DUTY_HOME" ]; then
  echo "awesome-bilibili-bot: app home directory not found: $BILI_DUTY_HOME" >&2
  exit 1
fi
if [ ! -w "$BILI_DUTY_HOME" ]; then
  echo "awesome-bilibili-bot: app home is not writable: $BILI_DUTY_HOME (uid=$(id -u))." >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- daemon
fi

exec node /app/bin/awesome-bilibili-bot.mjs "$@"
