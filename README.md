# dsh-bili-scroll ｜ 刷B站（独立 MCP 服务）

> **每天替你刷一轮 B 站** —— 它自己搜、**读字幕原文**判断、把值得的写成报告，特别值得的会留一条评论 **@ 你**。
> **你收到的每一条 @，都是它先筛过一遍的。**
>
> 现在它是**独立产品**：不再作为 DSH 插件运行，也不依赖 DSH/Codex/Claude Code 的会话或模型。
> Codex、DSH、Claude Code 等都是通过标准 MCP 接入的客户端；定时刷、私信监听和后台任务由一个
> 常驻 daemon 独立负责。

> 🎬 演示视频：<https://www.bilibili.com/video/[removed-original-demo]/>　·　💬 交流群（QQ）：**[removed-original-group-id]**

## 它做什么

- 按关键词（留空则用内置几组）搜近几天的视频，**逐条读字幕原文再判断**（不看摘要）；
  没字幕的演示类视频会从 B站故事板抽帧看画面：配置 `providerSupportsImages: true` 且模型支持图片输入
  （如 `deepseek-flash`）时，封面/画面帧会作为图片附件附给模型；未开启或取不到图时明确降级
  （`images_available: false`、`image_attached: false`、`image_skip_reason`），不会假装看到画面，
  也不会把 base64 塞回文本
- 写一份 Markdown 日报到 `out/<日期>.md`：每条含「为什么值得」+「它自己的一句话」；
  每条段首固定写成 `### BV号`，日报挑了几条就按这些标题行计数
- 开着「自动评论」时，每轮发一条评论、**@ 你**一次（默认关闭；开启后仍有每轮/每日额度与幂等保护）
- 可以在**峰谷时段自动跑**（DeepSeek 官方口径：工作日 9–12 / 14–18 是高峰，其余含周末都是谷时），省 token
- 私信监听只处理**账号主人**发来的消息并受配额/去重约束；陌生人消息不读正文、不回复
- 提供标准 MCP 工具：外部 Agent 可以直接调用搜索/字幕/评论/任务/配置/诊断等工具；也可以调用
  `bili_run_start` 让**内置 Agent Core** 跑完整一轮（内置 Agent Core 使用项目自己的 Provider 配置，
  不借用客户端当前模型或凭证）

## 两种使用方式（先分清）

| 你想做什么 | 需要什么 | 看哪份文档 |
|---|---|---|
| 让 Codex / DSH / Claude Code 调用刷B站工具 | 先装好并运行 daemon；客户端配置 `dsh-bili-scroll mcp-stdio` 桥接 | [docs/mcp-clients.md](docs/mcp-clients.md) |
| 让刷B站每天自动跑、监听了主人私信 | 把 `dsh-bili-scroll daemon` 配成常驻服务 | Linux：[docs/service-linux.md](docs/service-linux.md)<br>Windows：[docs/service-windows.md](docs/service-windows.md) |

> `mcp-stdio` **只做桥接**，不会启动调度器、私信监听或后台任务。daemon 不在运行时，客户端会收到明确的
> 连接失败，自动任务也不会运行。反过来，客户端全部断开不会影响 daemon 继续调度。
>
> daemon 默认只监听本机回环地址 `127.0.0.1:38473`（MCP 路径 `/mcp`）并使用本地 bearer 令牌鉴权；
> **远程绑定默认关闭且当前版本不支持非回环绑定**，也没有远程传输/远程 Provider 认证。
> 不同 MCP 客户端在 UI、图片呈现、工具命名、审批提示、超时等方面可能不同；稳定契约是 MCP 工具
> schema 与输出结构，业务授权/安全闸门始终在服务端，不依赖客户端审批 UI。

## 安装

前提：

- **Node.js ≥ 22**（自带 `npm`）
- **Python 3.10+ 或 `uv`**（用于 B 站 Python 后端；见下一节手动安装依赖）
- 支持 Linux 与 Windows；常驻服务指南分别见 [service-linux.md](docs/service-linux.md) 和
  [service-windows.md](docs/service-windows.md)

