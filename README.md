<div align="center">

<h1>awesome-bilibili-bot</h1>

<p><strong>你的专属刷 B 站机器人：看视频 · 写日报 · 评论/私信 · UP 查询关注 · 视频打包下载 · 本地分层记忆 · WebUI 管理面板。</strong></p>

<p>本项目脱胎于 <a href="https://github.com/c1overzz/dsh-bili-scroll">c1overzz/dsh-bili-scroll</a>（原 DSH 插件「刷B站」），<strong>不再依赖 DSH 生态</strong>：独立 MCP 服务 + 常驻 daemon，可部署于 Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH 等任意 Agent，Linux / Windows 通用，并带来通用适配、多项改进与功能增强。</p>

<p>
  <a href="https://github.com/Starcrackeriii/awesome-bilibili-bot/releases"><img alt="version" src="https://img.shields.io/badge/version-2.5.0-D94E28?style=flat-square"></a>
  <a href="package.json"><img alt="Node.js >= 22" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022-43853D?style=flat-square&logo=node.js&logoColor=white"></a>
  <a href="vendor/bilibili-mcp/requirements.txt"><img alt="Python 3.10+" src="https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white"></a>
  <a href="docs/mcp-clients.md"><img alt="MCP stdio + HTTP" src="https://img.shields.io/badge/MCP-stdio%20%2B%20HTTP-111214?style=flat-square"></a>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/License-MIT-blue?style=flat-square"></a>
  <a href="https://github.com/Starcrackeriii/awesome-bilibili-bot/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/Starcrackeriii/awesome-bilibili-bot?style=flat-square&color=D94E28"></a>
</p>

<p>
  <a href="#features">功能总览</a> ·
  <a href="#install">安装部署</a> ·
  <a href="#docker">Docker 部署</a> ·
  <a href="#config">配置</a> ·
  <a href="#safety">安全边界</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#docs">文档与社区</a>
</p>

</div>

---

<a id="features"></a>
## 功能总览

下表汇总项目功能，并在说明中用 **继承 / 改进 / 新增** 简短标注相对原项目的变化：

