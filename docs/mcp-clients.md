# MCP 客户端接入（Codex / DSH / Claude Code）

`awesome-bilibili-bot` 对外只提供一套 MCP 工具契约。Codex、DSH、Claude Code 等 MCP 客户端都通过同一个
**stdio 桥接入口**连接在本机运行的**常驻 daemon**：

```text
MCP 客户端（Codex / DSH / Claude Code）
        │  stdio（MCP JSON-RPC）
        ▼
awesome-bilibili-bot mcp-stdio（本地桥接进程，只转发 tools/list 与 tools/call）
        │  本机回环 Streamable HTTP + 本地 bearer 令牌
        ▼
awesome-bilibili-bot daemon（唯一常驻服务：调度器、私信监听、Agent Core、状态与任务）
```

> **谁负责调度？** 只有常驻 daemon 负责定时刷、峰谷窗口、私信监听和后台任务。
> `mcp-stdio` 只做桥接，**不会**启动 scheduler、Automation Service 或单实例锁。
> 因此：
> - daemon 没有运行时，客户端工具调用会明确失败（`cannot reach daemon ...`），自动任务也不会运行；
> - **不要让客户端直接拉起 daemon**；请按 [service-linux.md](service-linux.md) 或
>   [service-windows.md](service-windows.md) 让 daemon 常驻，再把客户端指到 `mcp-stdio`；
> - 多个客户端可以同时接入同一个 daemon，不会各自启动一份调度。

## 前置条件

1. 已安装本产品，且 Node.js ≥ 22 可用（`awesome-bilibili-bot --help` 或 `node <包目录>/bin/awesome-bilibili-bot.mjs --help` 能运行）。
2. 常驻 daemon 已经在运行，并且运行在**拥有 B 站凭证与 app home 的同一个系统用户**下。
   - 本机回环地址默认是 `127.0.0.1:38473`，MCP 路径 `/mcp`。
   - 远程绑定默认关闭：默认只接受回环地址（`127.0.0.1`、`localhost`、`::1`）；
     仅在显式设置 `BILI_DAEMON_ALLOW_REMOTE=1`（例如 Docker 部署）后才允许绑定 `0.0.0.0` / 内网 IP，
     且 HTTP MCP 仍强制 bearer 令牌校验。没有远程 Provider 认证；跨机使用请放在可信内网 / TLS 反代之后。
3. 已按 [README](../README.md) 手动安装 Python/uv 依赖、完成 B 站扫码登录，并配置了内置 Provider
   （`BILI_AGENT_API_KEY`、`providerBaseUrl`、`providerModel`）。这些都不是客户端配置的一部分。

## 桥接入口与环境变量

在客户端配置里使用下面任意一种等价入口（推荐第一种）：

```bash
# 已全局安装（npm install -g awesome-bilibili-bot）时
awesome-bilibili-bot mcp-stdio

# 从仓库/绝对路径直接调用（不依赖 PATH）
node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio

# 也可以直接调用桥接脚本本身
node /absolute/path/to/awesome-bilibili-bot/server/stdio-bridge.mjs
```

桥接进程读取的环境变量：

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `BILI_DAEMON_URL` | `http://127.0.0.1:38473/mcp` | 要连接的本机 daemon 端点。**只接受回环地址**的 `http(s)` URL，不能带用户名/密码。daemon 改了端口或路径时这里要同步。 |
| `BILI_DUTY_HOME` | 项目目录本身（包在 `node_modules` 时退回平台数据目录） | 覆盖 app home。daemon 用了自定义 app home 时，桥接进程必须指向同一个目录（这样才能找到本地令牌）。 |
| `BILI_DAEMON_TOKEN` | 未设置 | 可选，显式指定本地 bearer 令牌。**通常不要设置**：未设置时桥接进程会自动读取/生成 `<appHome>/secrets/local-token`（daemon 启动时生成，POSIX 0600，与 daemon 共用）。 |

app home 默认位置：

- 项目目录本身（从源码/项目目录部署时）
- 包位于 `node_modules` 时退回平台数据目录：Linux `$XDG_DATA_HOME/awesome-bilibili-bot`
  （默认 `~/.local/share/awesome-bilibili-bot`）；Windows `%LOCALAPPDATA%\awesome-bilibili-bot`