```bash
# 从 npm 全局安装（发布包名 dsh-bili-scroll，独立 MCP 服务包），提供 dsh-bili-scroll 命令
# 若 npm 上的版本尚未更新到本独立版，请改用下面的源码安装方式
npm install -g dsh-bili-scroll

# 或从本仓库安装/使用
git clone https://github.com/c1overzz/dsh-bili-scroll.git
cd dsh-bili-scroll
npm install
npm link                      # 可选：让 dsh-bili-scroll 命令进入 PATH
node bin/dsh-bili-scroll.mjs --help
```

安装后可用 `dsh-bili-scroll --help` 查看以下命令（若未做全局链接，则用
`node /绝对路径/dsh-bili-scroll/bin/dsh-bili-scroll.mjs ...` 等价调用）：

```text
dsh-bili-scroll daemon                    启动常驻服务（调度器 + 回环 HTTP MCP）
dsh-bili-scroll mcp-stdio                 把 stdio MCP 桥接到运行中的 daemon（不启动调度）
dsh-bili-scroll migrate --preview         预览从旧 DSH 家目录到 app home 的迁移（只读）
dsh-bili-scroll migrate --confirm         确认并执行迁移（冲突目标先备份）
dsh-bili-scroll diagnose                  输出脱敏诊断信息
dsh-bili-scroll provider check            检查 Provider 配置（只报字段，不打印密钥）
dsh-bili-scroll --help                    显示帮助
```

也可以在包目录运行 `node selfcheck.mjs` 做独立包预检（检查包元数据/无旧入口 import，并用临时
app home + 回环临时端口启动一次 daemon、经 MCP SDK 握手与 `bili_status` 调用后优雅停止，不碰真实
数据/凭证）。

> 旧版 DSH 插件的安装方式已不再适用；本产品不提供 DSH 设置页，也不作为 DSH 插件加载。
> 旧 DSH 插件用户请先看下面的「从旧 DSH 插件迁移」。

## 手动安装 Python / uv 依赖（必读）

**`bili_setup` 是只读就绪探针，不会自动安装任何东西。** 早期版本设置页里的
「装主依赖 / 装转写依赖」安装器没有移植到独立版；请手动创建虚拟环境并安装依赖。

主运行时依赖见 [`vendor/bilibili-mcp/requirements.txt`](vendor/bilibili-mcp/requirements.txt)：
`bilibili-api-python`（>=17.4.1,<18）、`aiohttp`、`mcp`（**必须 <2**）、`qrcode[pil]`、`Pillow`。
需要 Python 3.10+；实践推荐 **Python 3.12**（3.14+ 可能缺少部分依赖的 wheel）。

app home 默认位置：

- **项目目录本身**（从源码/项目目录部署时；`config.json`、凭证、`state/`、`out/`、`.hf-cache/` 等都在项目根）
- 仅当包位于 `node_modules`（npm 全局安装，包目录不应写用户数据）时才退回平台数据目录：
  Linux `$XDG_DATA_HOME/dsh-bili-scroll`（默认 `~/.local/share/dsh-bili-scroll`）；
  Windows `%LOCALAPPDATA%\dsh-bili-scroll`
- 可用环境变量 `BILI_DUTY_HOME` 覆盖（daemon、桥接进程、CLI 必须指向同一个目录）

### Linux / 通用命令

```bash
export APP_HOME="${BILI_DUTY_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/dsh-bili-scroll}"
export PKG_DIR="/absolute/path/to/dsh-bili-scroll"   # 仓库目录或 npm 全局包目录
mkdir -p "$APP_HOME"

# 方式 A：有 uv（推荐；可以 --python 3.12）
uv venv --seed --python 3.12 "$APP_HOME/.venv"
uv pip install --python "$APP_HOME/.venv/bin/python" -r "$PKG_DIR/vendor/bilibili-mcp/requirements.txt"

# 方式 B：只有系统 Python
python3 -m venv "$APP_HOME/.venv"
"$APP_HOME/.venv/bin/python" -m pip install -r "$PKG_DIR/vendor/bilibili-mcp/requirements.txt"

# 用同一个解释器验证 import
"$APP_HOME/.venv/bin/python" -c 'import bilibili_api, mcp, qrcode, PIL; print("imports ok")'
```

