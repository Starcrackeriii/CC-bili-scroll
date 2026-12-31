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

mkdir -p "$BILI_DUTY_HOME" 2>/dev/null || true
if [ ! -d "$BILI_DUTY_HOME" ]; then
  echo "awesome-bilibili-bot: app home directory not found: $BILI_DUTY_HOME" >&2
  exit 1
fi
if [ ! -w "$BILI_DUTY_HOME" ]; then
  echo "awesome-bilibili-bot: app home is not writable: $BILI_DUTY_HOME (uid=$(id -u))." >&2
  echo "Fix host folder ownership, or run with: --user \"\$(id -u):\$(id -g)\"" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- daemon
fi

exec node /app/bin/awesome-bilibili-bot.mjs "$@"