安全约定：

- **不要**把本地令牌、`BILI_AGENT_API_KEY`、B 站凭证写进客户端配置文件、仓库文件或示例脚本。
- `BILI_AGENT_API_KEY` 只属于 **daemon 进程的环境**，桥接进程和 MCP 客户端都不需要它。
- 本地令牌文件权限应保持 0600（Linux）或当前用户独占（Windows）；不要把它复制到别处。
- 若客户端与 daemon 不是同一用户运行，桥接进程无法读取 0600 的令牌文件，也无法安全共享 daemon 状态；
  请让二者以同一用户运行，不要放宽令牌权限。
- 删除/旋转本地令牌时请先停 daemon，再重新启动（daemon 启动时加载令牌；若桥接进程与运行中的 daemon
  各自看到不同令牌，会得到 401/403）。

## 客户端配置示例

以下示例**只启动 stdio 桥接**，不包含任何密钥或令牌。路径/命令请按本机实际情况替换：

- 如果 `awesome-bilibili-bot` 不在客户端进程的 `PATH` 里（尤其是 Windows 任务计划/桌面客户端或使用 nvm 时），
  请用 `node` 的绝对路径 + `bin/awesome-bilibili-bot.mjs` 的绝对路径。
- Windows 路径在 JSON/TOML/YAML 中要转义反斜杠（或使用正斜杠），例如
  `C:\\Users\\you\\AppData\\Roaming\\npm\\node_modules\\awesome-bilibili-bot\\bin\\awesome-bilibili-bot.mjs`。

### Claude Code

命令行注册（推荐 user 范围，全局可用）：

```bash
# 命令在 PATH 上时
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- awesome-bilibili-bot mcp-stdio

# 或用绝对路径调用 node
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- \
  node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio
```

项目级 `.mcp.json`（项目根目录；不要提交任何凭据）：

```json
{
  "mcpServers": {
    "awesome-bilibili-bot": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs",
        "mcp-stdio"
      ]
    }
  }
}
```

如果 daemon 使用了自定义 app home，再给这个条目加 `env`（只放路径，不放密钥）：

```json
{
  "mcpServers": {
    "awesome-bilibili-bot": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs",
        "mcp-stdio"
      ],
      "env": {
        "BILI_DUTY_HOME": "/absolute/path/to/app-home"
      }
    }
  }
}
```

注册或修改 `.mcp.json` 后重启 Claude Code 会话；用 `claude mcp list` 或会话内 `/mcp` 查看连接状态。
Claude Code 在 Windows 上关闭 stdio 服务时会先关闭 stdin，再结束进程树；这不会停止常驻 daemon。

### Codex CLI

命令行注册：

```bash
codex mcp add awesome-bilibili-bot -- awesome-bilibili-bot mcp-stdio

# 或使用绝对路径
codex mcp add awesome-bilibili-bot -- node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio
```

编辑 `~/.codex/config.toml`（Windows 为 `C:\Users\<user>\.codex\config.toml`）：

```toml
[mcp_servers.awesome-bilibili-bot]
command = "node"
args = ["/absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs", "mcp-stdio"]
startup_timeout_sec = 20
# 长操作（如 bili_transcribe_*、bili_search 等）可按需调大单次工具超时
tool_timeout_sec = 120
```

只有使用自定义 app home 时才需要下面的表（不要放密钥）：

```toml
[mcp_servers.awesome-bilibili-bot.env]
BILI_DUTY_HOME = "/absolute/path/to/app-home"
```

修改后用 `codex mcp list` 或 TUI 内 `/mcp` 查看连接状态。Codex 的配置字段以你安装的版本为准；
如果客户端不支持 `startup_timeout_sec`/`tool_timeout_sec`，删掉这两行即可。

### DSH（DeepSeek Harness）