### Windows 命令（PowerShell）

```powershell
$env:APP_HOME = "$env:LOCALAPPDATA\dsh-bili-scroll"
$env:PKG_DIR  = "C:\Users\<user>\dsh-bili-scroll"   # 或 npm 全局包目录
New-Item -ItemType Directory -Force $env:APP_HOME | Out-Null

# 方式 A：有 uv
uv venv --seed --python 3.12 "$env:APP_HOME\.venv"
uv pip install --python "$env:APP_HOME\.venv\Scripts\python.exe" `
  -r "$env:PKG_DIR\vendor\bilibili-mcp\requirements.txt"

# 方式 B：只有系统 Python
python -m venv "$env:APP_HOME\.venv"
& "$env:APP_HOME\.venv\Scripts\python.exe" -m pip install `
  -r "$env:PKG_DIR\vendor\bilibili-mcp\requirements.txt"

& "$env:APP_HOME\.venv\Scripts\python.exe" -c "import bilibili_api, mcp, qrcode, PIL; print('imports ok')"
```

### 把 `pythonPath` 指向 venv（并重启 daemon）

配置项 `pythonPath` 默认是 `"python"`（系统 PATH 上的 python）。建议在 `<appHome>/config.json` 中把
`pythonPath` 写成**绝对路径**：

```json
{
  "pythonPath": "/home/<user>/.local/share/dsh-bili-scroll/.venv/bin/python"
}
```

```json
{
  "pythonPath": "C:\\Users\\<user>\\AppData\\Local\\dsh-bili-scroll\\.venv\\Scripts\\python.exe"
}
```

或等 daemon 运行后用 MCP `bili_config_update` 更新 —— **工具参数必须把字段包在 `patch` 里**：

```json
{
  "patch": {
    "pythonPath": "/home/<user>/.local/share/dsh-bili-scroll/.venv/bin/python"
  }
}
```

（Windows 把 `pythonPath` 换成上面的 `C:\\Users\\...\\Scripts\\python.exe` 即可。）

**为什么建议写绝对路径**：daemon 通常以 systemd 用户服务 / Windows 任务计划程序 / 桌面组件启动，
它们的 `PATH` 往往和你登录终端里的不同，`"python"` 很容易指到没装依赖的系统 Python；相对路径又是
相对 daemon 的工作目录（app home）解析，极容易指错。绝对路径明确指向 venv 里的解释器，最不容易出岔子。

**`pythonPath` 只在 daemon 启动时读取，改完必须重启 daemon。** daemon 启动时会把
`mcp_server.py`、`asr.py`、`favops.py` 从包内铺到 `<appHome>/`（并维护可编辑的 `duty.md` 值班章程），
所以运行时脚本不需要手动复制；如果 `bili_check` 提示运行脚本缺失，重启一次 daemon 即可重新铺好。

### 可选：本地转写（ASR）

`transcribe` 默认关闭。开启后（配置 `transcribe: true`）需要 `faster-whisper`、`yt-dlp`，
并把 `av` 钉在 `<17`（`faster-whisper` 1.2.x 需要的参数在 av 17+ 被移除）。推荐 Python 3.12。

转写依赖有两个放法（daemon 两者都认）：

- **和主环境共用同一个 venv（推荐，部署最简单）**：把上面三个包装进 `pythonPath` 指向的那个环境
  （例如项目根的 `./.venv`），daemon 检测到 `pythonPath` 解释器能 `import faster_whisper, yt_dlp, av`
  就判定 `asrInstalled=true`；
- **独立环境 `<appHome>/.venv-asr`**：单独再建一个 venv，daemon 只要看到该目录存在就判定已安装。

共用 venv 的装法（项目根 `./.venv` 为例，在项目目录执行）：

```bash
uv pip install --python ./.venv/bin/python faster-whisper yt-dlp 'av>=12,<17'
# 可选：预热模型（Whisper 模型缓存到 app home 的 .hf-cache）
HF_ENDPOINT=https://hf-mirror.com HF_HOME="$APP_HOME/.hf-cache" HF_HUB_DISABLE_XET=1 \
  ./.venv/bin/python -c 'from faster_whisper import WhisperModel; WhisperModel("small")'
```