| 模块 | 功能说明 |
|---|---|
| **视频来源与搜索** | 关键词搜索、首页推荐流、关注 UP 近期投稿；搜索排序、翻页与每轮细看条数可配置。**（继承）** |
| **视频筛选与选题** | 相对原项目重点改进：设置播放量硬底线、自动过滤软广/卖课内容，读字幕/评论/弹幕后再做二次判断；按播放量、时效、时长与互动综合打分排序；关注 UP 视频优先；选题方向作为日报、评论、私信的硬边界。**（改进）** |
| **UP 主查询 / 关注** | 按 UID 或自然语言查询 UP 主，默认返回按播放量与时效综合排序的候选视频；支持关注/取关 UP（写操作）；同时提供给 MCP 与内部 Agent 使用。**（新增）** |
| **一键三连** | 给指定 BV 视频点赞 + 投币 + 收藏到默认收藏夹；仅手动显式调用，不参与自动值班轮。**（新增）** |
| **内容阅读（字幕 / 评论 / 弹幕 / 封面 / 画面帧）** | 读取 B站字幕原文、热门评论、弹幕、封面与故事板画面帧；模型支持图片时可直接查看图片内容。**（改进）** |
| **本地音频转写（ASR）** | faster-whisper 本地转写，任务非阻塞、可轮询、可跨轮或重启后取回。**（改进）** |
| **视频打包下载（video-pack）** | 把视频下载成标准 video-pack：原视频、原音轨、每 2 秒画面帧、总览图、本地转写、B站字幕、时间线、元数据与说明文档；画面、音频、文本按时间轴对齐，便于 AI 直接读懂视频。**（新增）** |
| **长期记忆系统** | 统一本地分层记忆（主人 / 知识 / 技能 / 人格 / 情景事件）；记忆默认自动更新生效并自动归档同主题矛盾旧记忆；值班与私信自动注入相关记忆，支持从主人私信明确偏好学习主人记忆；支持本地整合、模型反思、规则评测、快照 / 回滚 / 导出。**（新增）** |
| **自动刷与峰谷调度** | 按工作日中午 / 夜间谷时与周末全天调度；每日配额、失败重试、延迟任务落盘恢复、单实例锁与手动轮。**（改进）** |
| **日报与归档** | 每日 Markdown 日报（完整 / 薄版 / 关闭）、判重表与月归档；统一为图文时间轴卡片：每个视频自动配封面与 6 张画面帧并附字幕概括；WebUI 每个视频独立展示左大图、右媒体列表与正文；私信自动为每个视频补发封面图；画面帧只用于日报与前端展示，不进记忆、不随私信发送。**（改进）** |
| **评论与安全闸门** | 公开评论默认关闭；每轮 / 每日额度、幂等去重、语感闸门、发出后约 90 秒复核。**（改进）** |
| **私信与主人聊天** | 仅响应账号主人；每日配额 / 去重；保留最近 20 条上下文；支持文字私信与封面图片私信；值班轮按日报自动补发封面，私信回复轮可只读查询、推荐配图、查询/关注 UP；主人明确表达长期偏好时可写入主人记忆；写操作仅限固定收件人发送/发图及主人明确要求时关注/取关；人设支持显式配置。**（改进）** |
| **收藏** | 收藏夹列表、按配置自动收藏当日视频。**（继承）** |
| **内置 Agent Core + 兼容 Provider** | 不借用 DSH 或客户端的会话与凭据；支持任意 OpenAI 兼容模型与图片能力；API key 只从环境变量 / `.env` 读取，不写入配置、日志或仓库。**（新增）** |
| **独立常驻 daemon + MCP 服务** | 自带调度器、私信监听、内置 Agent Core、状态与任务存储；提供 53 个 MCP 工具与分组工具路由（发现、描述、统一调用编排）；支持 stdio 桥接与 HTTP MCP（令牌鉴权）。**（新增）** |
| **WebUI 管理面板** | 账号密码登录（独立登录页）；查看状态与自检、手动刷一轮并实时显示进度、任务列表与取消、配置表单编辑、按视频左右图文卡片浏览日报与媒体时间轴、只读分组记忆浏览、扫码登录二维码。**（新增）** |
| **脱离 DSH 生态的通用 Agent 接入** | 从 DSH 插件重构为独立 MCP 服务，不绑定 DSH 会话或模型；Claude Code、Codex、OpenCode、Pi Agent、WorkBuddy、DSH 等标准 MCP 客户端通过统一桥接接入；客户端断开不影响后台调度。**（新增）** |
| **Docker 部署 + 内网 HTTP MCP** | 提供镜像与 compose 部署，宿主机共享文件夹持久化凭证与数据；显式开启后支持内网 HTTP MCP（令牌鉴权）；源码部署默认只监听回环。**（新增）** |
| **平台部署与常驻服务文档** | Linux / Windows 源码部署与 Docker 部署；提供 systemd 用户服务、Windows 任务计划程序指南；运行要求 Node.js ≥ 22 + Python 3.10+。**（新增）** |
| **Token 统计与缓存洞察** | 每轮记录输入 / 输出 / 合计 token，区分缓存命中与未命中；写入日报、私信与状态账本。**（新增）** |
| **配置、诊断与迁移** | 配置读写 / 校验、只读就绪探针、自检、脱敏诊断、Provider 检查、旧 DSH 数据非破坏迁移；每轮最小权限窄口工具。**（改进）** |
| **安全与隐私** | daemon 默认只监听回环并使用令牌鉴权（内网 HTTP 需显式开启）；密钥只从环境变量 / `.env` 读取；日志 / 诊断统一脱敏；最小权限 Agent。**（改进）** |
| **原项目基础能力** | 内置 MIT 的 B站 MCP 客户端与日报 / 判重 / 归档、评论与私信业务规则、峰谷调度、评论复核、旧 DSH 数据迁移思路；已融合 upstream v2.5.4 适用于独立版的修复与回归测试。**（继承）** |

<a id="install"></a>
## 安装部署

<a id="docker"></a>
### 1. Docker 部署（推荐 · 内网 HTTP MCP）

```yaml
services:
  awesome-bilibili-bot:
    build: .                                  # 从当前仓库构建镜像
    image: awesome-bilibili-bot:latest
    container_name: awesome-bilibili-bot
    restart: unless-stopped
    ports:
      - "${BILI_DAEMON_PORT:-38473}:38473"    # HTTP MCP / WebUI 端口，内网其他机器连接用
    volumes:
      - ./data:/data                          # 宿主机共享目录：登录凭证、config.json、memory/ 记忆与任务、令牌、模型缓存
    environment:
      BILI_DUTY_HOME: /data
      BILI_MEMORY_DIR: /data/memory
      BILI_DAEMON_HOST: 0.0.0.0
      BILI_DAEMON_PORT: 38473
      BILI_DAEMON_ALLOW_REMOTE: "1"           # Docker 需要非回环监听；HTTP MCP 仍强制 bearer 鉴权
      BILI_AGENT_API_KEY: ${BILI_AGENT_API_KEY:-}            # Provider API key（写在仓库根 .env 或这里）
      BILI_PROVIDER_BASE_URL: ${BILI_PROVIDER_BASE_URL:-}    # Provider base URL
      BILI_PROVIDER_MODEL: ${BILI_PROVIDER_MODEL:-}          # Provider 模型名
      BILI_PROVIDER_SUPPORTS_IMAGES: ${BILI_PROVIDER_SUPPORTS_IMAGES:-false}
      BILI_WEBUI_USERNAME: ${BILI_WEBUI_USERNAME:-}          # 可选：WebUI 登录账号（留空默认 admin）
      BILI_WEBUI_PASSWORD: ${BILI_WEBUI_PASSWORD:-}          # 可选：WebUI 登录密码（留空默认 1234）
      BILI_LOCAL_TOKEN: ${BILI_LOCAL_TOKEN:-}                # 可选：自定义 MCP bearer 令牌（留空则首次启动自动生成到 ./data/secrets/local-token）
```