DSH 在这里是普通的 MCP **客户端**，不再安装旧版 DSH 插件。DSH 的 MCP 客户端通常是内置插件
`@deepseek-ai/dsh-mcp-client`：一个插件实例对应一个 MCP server，配置放在 profile 的
`cordis.patch.yml`（例如 `~/.dsh/profiles/<profile>/cordis.patch.yml` 或 `~/.dsh/cordis.patch.yml`），
或 Agent preset 的 `agent.cordis.yml`。新条目要放在顶层 `- insert:` 列表里（`insert` 本身不要写 `id`，
`insert` 下的条目缩进 4 个空格；字段格式随 DSH 版本可能变化，以本机 DSH 文档/配置校验为准）：

```yaml
- insert:
    - id: mcp-awesome-bilibili-bot
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: awesome-bilibili-bot
        transport: stdio
        command: node
        args: ['/absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs', 'mcp-stdio']
        toolCallTimeoutMs: 120000
        failOnStartupError: true
```

如果 `awesome-bilibili-bot` 已在 DSH 进程的 `PATH` 上，也可以写成：

```yaml
        command: awesome-bilibili-bot
        args: ['mcp-stdio']
```

如果 daemon 使用自定义 app home（DSH 可能清理子进程环境，显式写出来更稳；同样不要放密钥）：

```yaml
        env:
          BILI_DUTY_HOME: '/absolute/path/to/app-home'
```

注意：

- `serverName` 必须是全局唯一、符合 `[A-Za-z0-9_-]{1,32}` 的名字；修改它会让工具名命名空间改变，
  如果 DSH 把工具暴露成 `mcp__awesome-bilibili-bot__<rawName>`，已保存的历史工具名也会受影响。
- 改完配置后按 DSH 的要求重载配置/重启，并新建一个 Session 再选择该 preset（旧 Session 可能保留旧 generation）。
- 如果本机使用另一种 MCP 管理界面/插件（例如把多个 server 放在其他配置文件里），填写等价的
  `command`/`args`/`transport: stdio` 即可，不要改成本产品的 HTTP 端点，除非你确实运行了本机 daemon 且使用
  `BILI_DAEMON_URL` 对应的回环地址（或者你明确使用 Docker / 内网 HTTP MCP 部署并配置了 `Authorization: Bearer <token>`）。

### Windows 客户端提示

- 推荐统一写 `command = "C:\\Program Files\\nodejs\\node.exe"`（`where node` 的真实路径）+
  `args = ["C:\\...\\bin\\awesome-bilibili-bot.mjs", "mcp-stdio"]`，不要依赖客户端进程是否继承 shell PATH。
- 某些客户端对 `.cmd` 垫片支持不一致；如果只能调用 `awesome-bilibili-bot.cmd`，可用
  `cmd /c awesome-bilibili-bot mcp-stdio` 作为等价命令（Claude Code 的 Windows 提示同样适用）。
- 跨平台修改 daemon 端口时，客户端的 `BILI_DAEMON_URL` 要写成
  `http://127.0.0.1:<port>/mcp`（只允许回环地址）。

## 客户端差异与稳定契约

不同客户端在以下方面**可以不同**，不要依赖其中任何一种行为来实现业务规则：

- **界面与展示**：工具调用卡片、结构化结果渲染、报告/历史展示由客户端自行决定；旧 DSH 设置页和会话
  tab 不再存在，本产品只通过 MCP 工具暴露配置、报告、任务和状态。
- **工具命名与发现**：有的客户端给工具加命名空间前缀（如 `mcp__awesome-bilibili-bot__bili_status`），
  有的按需搜索/延迟加载工具；`tools/list` 返回的原始 `name`/`description`/`inputSchema` 才是稳定契约。
- **图片呈现**：MCP 结果包含标准 `content` 块（`text` / `image`）以及可选的 `structuredContent`。客户端对 `image`
  块的支持和展示方式不同，可能显示成图片、附件或忽略。`bili_cover`/`bili_frames` 在底层能取到图时
  返回图片块与元数据；取不到时明确返回 `images_available: false` 和降级说明。内置值班轮（Agent Core）
  当前对封面/画面采用明确的元数据降级（不把 base64 当文本塞回模型）。`providerSupportsImages` 只声明
  内置 Provider 的图片能力，不代表客户端一定会展示图片。