如果选独立环境，改成建 `$APP_HOME/.venv-asr` 并用它的解释器安装同样的包：

```bash
uv venv --seed --python 3.12 "$APP_HOME/.venv-asr"
uv pip install --python "$APP_HOME/.venv-asr/bin/python" faster-whisper yt-dlp 'av>=12,<17'
```

Windows 对应 `.venv\Scripts\python.exe` 或 `.venv-asr\Scripts\python.exe`（完整命令见
[docs/service-windows.md](docs/service-windows.md)）。装好后重启 daemon。

转写子进程启动后会脱离当前轮次继续跑，结果落盘在 `<appHome>/tmp/<bvid>.txt`（`job_id→bvid` 映射在
`<appHome>/tmp/jobs/`）；下一轮或 daemon 重启后仍可用 `bili_transcribe_result(job_id)` 取回，
已经转过的视频再次调用 `bili_transcribe` / `bili_transcribe_start` 会直接返回已有结果、不重跑。

### 自检

daemon 运行后调用 MCP 工具：

- `bili_setup`：只读就绪探针（`mode: "probe"`, `probeOnly: true`, `started: false`）—— 检查
  `mcp_server.py` 是否已铺好、`pythonPath` 是否可执行、`import mcp, bilibili_api` 是否通过；
  **不会安装或启动安装**。依赖缺失时请回到本节手动安装。
- `bili_check`：逐项检查配置、Python、运行时脚本、B 站登录、Provider；`bili_selfcheck`：在 check 基础上
  附带 daemon 状态与任务存储可读性。
- `bili_diagnose` / CLI `dsh-bili-scroll diagnose`：输出脱敏诊断信息。

### 用项目根 `.env` 配置 Provider（推荐）

项目根的 `.env`（权限 `600`，已在 `.gitignore` 中）可以直接放 Provider 的密钥与普通配置；
`daemon`、`diagnose`、`provider check` 启动时会自动加载它（`mcp-stdio` 桥接不会加载，密钥不进客户端进程）：

```dotenv
BILI_AGENT_API_KEY=你的 DeepSeek API key
BILI_PROVIDER_BASE_URL=https://api.deepseek.com
BILI_PROVIDER_MODEL=deepseek-flash
BILI_PROVIDER_SUPPORTS_IMAGES=true
```

- 环境变量里的 `BILI_PROVIDER_BASE_URL` / `BILI_PROVIDER_MODEL` / `BILI_PROVIDER_SUPPORTS_IMAGES`
  会覆盖 `config.json` 里对应的 `providerBaseUrl` / `providerModel` / `providerSupportsImages`；
- `BILI_AGENT_API_KEY` 仍然只从环境变量（或这个 `.env`）读取，绝不写入 `config.json`、日志或仓库；
- 重启 daemon 后生效：`node bin/dsh-bili-scroll.mjs daemon`（无需再手动 `export`）。

## 启动常驻 daemon

最小前台启动（适合先验证配置）：

```bash
BILI_AGENT_API_KEY="your-provider-key" dsh-bili-scroll daemon
# 或（未全局链接时）
BILI_AGENT_API_KEY="your-provider-key" node /absolute/path/to/dsh-bili-scroll/bin/dsh-bili-scroll.mjs daemon
```

启动成功后会打印 endpoint 与脱敏 setup hints，例如：

```text
dsh-bili-scroll daemon listening on http://127.0.0.1:38473/mcp
```

- daemon 先获取单实例锁（同一 app home 只允许一个实例；重复启动会明确失败）、生成本地令牌、铺运行时脚本与
  章程、启动回环 HTTP MCP，再启动自动化服务（调度器、私信监听、延迟任务恢复）。
- 监听地址/端口/路径环境变量：`BILI_DAEMON_HOST`（默认 `127.0.0.1`，只允许回环地址）、
  `BILI_DAEMON_PORT`（默认 `38473`；`0` 为临时端口，适合测试）、`BILI_DAEMON_PATH`（默认 `/mcp`）。
  客户端桥接的目标端点用 `BILI_DAEMON_URL`（默认 `http://127.0.0.1:38473/mcp`）。
