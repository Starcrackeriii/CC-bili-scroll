# syntax=docker/dockerfile:1
#
# awesome-bilibili-bot Docker 镜像
# - 常驻 daemon 监听 0.0.0.0:38473 的 Streamable HTTP MCP 端点（bearer 令牌鉴权）
# - app home 为 /data（宿主机共享文件夹挂载进来；统一记忆根 /data/memory，含 persona/、evidence/ 与记忆系统预留目录）
# - 与源码 node 部署功能一致：含 Node ≥22、Python 3.12 等价依赖、ffmpeg、yt-dlp、faster-whisper
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1 \
    BILI_DUTY_HOME=/data \
    BILI_MEMORY_DIR=/data/memory \
    BILI_DAEMON_HOST=0.0.0.0 \
    BILI_DAEMON_PORT=38473 \
    BILI_DAEMON_ALLOW_REMOTE=1 \
    PATH="/opt/venv/bin:$PATH"

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates tini util-linux python3 python3-venv python3-pip ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bin ./bin
COPY lib ./lib
COPY server ./server
COPY prompts ./prompts
COPY vendor ./vendor
COPY webui ./webui
COPY selfcheck.mjs CHANGELOG.md CONTRIBUTORS.md NOTICE.md LICENSE README.md ./

# Python 主依赖 + 本地转写/视频打包依赖（faster-whisper / yt-dlp / av<17）
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/venv/bin/pip install --no-cache-dir -r vendor/bilibili-mcp/requirements.txt \
 && /opt/venv/bin/pip install --no-cache-dir faster-whisper yt-dlp 'av>=12,<17'

COPY docker/entrypoint.sh /usr/local/bin/awesome-bilibili-bot-entrypoint
RUN chmod +x /usr/local/bin/awesome-bilibili-bot-entrypoint \
 && mkdir -p /data \
 && chown node:node /data

VOLUME ["/data"]
EXPOSE 38473
# 入口脚本启动时根据 /data 宿主机挂载目录的属主自动切换为非 root 用户（无需手动 chown/--user）
# 最终 daemon 进程始终以普通用户运行，不长期以 root 运行。

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const net=require('net');const s=net.connect(Number(process.env.BILI_DAEMON_PORT||38473),'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1))"

ENTRYPOINT ["tini", "--", "/usr/local/bin/awesome-bilibili-bot-entrypoint"]
CMD ["daemon"]