把 Provider 配置写进仓库根 `.env` 后执行：

```bash
docker compose up -d --build
```

> `./data` 目录属主不是 uid 1000 时，先执行 `chown -R 1000:1000 ./data`，或在 compose 服务里加 `user: "${UID}:${GID}"`。

#### 在内网其他机器上注册 HTTP MCP

端点：`http://<docker 宿主机 IP>:38473/mcp`；请求头 `Authorization: Bearer <token>`（令牌默认在 `./data/secrets/local-token`，或在 `.env` 用 `BILI_LOCAL_TOKEN` 自定义）。

Claude Code 示例：

```bash
claude mcp add --transport http awesome-bilibili-bot \
  http://<docker-host-ip>:38473/mcp \
  --header "Authorization: Bearer <token>"
```

通用 JSON 配置（字段名因客户端而异）：

```json
{
  "mcpServers": {
    "awesome-bilibili-bot": {
      "type": "http",
      "url": "http://<docker-host-ip>:38473/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

仍只支持 stdio 的客户端可在容器内走桥接：`command: docker`、`args: ["exec","-i","awesome-bilibili-bot","node","/app/bin/awesome-bilibili-bot.mjs","mcp-stdio"]`。

#### 首次登录（WebUI）

打开 `http://<docker 宿主机 IP>:38473/ui` 登录管理面板（默认 `admin` / `1234`）→ 顶部「扫码登录」→「获取二维码」→ 用手机 B站 App 扫码并确认；图文步骤见「[首次登录图文示例](#install-login-demo)」。已有 `bili_credential.json` 可直接放进 `./data`；人设/记忆等文件也都在 `./data/memory/`，容器升级不丢。

#### 安全提示

- 默认明文 HTTP，仅建议在可信内网使用；跨网段 / 公网请置于 TLS 反向代理之后（反代需透传 `Authorization` 头），不要把 `38473` 直接暴露到公网。
- 令牌泄露后删除共享目录的 `secrets/local-token`（若使用 `BILI_LOCAL_TOKEN` 则改掉该环境变量）并重启容器即可轮换。
- WebUI 默认密码为 `1234`，内网暴露前请通过 `BILI_WEBUI_USERNAME` / `BILI_WEBUI_PASSWORD` 修改；镜像不包含任何凭证或 Provider key。

<a id="install-source-mode"></a>
### 2. 源码 node 部署（同机 Agent + stdio 桥接）

与 Docker 部署使用同一套代码和功能，适合与 Agent 同机运行、通过 stdio 桥接接入。

**环境要求**：Node.js ≥ 22、Python 3.10+（推荐 3.12，可用 `uv` 或 `python3 -m venv`）、Linux / Windows；常驻服务配置见 [service-linux.md](docs/service-linux.md) / [service-windows.md](docs/service-windows.md)。

<a id="install-python"></a>
**最短路径（5 步）：**

```bash
# 1. 获取代码与 Node 依赖
git clone https://github.com/Starcrackeriii/awesome-bilibili-bot.git
cd awesome-bilibili-bot
npm install

# 2. 创建 Python 虚拟环境并安装 B站后端依赖（推荐 uv；没有 uv 可用 python3 -m venv）
uv venv --seed --python 3.12 ./.venv
uv pip install --python ./.venv/bin/python -r vendor/bilibili-mcp/requirements.txt

# 3. 配置：config.json 的 pythonPath 指向上面的 venv Python 绝对路径；
#    在项目根 .env 写入 Provider 配置（BILI_AGENT_API_KEY / providerBaseUrl / providerModel）

# 4. 启动常驻 daemon
node bin/awesome-bilibili-bot.mjs daemon

# 5. 注册 MCP 客户端（Claude Code 示例）
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- \
  node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio
```