- 前台运行时 `Ctrl+C`（SIGINT）或 SIGTERM 会优雅停止：停止接受新工作、协作取消并排空在途任务
  （未完成活动任务落为 `cancelled`，不伪造完成）、关闭 HTTP 与 Python 子进程、释放服务锁后退出 0。
- **没有 `dsh-bili-scroll status` 子命令**：状态通过 MCP `bili_status`/`bili_check`/`bili_selfcheck`/
  `bili_diagnose` 或 CLI `dsh-bili-scroll diagnose`、`dsh-bili-scroll provider check` 查看。
- 日志（CLI logger）写到 stderr 且自动脱敏；`diagnose` 可包含 `duty.log` 尾部（若存在）并遮蔽私信与凭证。
  常驻部署请用系统服务管理器收集日志并设置自动重启：
  - Linux：[docs/service-linux.md](docs/service-linux.md)（systemd 用户服务，密钥放权限 600 的 EnvironmentFile）
  - Windows：[docs/service-windows.md](docs/service-windows.md)（任务计划程序登录时启动 + 失败重启；
    当前**不提供** Windows Service 安装）

## B 站登录

登录通过 MCP 工具完成（先启动 daemon，再按 [docs/mcp-clients.md](docs/mcp-clients.md) 把客户端接到
`dsh-bili-scroll mcp-stdio`）：

1. 调用 `bili_login_start`：返回二维码 `key` 与登录 `url`（若登录服务支持还会附带 `qr` 图片）。
2. 用手机 B 站 App 扫码/打开链接并确认 —— **确认时选「记住我 / 长期」**（选 24 小时明天就得重扫）。
3. 调用 `bili_login_poll({ "key": "<上一步的 key>" })`，状态会依次返回 `waiting` / `scanned` / `ok` /
   `expired`；成功后返回 `state: "ok"`、`saved: true`。
4. 可用 `bili_whoami` 确认当前登录身份（`loggedIn`、`uid`、`username`）。

凭证只写入本机 app home：`<appHome>/bili_credential.json`（登录时自动尽力收紧为仅当前用户可读），
**绝不在工具结果、日志或诊断中返回**，也不会上传到任何地方。若二维码图片没渲染出来，直接打开返回的
`url` 用 B 站 App 扫码即可。

## 配置内置 Provider（模型）

内置 Agent Core（`bili_run_start` 与自动调度/私信回复）通过项目自己的 Provider 调用模型，
不读取 DSH/Codex/Claude Code 的会话或凭据。首个 Provider 是 **OpenAI-compatible chat-completions API**：

- **API key**：只从 daemon 进程环境变量 `BILI_AGENT_API_KEY` 读取；**绝不来自 `config.json`**，
  不写入配置、不打印到日志/诊断。旧配置里任何密钥字段都会被丢弃/拒绝。修改环境变量后重启 daemon。
- **普通配置字段**（通过 MCP `bili_config_update` 或编辑 `<appHome>/config.json`）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `providerBaseUrl` | `""` | Provider base URL。默认只接受 `https://`；适配器会自动补 `/chat/completions`（已带则不重复）。不接受带用户名/密码的 URL，也不接受查询字符串（`?...` —— 避免把密钥藏在 URL 里被配置/状态/诊断输出回显）。 |
| `providerModel` | `""` | 模型名。 |
| `providerSupportsImages` | `false` | 声明该模型/Provider 是否支持图片输入（传给 Provider 能力）。 |
| `allowInsecureLocalProvider` | `false` | 仅当设为 `true` 时才允许 `http://localhost` / `http://127.0.0.1` / `http://[::1]` 本机测试端点；其他 `http://` 一律无效。 |

通过 MCP 更新示例（`patch` 只接受文档化字段；密钥字段会被拒绝）：

```json
{
  "patch": {
    "providerBaseUrl": "https://api.example.com/v1",
    "providerModel": "your-model-name",
    "providerSupportsImages": false,
    "allowInsecureLocalProvider": false
  }
}
```