- **工具审批与超时**：客户端可能弹出允许/拒绝提示、自动批准、或设置单次调用超时。审批 UI 只是额外的
  防护，**不是授权来源**；即使客户端自动批准，所有写操作仍由服务端闸门、配置开关、目标校验、额度/去重
  记录和工具白名单决定。长操作（转写、全量搜索等）可能需要调大客户端自己的超时；`mcp-stdio` 本身不会
  用 SDK 的 60 秒默认上游超时掐断请求，父客户端取消会透传到上游。
- **连接与重试**：客户端重启桥接进程不影响 daemon 的调度和在途后台任务；客户端断开后可用
  `bili_task_status` 按 `taskId` 查询持久化任务状态。

**稳定契约**：工具名、`inputSchema`/输出字段、结构化错误码以及 `tools/list` 暴露的工具集合属于
MCP 接口契约（见 `lib/mcp-tool-definitions.mjs` 和 `docs/superpowers/specs/` 的设计稿）。
客户端差异只应停留在传输/展示/审批配置层；不要在客户端侧复制业务规则。

## 常用工具（按用途）

完整列表以客户端 `tools/list` 为准（当前 31 个工具）：

| 用途 | 工具 |
|---|---|
| 账号/登录 | `bili_whoami`、`bili_login_start`、`bili_login_poll` |
| 只读内容 | `bili_search`、`bili_subtitle`、`bili_comments`、`bili_video_info`、`bili_danmaku`、`bili_cover`、`bili_frames`、`bili_fav_folders` |
| 本地转写（需显式开启） | `bili_transcribe_start`、`bili_transcribe_result` |
| 受闸门写操作 | `bili_reply`、`bili_send_message`、`bili_fav_today` |
| 整轮任务 | `bili_run_start`、`bili_task_status`、`bili_task_cancel` |
| 历史/报告 | `bili_report_get`、`bili_watched_list`、`bili_dm_context_clear` |
| 配置/状态/诊断 | `bili_status`、`bili_config_get`、`bili_config_update`、`bili_setup`、`bili_check`、`bili_diagnose`、`bili_selfcheck`、`bili_verify`、`bili_update_check` |

使用提示：

- 先用 `bili_status` / `bili_check` 确认服务、Provider、登录和 Python 运行时状态；
  `bili_setup` 是**只读就绪探针**（不会安装任何东西），依赖缺失时请按 [README](../README.md) 手动安装。
- 扫码登录用 `bili_login_start`（返回 `key` 与 `url`，部分登录服务还会返回 `qr` 图片）→
  `bili_login_poll({ "key": "..." })`，直到 `state: "ok"`。凭证只写入 `<appHome>/bili_credential.json`，
  工具结果里绝不会返回凭证内容。手机确认时请选「记住我 / 长期」。
- 公开评论默认关闭；不要在用户未明确要求时替用户修改 `autoComment`、`mentionName`，也不要试图绕过
  `dmMode="only"` 或直接调用副作用工具。**没有客户端可用的「dm-only 下强制发一条公开评论」开关**：
  `bili_reply` 的 `force`/`principal` 只来自服务端可信上下文，daemon 不暴露该覆盖；用户若确实想在
  `dmMode="only"` 下临时发一条，请让其把 `dmMode` 临时改为 `both`，发完再改回 `only`（或使用其自己的
  B 站客户端）。
- 自动调度每个窗口每天最多尝试一次：失败也会标记该窗口已用，不会自动重试，下一次自动尝试在下一个
  窗口。需要立即重试时调用 `bili_run_start` 触发手动轮（与自动轮共用互斥锁/run lock，不占用自动窗口
  额度；显式手动轮不走 `manualCooldownMin` 冷却）。
- 配置更新只接受文档化字段；`apiKey`/`token`/`BILI_AGENT_API_KEY` 等密钥字段会被拒绝。Provider 密钥只从
  daemon 进程的 `BILI_AGENT_API_KEY` 环境变量读取。
- 本地令牌、API key、B 站凭证、私信正文不会出现在工具结果、诊断或错误消息中；不要试图在客户端侧打印或转发它们。