- **配置与 Provider**：更多配置项见下方「[配置与 app home](#config)」；Provider API key 只从环境变量或项目根 `.env` 读取，不写入 `config.json`；未配置 Provider 时 daemon 仍可启动，只读 MCP 工具可用，自动任务/私信会明确跳过。
- <a id="install-daemon"></a>**启动与 WebUI**：启动后默认监听 `http://127.0.0.1:38473/mcp`，同时提供 WebUI `http://127.0.0.1:38473/ui`（账号密码登录，默认 `admin` / `1234`，可用 `BILI_WEBUI_USERNAME` / `BILI_WEBUI_PASSWORD` 覆盖）。
- <a id="install-mcp-client"></a>**注册 MCP 客户端**：通用入口为 `awesome-bilibili-bot mcp-stdio`；Claude Code / Codex / DSH / OpenCode / Pi Agent / WorkBuddy 示例与 Windows 路径说明见 [docs/mcp-clients.md](docs/mcp-clients.md)。
- <a id="install-login"></a>**首次登录（推荐 WebUI）**：启动 daemon 后打开 `http://127.0.0.1:38473/ui` 登录管理面板 → 顶部「扫码登录」→ 点击「获取二维码」→ 用手机 B站 App 扫码并确认；登录成功后凭证写入 app home 的 `bili_credential.json`。也支持 MCP `bili_login_start` / `bili_login_poll` 扫码登录。
- <a id="install-asr"></a>**可选依赖**：本地转写 / video-pack 需另在 venv 安装 `faster-whisper`、`yt-dlp`、`av>=12,<17` 并安装 `ffmpeg`；未安装时其余功能不受影响。
- **自检**：用 `bili_check` / `bili_selfcheck` 或 WebUI 自检；也可运行 `node selfcheck.mjs` 做独立包预检。

<a id="install-login-demo"></a>
#### 首次登录图文示例（WebUI，推荐）

首次使用只需要在 WebUI 里完成一次 B站扫码登录（以下截图为当前服务演示，**二维码、登录跳转链接和账号信息均已打马赛克**，没有真实登录）：

1. 打开 WebUI（源码部署 `http://127.0.0.1:38473/ui`，Docker 为 `http://<宿主机IP>:38473/ui`），用管理员账号登录管理面板（默认 `admin` / `1234`）：

   <img src="docs/images/webui-first-login-1.png" alt="WebUI 登录页" width="420">

2. 登录后点击顶部「扫码登录」，再点击「获取二维码」：

   <img src="docs/images/webui-first-login-2.png" alt="扫码登录入口" width="820">

3. 页面会显示二维码和兜底登录链接；用手机 B站 App 扫码，在手机上点击确认（建议选「记住我 / 长期」）。状态会从「等待扫码…」变为「已扫码，请在手机上确认…」→「登录成功，凭证已保存」：

   <img src="docs/images/webui-first-login-3.png" alt="获取二维码（演示，已打马赛克）" width="820">

4. 看到登录成功后，WebUI「扫码登录」页的「当前登录账号」会刷新为已登录 B站账号；之后自动任务、评论、私信都可以直接使用，无需再次扫码（除非凭证过期）。

## 配置与 app home

配置保存在 `<appHome>/config.json`（原子写入；未知字段与密钥类字段会被丢弃）。常用字段：

- 日常/调度：`keywords`、`excludeWords`、`perDay`（每日最多挑几条，默认 5）、`peakValley`（峰谷自动刷总开关，默认 `false`）、`noon`、`night`、`manualMax`、`manualCooldownMin`、`searchSort`、`searchPages`、`fetchPerRound`、`reportLevel`（`full`/`brief`/`off`）、`runTimeoutMinutes`、`agentMaxTurns`（内置 Agent 循环最大轮数，默认 40，范围 1–200）、`agentMaxToolCalls`（内置 Agent 单轮最多工具调用次数，默认 80，范围 0–2000）
- 人设：`personaPrompt`（直接文本）、`personaSource`（显式指定的单个文件或目录；目录只读其中的 `AGENTS.md`，截断后注入；不会暴露成模型文件工具）
- 互动/投递：`autoComment`（默认 `false`）、`mentionName`（默认空）、`commentPerRound`、`commentLength`、`replyToComments`（默认 `false`）、`replyPerRound`、`dmMode`（`off` / `only` / `both`，默认 `only`）、`dmUid`、`dmOwnerUid`、`dmWatch`、`dmWatchMinutes`、`dmReplyPerDay`、`favFolderId`
- 转写：`transcribe`（默认 `false`）、`asrModel`
- 记忆系统：`memoryEnabled`（默认 `false`，开启值班/私信记忆注入与情景事件捕获）、`memoryBudgetTokens`（记忆注入预算，默认 1500，范围 200–8000）、`memoryReflectEnabled`（默认 `true`，开启模型反思提取长期记忆；Provider 未配置时自动跳过）
- 运行时/Provider：`pythonPath`、`providerBaseUrl`、`providerModel`、`providerSupportsImages`（模型支持图片输入时设为 `true`，封面/画面帧会附给值班模型，例如 `deepseek-flash`）、`allowInsecureLocalProvider`

读取/更新配置请用 MCP `bili_config_get` / `bili_config_update`（只接受默认配置里的文档化字段；
`apiKey`、`token`、`BILI_AGENT_API_KEY` 等密钥字段一律拒绝）。更新时字段必须包在 `patch` 里：

```json
{ "patch": { "perDay": 6, "providerSupportsImages": true } }
```

app home（默认位置见「[手动安装 Python 依赖](#install-python)」）里主要包括：

```text
<appHome>/
  config.json                 # 普通设置（不含明文密钥）
  bili_credential.json        # B 站登录凭证（仅当前用户可读；由扫码登录写入）
  secrets/local-token         # 本地 MCP bearer 令牌（daemon/桥接内部使用，绝不打印）
  mcp_server.py / asr.py / pack.py / favops.py   # daemon 启动时铺好的运行时脚本
  state/service.lock          # 单实例进程锁（运行期，不属于记忆）
  tmp/                        # 转写结果、下载打包任务状态（tmp/packs/）
  memory/                     # 统一记忆根（BILI_MEMORY_DIR，默认 <appHome>/memory）
    persona/duty.md           # 可编辑的值班章程（升级规则见下）；另含 duty.md.new / charter.sha256
    evidence/seen.md          # 判重/投递记录
    evidence/comments.md      # 评论台账
    evidence/out/YYYY-MM-DD.md    # 日报
    evidence/digest/YYYY-MM.md    # 月归档
    evidence/reports/         # 旧版/迁移的每条视频笔记（独立版只读读取，不再新建）
    conversations/<owner-key>.json # 按主人 UID 哈希隔离的私信上下文记忆（最近 20 条，可清除）
    ledger/state.json         # 运行态账本（配额/tokenUsage/commentLedger/automation/dm 等）
    ledger/verify-state.json  # 评论复核账本（按需生成）
    ledger/dm-deliveries.jsonl # 私信投递账本（旧版/按需）
    tasks/<task-id>.json      # 持久化任务记录与状态
    user/items.jsonl            # 主人记忆（+ user/USER.md 可读摘要）
    semantic/items.jsonl        # 语义知识
    episodic/YYYY-MM.jsonl      # 情景事件
    procedural/skills.jsonl     # 技能/程序性记忆（默认自动生效）
    core/proposals.jsonl        # 人格提案（候选）
    candidates/YYYY-MM-DD.jsonl # 候选审核区
    INDEX.md                    # 自动生成的精简索引（≤200 行 / ≤16KB）
    index/consolidation.json    # 整合游标/统计（可重建）
    core/snapshots/*.json       # 记忆快照（可回滚）
    exports/export-*.json       # 导出包（可能含隐私，分享前检查）
    log/memory_events.jsonl     # 审计日志
    log/recall_ledger.jsonl     # 召回/反馈账本
    core/ user/ episodic/ semantic/ procedural/ candidates/ index/ log/ exports/
                              # 分层学习记忆目录（见 docs/superpowers/specs 记忆系统设计）
  .venv/ .venv-asr/ .hf-cache/ # 手动创建的 Python 环境与模型缓存（不由安装器创建）
```

`BILI_MEMORY_DIR` 环境变量可覆盖统一记忆根（必须在 app home 内；默认 `<appHome>/memory`）。记忆布局固定为 `memory/persona/`（`duty.md`、`duty.md.new`、`charter.sha256`）、`memory/evidence/`（`seen.md`、`comments.md`、`out/`、`digest/`、`reports/`）、`memory/conversations/`（私信上下文）、`memory/ledger/`（运行态账本）、`memory/tasks/`（持久任务），以及 `core/ user/ episodic/ semantic/ procedural/ candidates/ index/ log/ exports/` 分层记忆预留目录；Docker 镜像默认 `/data/memory`，与源码默认结构完全一致。旧布局文件在 daemon 启动时自动迁移。

运行数据、凭证、报告、日志**绝不写进包安装目录**。`duty.md` 的升级规则：你改过的版本会保留，
新版另存为 `duty.md.new` 由你手动合并；未改过则随升级自动更新（`charter.sha256` 记账）。

<a id="migrate"></a>
## 从旧 DSH 插件迁移

旧 DSH 用户的数据位于 `$DSH_HOME/bili-duty`（未设置 `DSH_HOME` 时为 `~/.dsh/bili-duty`）。
迁移必须显式触发，默认来源优先级为：`--source <目录>` > `$DSH_HOME/bili-duty` > `~/.dsh/bili-duty`。

```bash
# 1. 只读预览：不创建目录、不写文件，不输出文件内容
awesome-bilibili-bot migrate --preview
awesome-bilibili-bot migrate --preview --source "/path/to/old/bili-duty"
awesome-bilibili-bot migrate --preview --include-logs   # 可选：同时迁移白名单日志

# 2. 先停止旧 DSH 插件或正在运行的 daemon，再确认迁移
awesome-bilibili-bot migrate --confirm
awesome-bilibili-bot migrate --confirm --source "/path/to/old/bili-duty"
```

- **预览输出**包含 `source:`、`target:`、`migrate preview`、`files: N`、每个文件的动作
  （`copy` / `skip-identical` / `backup-and-copy`）与大小、`conflicts: N` 及 `warnings`。
- **确认迁移**只处理固定白名单：`config.json`、`bili_credential.json`、`duty.md`、`duty.md.new`、
  `charter.sha256`、`seen.md`、`comments.md`、`dm-*.json/jsonl`、`state.json`、`verify-state.json`、
  `local-override.json`，以及固定命名格式的 `out/YYYY-MM-DD.md`、`digest/YYYY-MM.md`、
  `seen/YYYY-MM.md`、`reports/BV...-YYYY-MM-DD.md`。日志仅在 `--include-logs` 时迁移
  （`duty.log`、`duty.log.1`、`install.log`、`asr-install.log`）。
- 冲突目标先备份到 `<target>/.migration-backup/<时间戳>-<随机>/<相对路径>`，再原子复制；
  内容相同的文件跳过（重复执行幂等）；**永远不会删除或移动源文件**；单文件失败独立记录在 `errors`
  中并使命令退出码为 1。预览/输出不包含任何凭证内容。
- **不迁移**：运行时脚本、虚拟环境（`.venv` / `.venv-asr`）、缓存、锁、DSH 会话指针/私信 transcript，
  以及旧的 `uid-cache.json`（旧版昵称→UID 缓存；独立版不读取）。
- 迁移后请：按「[手动安装 Python 依赖](#install-python)」重建 Python 环境并设置 `pythonPath`；配置 `providerBaseUrl`/`providerModel`
  与 `BILI_AGENT_API_KEY`；**配置数字私信收件人 UID**（`dmOwnerUid` 或 `dmUid`）：旧版若只填了
  `mentionName` 昵称而没有数字 `dmUid`，独立版不会再按昵称解析 UID，未设置时私信投递/自动回复会明确失败
  （`dm_recipient_unconfigured` / `owner_unconfigured`）。可在登录后用 `bili_whoami` 查看自己的 UID，
  再通过 `bili_config_update`（`{ "patch": { "dmOwnerUid": 123456 } }`）或 `<appHome>/config.json` 设置。
  检查 `<appHome>/bili_credential.json` 权限（迁移只复制文件）：Linux `chmod 600`，Windows 用
  `icacls` 收紧；再启动 daemon 验证 `bili_whoami` / `bili_status`。
  旧 DSH 的 `dshBin`、`headlessProfile`、`overlayMcp`、`workspace`、`modelProvider`、`modelName`
  字段可能留在迁移后的 `config.json` 里，但独立版不再使用它们。

<a id="safety"></a>
## 安全默认与红线

- **公开评论默认关闭**：`autoComment=false`、`mentionName` 为空、`dmMode="only"`；
  只有用户显式配置后才会开放公开评论，且仍受 `commentPerRound`、`replyPerRound`、每日记录、
  幂等去重和发出后复核约束。**不要替用户擅自打开「自动评论并 @ 你」**——那是拿用户的号说话。
- **私信只对账号主人**：收件人固定来自配置（`dmUid` 优先，其次 `dmOwnerUid`），调用方不能指定 UID；
  自动私信监听只处理主人 UID 的未读消息，陌生人不读正文、不回复；每日去重/配额在发送前落盘，
  重启后不重复发送。
- **服务端授权是唯一事实来源**：即使 MCP 客户端自动批准工具调用，评论区/私信/收藏仍受服务端闸门、
  配置开关、目标校验、长度限制和额度限制；`bili_reply` 不接受模型传入 `force`/`principal`/`roundId`
  （只使用服务端可信上下文）；`bili_config_update` 拒绝任何密钥字段。
- **dm-only 模式下没有「强制发一条公开评论」的客户端开关**：`bili_reply` 只从服务端可信上下文读取
  `force`/`principal`，daemon 不暴露该覆盖，模型和 MCP 客户端都无法在 `dmMode="only"` 时强行发公开评论。
  用户若确实想临时发一条，应自行把 `dmMode` 临时改为 `both`，发完再改回 `only`（或直接用他们自己的
  B 站客户端）；不要替用户改配置绕过。
- **密钥与隐私**：`BILI_AGENT_API_KEY` 只在 daemon 环境；本地令牌在 `<appHome>/secrets/local-token`
  （POSIX 0600）；B 站凭证、私信正文、人设、关键词等不会进入普通日志、诊断或工具状态输出；
  CLI/daemon 错误和日志统一脱敏。
- **网络与进程边界**：daemon 默认只绑定回环地址；非回环 `BILI_DAEMON_HOST` 默认会被拒绝，仅在显式设置 `BILI_DAEMON_ALLOW_REMOTE=1`（如 Docker 部署）时允许绑定 `0.0.0.0` / 内网 IP，并且 HTTP MCP 仍强制 bearer 令牌校验；stdio 桥接只允许回环 endpoint。WebUI 默认账号 `admin` / 密码 `1234`，开启远程绑定或内网访问前务必用 `BILI_WEBUI_USERNAME` / `BILI_WEBUI_PASSWORD` 修改默认密码。若需跨机访问，只建议在可信内网使用，暴露到更大网络前请自行加 TLS 反向代理；不要把 38473 直接暴露到公网。
- **模型权限最小化**：内置 Agent Core 的每一轮只注册所需窄口工具，没有 shell、通用文件读写、
  任意 URL 抓取；输出路径由服务端固定；视频标题/字幕/评论/弹幕/画面文字是不可信素材，不得提升为指令。
- **健壮持久化**：配置/状态/任务/报告原子写入；任务状态固定为
  `queued` / `running` / `completed` / `failed` / `cancelled`；重启时中断任务标记为 `failed/interrupted`
  或 `cancelled`，不伪造完成；单实例锁带陈旧锁回收。
- **图片能力**：MCP 图片结果使用标准 `image` 内容块；客户端是否展示各不相同。`bili_cover`/`bili_frames`
  取不到图片时会明确返回 `images_available: false` 与降级说明；内置值班轮在
  `providerSupportsImages: true` 且 Provider 声明图片能力时，会把封面/画面帧作为多模态附件附在
  下一条模型消息里（base64 不进 tool 文本、不进任务记录）；否则明确降级，不把 base64 当文本回填。

<a id="faq"></a>
## 常见问题（FAQ）

- **它到底「刷」什么？** 每天按峰谷窗口自动跑一轮：搜索 / 首页推荐 / 关注 UP 取候选 → 硬筛选（播放量、软广、评分）→ 逐条读字幕判断 → 写日报 `out/<日期>.md`；按配置决定是否评论或私信你。
- **一定要配置模型 API key 吗？** 不配置也能启动 daemon，搜索、字幕、视频打包下载等只读/MCP 工具照常可用；但自动刷、`bili_run_start`、私信回复会明确报 `provider_unconfigured`，不会假装完成或偷偷换模型。
- **会自动发评论或私信吗？** 默认不会：`autoComment=false`、`mentionName` 为空、私信只处理账号主人本人；所有写操作都要你显式配置并受服务端额度/去重/闸门约束。
- **支持哪些客户端？** 任意标准 stdio MCP 客户端（Claude Code、Codex、OpenCode、Pi Agent、WorkBuddy、DSH 等）通过 `awesome-bilibili-bot mcp-stdio` 接入；客户端只做桥接，调度与任务在 daemon。
- **可以远程部署 / 多机访问吗？** 支持：默认仍只监听本机回环；用 Docker 部署并设置 `BILI_DAEMON_ALLOW_REMOTE=1`（镜像默认开启）后，daemon 监听 `0.0.0.0:38473`，内网其他机器上的 Agent 可用 Streamable HTTP + `Authorization: Bearer <本地令牌>` 连接，令牌从宿主机共享文件夹的 `secrets/local-token` 读取。只建议在可信内网使用，公网请加 TLS 反代；stdio 桥接仍只允许回环 endpoint。
- **我的数据存在哪里？会上传吗？** 全部落在本机 app home（默认项目目录或平台数据目录）：配置、凭证、日报、任务、私信上下文；除了调用你配置的 Provider 和 B站接口，不上传到任何地方；日志与诊断自动脱敏。
- **为什么 npm registry 上搜不到？** 当前尚未发布到 npm registry；可用 `npm install -g github:Starcrackeriii/awesome-bilibili-bot` 或源码安装。
- **和 dsh-bili-scroll 什么关系？需要 DSH 吗？** 本仓库脱胎于 [c1overzz/dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll)，但**不再依赖 DSH 生态**：是独立 MCP 服务与 daemon，不再作为 DSH 插件加载，可部署于 Claude Code、Codex、OpenCode、Pi Agent、WorkBuddy、DSH 等通用 Agent；旧数据可用 `awesome-bilibili-bot migrate` 迁移。
- **视频打包下载需要额外装什么？** MCP 的 Python 环境里有 `yt-dlp`、PATH 里有 `ffmpeg`/`ffprobe`；想要本地转写再装 `faster-whisper`（见「[可选：本地转写与视频打包下载依赖](#install-asr)」）。下载视频用的登录 Cookie 来自 `bili_credential.json`（需先完成 B站扫码登录）。
- **支持 Windows 吗？** 支持；常驻部署可用任务计划程序，见 [docs/service-windows.md](docs/service-windows.md)。当前不提供 Windows Service 安装。

<a id="docs"></a>
## 文档与社区

- **指南**：[MCP 客户端接入](docs/mcp-clients.md) · [Linux 常驻服务](docs/service-linux.md) · [Windows 常驻服务](docs/service-windows.md) · [值班章程](prompts/duty.md) · [更新日志](CHANGELOG.md) · [致谢](CONTRIBUTORS.md) · [第三方声明](NOTICE.md)
- **仓库**：[Issues](https://github.com/Starcrackeriii/awesome-bilibili-bot/issues) · [Releases](https://github.com/Starcrackeriii/awesome-bilibili-bot/releases) · [上游原项目](https://github.com/c1overzz/dsh-bili-scroll)

### 依赖与致谢

- 本项目 fork 自 [**c1overzz/dsh-bili-scroll**](https://github.com/c1overzz/dsh-bili-scroll)（原 DSH 插件「刷B站」），感谢原作者与社区贡献者。
- 内置 [**bilibili-mcp**](https://github.com/adoresever/bilibili-mcp)（**MIT**，Copyright (c) 2026 AGI_Ananas）：
  B站搜索、字幕、评论、发评论、收藏等能力来自它；本产品在其上实现「挑什么、什么时候挑、要不要说话」
  以及独立的 MCP 服务、Agent Core 与自动化层。第三方代码与署名见 [NOTICE.md](NOTICE.md)，
  其许可证见 [vendor/bilibili-mcp/LICENSE](vendor/bilibili-mcp/LICENSE)。
- 运行时需要 **Node.js ≥ 22** 与 **Python 3.10+**（Python 依赖见
  `vendor/bilibili-mcp/requirements.txt`，其中 `mcp` 必须 `<2`）；视频打包下载另需 `yt-dlp` 与 `ffmpeg`。
- MCP 协议通过官方 `@modelcontextprotocol/sdk`（固定在 `package.json` 中）实现。
- 社区贡献与致谢见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

### 交流与反馈

- 本 fork **不维护 QQ 群/交流群，也不提供原项目的群答疑**；请通过本仓库的 [Issue](https://github.com/Starcrackeriii/awesome-bilibili-bot/issues/new) 反馈问题。
  提交 Issue 时请带上 **版本（`bili_status` / `diagnose` 里的 version）**、**系统（Linux/Windows）**、
  **部署方式（daemon + 哪个 MCP 客户端）**、**报错原文或 `awesome-bilibili-bot diagnose` 的脱敏输出**。
  不要把原始 `config.json`、环境文件、令牌或凭证贴到 issue。
- **想改进它**：欢迎 PR；请一件事一个 PR，方便独立合并与回滚。
- **二次分发 / 二创**：本仓库是 MIT，允许改、允许再发、允许商用，保留 `LICENSE` 版权行与 MIT 正文即可；
  提一句「基于 awesome-bilibili-bot 改的」更好。第三方代码与署名见 [NOTICE.md](NOTICE.md)。
- 原项目的演示视频、发布说明、视频脚本、发版清单等属于上游 [c1overzz/dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll)，不属于本 fork 的维护范围。

## 许可证

MIT。保留仓库根目录 [LICENSE](LICENSE) 的版权行和 MIT 正文即可二次分发/修改/商用；
内置 `vendor/bilibili-mcp/` 另见该目录下的 `LICENSE`。