也可直接编辑 `<appHome>/config.json`（推荐先停 daemon 或使用 `bili_config_update` 避免并发覆盖）：

```json
{
  "providerBaseUrl": "https://api.example.com/v1",
  "providerModel": "your-model-name",
  "providerSupportsImages": false,
  "allowInsecureLocalProvider": false
}
```

检查配置（只打印字段，不打印 key；退出码 0 = 已配置，1 = 未配置）：

```bash
dsh-bili-scroll provider check
# 输出示例：
# {
#   "configured": true,
#   "baseUrl": "https://api.example.com/v1",
#   "model": "your-model-name",
#   "supportsImages": false
# }
```

例如在 Linux systemd 服务中，`BILI_AGENT_API_KEY` 放在 `~/.config/dsh-bili-scroll/env`（`chmod 600`），
详见 [docs/service-linux.md](docs/service-linux.md)；Windows 可用用户环境变量或受限文件，详见
[docs/service-windows.md](docs/service-windows.md)。

> **Provider 未配置时**：daemon 仍可正常启动，只读 MCP 工具（搜索、状态、配置读取等）照常可用；
> `bili_run_start` 手动任务会明确以 `provider_unconfigured` 失败并记录原因；自动调度则直接跳过
> （`provider_unconfigured`），不会创建任务、也不会消耗当天的窗口额度。不会假装完成或偷偷改用其他模型。

## 配置项与 app home

配置保存在 `<appHome>/config.json`（原子写入；未知字段与密钥类字段会被丢弃）。常用字段：

- 日常/调度：`keywords`、`excludeWords`、`perDay`（每日最多挑几条，默认 5）、`peakValley`（峰谷自动刷总开关，
  默认 `false`）、`noon`、`night`、`manualMax`、`manualCooldownMin`、`searchSort`、`searchPages`、
  `fetchPerRound`、`reportLevel`（`full`/`brief`/`off`）、`runTimeoutMinutes`、
  `agentMaxTurns`（内置 Agent 循环最大轮数，默认 40，范围 1–200）、`agentMaxToolCalls`
  （内置 Agent 单轮最多工具调用次数，默认 80，范围 0–2000）
- 人设：`personaPrompt`（直接文本）、`personaSource`（显式指定的单个文件或目录；目录只读其中的
  `AGENTS.md`，截断后注入；不会暴露成模型文件工具）
- 互动/投递：`autoComment`（默认 `false`）、`mentionName`（默认空）、`commentPerRound`、`commentLength`、
  `replyToComments`（默认 `false`）、`replyPerRound`、`dmMode`（`off` / `only` / `both`，默认 `only`）、
  `dmUid`、`dmOwnerUid`、`dmWatch`、`dmWatchMinutes`、`dmReplyPerDay`、`favFolderId`
- 转写：`transcribe`（默认 `false`）、`asrModel`
- 运行时/Provider：`pythonPath`、`providerBaseUrl`、`providerModel`、`providerSupportsImages`
  （模型支持图片输入时设为 `true`，封面/画面帧会附给值班模型，例如 `deepseek-flash`）、
  `allowInsecureLocalProvider`

读取/更新配置请用 MCP `bili_config_get` / `bili_config_update`（只接受默认配置里的文档化字段；
`apiKey`、`token`、`BILI_AGENT_API_KEY` 等密钥字段一律拒绝）。

app home（默认位置见上）里主要包括：

```text
<appHome>/
  config.json                 # 普通设置（不含明文密钥）
  bili_credential.json        # B 站登录凭证（仅当前用户可读；由扫码登录写入）
  secrets/local-token         # 本地 MCP bearer 令牌（daemon/桥接内部使用，绝不打印）
  mcp_server.py / asr.py / favops.py   # daemon 启动时铺好的运行时脚本
  duty.md                     # 可编辑的值班章程（升级规则见下）
  state/state.json            # 运行状态（配额、去重、锁等）
  tasks/<task-id>.json        # 持久化任务记录与状态
  conversations/<owner-key>.json  # 按主人 UID 哈希隔离的有限私信上下文（可清除）
  out/YYYY-MM-DD.md           # 日报
  digest/YYYY-MM.md           # 月归档
  seen.md                     # 判重/投递记录
  reports/                    # 旧版/迁移的每条视频笔记（独立版只读读取，不再新建）
  .venv/ .venv-asr/ .hf-cache/ # 手动创建的 Python 环境与模型缓存（不由安装器创建）
```

运行数据、凭证、报告、日志**绝不写进包安装目录**。`duty.md` 的升级规则：你改过的版本会保留，
新版另存为 `duty.md.new` 由你手动合并；未改过则随升级自动更新（`charter.sha256` 记账）。

## 从旧 DSH 插件迁移

旧 DSH 用户的数据位于 `$DSH_HOME/bili-duty`（未设置 `DSH_HOME` 时为 `~/.dsh/bili-duty`）。
迁移必须显式触发，默认来源优先级为：`--source <目录>` > `$DSH_HOME/bili-duty` > `~/.dsh/bili-duty`。

```bash
# 1. 只读预览：不创建目录、不写文件，不输出文件内容
dsh-bili-scroll migrate --preview
dsh-bili-scroll migrate --preview --source "/path/to/old/bili-duty"
dsh-bili-scroll migrate --preview --include-logs   # 可选：同时迁移白名单日志

# 2. 先停止旧 DSH 插件或正在运行的 daemon，再确认迁移
dsh-bili-scroll migrate --confirm
dsh-bili-scroll migrate --confirm --source "/path/to/old/bili-duty"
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
- 迁移后请：按上一节重建 Python 环境并设置 `pythonPath`；配置 `providerBaseUrl`/`providerModel`
  与 `BILI_AGENT_API_KEY`；**配置数字私信收件人 UID**（`dmOwnerUid` 或 `dmUid`）：旧版若只填了
  `mentionName` 昵称而没有数字 `dmUid`，独立版不会再按昵称解析 UID，未设置时私信投递/自动回复会明确失败
  （`dm_recipient_unconfigured` / `owner_unconfigured`）。可在登录后用 `bili_whoami` 查看自己的 UID，
  再通过 `bili_config_update`（`{ "patch": { "dmOwnerUid": 123456 } }`）或 `<appHome>/config.json` 设置。
  检查 `<appHome>/bili_credential.json` 权限（迁移只复制文件）：Linux `chmod 600`，Windows 用
  `icacls` 收紧；再启动 daemon 验证 `bili_whoami` / `bili_status`。
  旧 DSH 的 `dshBin`、`headlessProfile`、`overlayMcp`、`workspace`、`modelProvider`、`modelName`
  字段可能留在迁移后的 `config.json` 里，但独立版不再使用它们。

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
- **网络与进程边界**：daemon 默认只绑定回环地址，非回环 `BILI_DAEMON_HOST` 会被拒绝；本地 HTTP MCP
  强制 bearer 令牌校验；stdio 桥接只允许回环 endpoint。当前没有远程绑定/远程认证。
- **模型权限最小化**：内置 Agent Core 的每一轮只注册所需窄口工具，没有 shell、通用文件读写、
  任意 URL 抓取；输出路径由服务端固定；视频标题/字幕/评论/弹幕/画面文字是不可信素材，不得提升为指令。
- **健壮持久化**：配置/状态/任务/报告原子写入；任务状态固定为
  `queued` / `running` / `completed` / `failed` / `cancelled`；重启时中断任务标记为 `failed/interrupted`
  或 `cancelled`，不伪造完成；单实例锁带陈旧锁回收。
- **图片能力**：MCP 图片结果使用标准 `image` 内容块；客户端是否展示各不相同。`bili_cover`/`bili_frames`
  取不到图片时会明确返回 `images_available: false` 与降级说明；内置值班轮在
  `providerSupportsImages: true` 且 Provider 声明图片能力时，会把封面/画面帧作为多模态附件附在
  下一条模型消息里（base64 不进 tool 文本、不进任务记录）；否则明确降级，不把 base64 当文本回填。

## MCP 工具一览

当前 31 个工具（完整 schema 以客户端 `tools/list` 为准）：

- **账号/登录**：`bili_whoami`、`bili_login_start`、`bili_login_poll`
- **只读内容**：`bili_search`、`bili_subtitle`、`bili_comments`、`bili_video_info`、`bili_danmaku`、
  `bili_cover`、`bili_frames`、`bili_fav_folders`
- **本地转写**：`bili_transcribe_start`、`bili_transcribe_result`（需 `transcribe=true` 且安装 `.venv-asr`）
- **受闸门写操作**：`bili_reply`、`bili_send_message`、`bili_fav_today`
- **整轮任务**：`bili_run_start`、`bili_task_status`、`bili_task_cancel`
- **历史/报告**：`bili_report_get`、`bili_watched_list`、`bili_dm_context_clear`
- **配置/状态/诊断**：`bili_status`、`bili_config_get`、`bili_config_update`、`bili_setup`、`bili_check`、
  `bili_diagnose`、`bili_selfcheck`、`bili_verify`、`bili_update_check`

调用 `bili_run_start` 会启动一轮内置 Agent Core 任务并立即返回持久化 `taskId`（`queued`）；用
`bili_task_status` 轮询状态/结果摘要，用 `bili_task_cancel` 协作取消。手动轮与自动轮共享互斥锁，
同一时间只跑一轮。客户端断开不会取消已接受的后台任务。

自动调度每个窗口每天最多尝试一次：自动轮启动前就把该窗口记为已用，所以即使这一轮失败
（例如 Provider 未配置或模型/工具报错），该窗口也不会自动重试，下一次自动尝试要等到下一个窗口。
需要立刻重试时，可用 MCP `bili_run_start` 触发手动轮：它与自动轮共用互斥锁/run lock、不占用自动窗口
额度，显式触发不受 `manualCooldownMin` 冷却限制。

## 依赖与致谢

- 内置 [**bilibili-mcp**](https://github.com/adoresever/bilibili-mcp)（**MIT**，Copyright (c) 2026 AGI_Ananas）：
  B站搜索、字幕、评论、发评论、收藏等能力来自它；本产品在其上实现「挑什么、什么时候挑、要不要说话」
  以及独立的 MCP 服务、Agent Core 与自动化层。第三方代码与署名见 [NOTICE.md](NOTICE.md)，
  其许可证见 [vendor/bilibili-mcp/LICENSE](vendor/bilibili-mcp/LICENSE)。
- 运行时需要 **Node.js ≥ 22** 与 **Python 3.10+**（Python 依赖见
  `vendor/bilibili-mcp/requirements.txt`，其中 `mcp` 必须 `<2`）。
- MCP 协议通过官方 `@modelcontextprotocol/sdk`（固定在 `package.json` 中）实现。
- 社区贡献与致谢见 [CONTRIBUTORS.md](CONTRIBUTORS.md)。

## 许可证

MIT。保留仓库根目录 [LICENSE](LICENSE) 的版权行和 MIT 正文即可二次分发/修改/商用；
内置 `vendor/bilibili-mcp/` 另见该目录下的 `LICENSE`。

## 交流与反馈

- 遇到安装、配置、报错问题可以先在交流群问：**QQ 群 [removed-original-group-id]**。
- 确认像 bug（可复现、有报错原文）欢迎开 [Issue](https://github.com/c1overzz/dsh-bili-scroll/issues/new)：
  请带上 **版本（`bili_status` / `diagnose` 里的 version）**、**系统（Linux/Windows）**、
  **部署方式（daemon + 哪个 MCP 客户端）**、**报错原文或 `dsh-bili-scroll diagnose` 的脱敏输出**。
  不要把原始 `config.json`、环境文件、令牌或凭证贴到 issue。
- **想改进它**：欢迎 PR；请一件事一个 PR，方便独立合并与回滚。
- **二次分发 / 二创**：本仓库是 MIT，允许改、允许再发、允许商用，保留 `LICENSE` 版权行与 MIT 正文即可；
  提一句「基于 dsh-bili-scroll 改的」更好。第三方代码与署名见 [NOTICE.md](NOTICE.md)。
- **演示视频**：<https://www.bilibili.com/video/[removed-original-demo]/>

*反馈请不要去打扰素材作者（上善 / ZipZipPipe 等），他们只管角色形象，不管这个项目。*
