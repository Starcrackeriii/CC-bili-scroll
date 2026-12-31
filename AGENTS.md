# 给 AI 助手看的（本仓库 = 独立 MCP 服务与 CLI）

`awesome-bilibili-bot`（中文名「**刷B站**」）不再是 DSH 插件。它是独立产品：

- **常驻 daemon**（`awesome-bilibili-bot daemon`）拥有调度器、私信监听、内置 Agent Core、状态/任务存储，
  并在回环地址提供 MCP HTTP 端点（默认 `127.0.0.1:38473/mcp`，本地 bearer 令牌）。
- **stdio 桥接**（`awesome-bilibili-bot mcp-stdio` / `server/stdio-bridge.mjs`）只把 stdio MCP 客户端
  转发到已运行的 daemon，**不启动调度器**，也不持有任何业务实现。
- **Codex / DSH / Claude Code 都只是 MCP 客户端**：通过同一个 stdio 桥接接入（见 `docs/mcp-clients.md`）。
  不再有 DSH 设置页、DSH 会话 tab、跟随 DSH 当前模型等 UI/宿主功能。
- 每天替用户刷一轮 B 站：搜、读字幕原文判断、写日报，值得的按配置发评论 **@ 用户**（默认关闭），
  并可选监听/回复账号主人的私信（只响应主人 UID，陌生人不回）。

## 帮用户安装/配置时，按这个顺序

1. **前提**：Node.js ≥ 22；以及 **Python 3.10+ 或 `uv`**（B 站后端依赖）。**本产品不会自动安装依赖** ——
   早期版本设置页里的自动安装器没有移植；`bili_setup` 只是只读就绪探针（`probeOnly: true`、
   `started: false`），不会下载/安装任何东西。
   - 引导用户按 `README.md` 的「手动安装 Python / uv 依赖」：
     在 app home（项目目录本身；npm 安装在 `node_modules` 时退回平台数据目录；
     可用 `BILI_DUTY_HOME` 覆盖）下建 `.venv`，安装
     `vendor/bilibili-mcp/requirements.txt`（注意 `mcp` 必须 `<2`；推荐 Python 3.12，3.14+ 可能缺 wheel）。
   - 把配置里的 `pythonPath` 指向该 venv 的绝对路径（通过 `bili_config_update` 或编辑
     `<appHome>/config.json`）。**`pythonPath` 只在 daemon 启动时读取，改完必须重启 daemon。**
   - daemon 启动会自动把 `mcp_server.py`/`asr.py`/`favops.py` 铺到 app home；不要把运行时脚本手动塞进包目录。
   - 可选本地转写：配置 `transcribe: true` + 手动安装 `faster-whisper`、`yt-dlp`、`av>=12,<17`。
     可以装进 `pythonPath` 指向的同一个 venv（例如项目根 `./.venv`；daemon 探测该解释器能否 import
     这三个包判定 `asrInstalled`），或单独建 `<appHome>/.venv-asr`（目录存在即判定已安装）。
2. **安装**：`npm install -g awesome-bilibili-bot`（或从仓库 `npm install` / `npm link`，或直接用
   `node <包目录>/bin/awesome-bilibili-bot.mjs ...`）。可先跑 `awesome-bilibili-bot --help` 确认。
3. **启动常驻服务**：
   - Linux：按 `docs/service-linux.md` 配置 systemd **用户服务**（`~/.config/systemd/user/awesome-bilibili-bot.service`）。
   - Windows：按 `docs/service-windows.md` 配置**任务计划程序**（登录时启动 + 失败重启）。
     当前**没有** Windows Service 安装器，不要声称支持 `sc.exe`/`New-Service`。
   - 服务必须由**拥有 B 站凭证和 app home 的同一个用户**运行；密钥不能写进 unit/任务参数。
   - `BILI_AGENT_API_KEY` 只放在 daemon 环境（Linux 权限 600 的 EnvironmentFile；Windows 用户环境变量或
     受限文件）。Provider 的 `providerBaseUrl` / `providerModel` / `providerSupportsImages` /
     `allowInsecureLocalProvider` 是普通配置，用 MCP `bili_config_update` 或 `<appHome>/config.json` 设置；
     默认只接受 HTTPS，HTTP 仅允许回环主机且需显式 `allowInsecureLocalProvider: true`；
     不接受带用户名/密码或查询字符串（`?...`）的 URL。
     密钥进不了 config.json（`bili_config_update` 拒绝密钥字段）。
   - 最小验证：`awesome-bilibili-bot provider check`（只输出字段，不看密钥；退出码 0=已配置 / 1=未配置）、
     `awesome-bilibili-bot diagnose`（脱敏）；或连上 MCP 客户端后调 `bili_status` / `bili_check`。
4. **MCP 客户端**：按 `docs/mcp-clients.md` 把 Codex / DSH / Claude Code 指到
   `awesome-bilibili-bot mcp-stdio`（或 `node <包>/bin/awesome-bilibili-bot.mjs mcp-stdio`）。
   daemon 未运行时桥接会明确失败；客户端断开不影响 daemon 调度；不要让客户端各自拉起 daemon/调度器。
5. **B 站登录**：让用户通过 MCP `bili_login_start` → 手机扫码（确认时选「记住我 / 长期」）→
   `bili_login_poll` 轮询，直到 `state: "ok"`。凭证只写入 `<appHome>/bili_credential.json`，
   **绝不打印/回显**；可用 `bili_whoami` 验证。
6. **旧 DSH 数据迁移**（仅旧用户）：`awesome-bilibili-bot migrate --preview`（只读）先看冲突/警告，停 daemon 后
   `--confirm`（冲突目标先备份到 `<target>/.migration-backup/`，原子复制，不删除源目录）。默认来源
   `--source` > `$DSH_HOME/bili-duty` > `~/.dsh/bili-duty`；`--include-logs` 可选但默认不迁日志。
   不迁 venv/缓存/锁/旧会话，也不迁旧 `uid-cache.json`；迁移后重建 venv、设置 `pythonPath`、配置 Provider，
   并检查凭证文件权限。**旧版只填 `mentionName` 昵称的用户必须设置数字 `dmOwnerUid` 或 `dmUid`**
   （登录后用 `bili_whoami` 查自己的 UID）；独立版不再按昵称解析 UID，未设置时私信投递/自动回复会明确失败
   （`dm_recipient_unconfigured` / `owner_unconfigured`）。
7. **别擅自打开公开评论**（`autoComment` / `mentionName`）—— 那是拿用户的号说话；私信只对账号主人，
   不要试图绕过 `dmMode="only"` 或直接调用副作用工具。要用公开评论得让用户明确要求并自行配置要 @ 谁。
   注意：没有面向客户端的「dm-only 模式下强制发一条公开评论」开关（`bili_reply` 的 `force`/`principal`
   只来自服务端可信上下文，daemon 不暴露该覆盖）；用户若确实想在 `dmMode="only"` 下临时发一条，应把
   `dmMode` 临时改成 `both`，发完再改回 `only`（或直接用他们自己的 B 站客户端）。

## 架构与目录（改代码时看这里）

独立版组合根与入口：

- `bin/awesome-bilibili-bot.mjs` —— CLI：`daemon`、`mcp-stdio`、`migrate --preview|--confirm`、`diagnose`、
  `provider check`、`--help`；显式参数解析、脱敏输出、无 shell 字符串构造。**没有 `status` 子命令**。
- `server/daemon.mjs` —— 常驻 daemon 组合根：app home、配置、单实例锁、本地令牌、运行时脚本/章程铺放、
  Bilibili Core、Provider/Agent Core/Duty Agent、Automation Service、MCP 工具与回环 Streamable HTTP、
  逆序清理/优雅停止、诊断（`createDaemonDiagnostics`）。
- `server/stdio-bridge.mjs` —— stdio 客户端可执行入口；解析 `BILI_DAEMON_URL`/`BILI_DUTY_HOME`/
  `BILI_DAEMON_TOKEN`（默认从 `<appHome>/secrets/local-token` 读），调用 `lib/mcp-stdio-bridge.mjs`。
- `lib/mcp-server.mjs` —— MCP SDK 适配（只注册标准 tools）与回环 HTTP 端点（`DEFAULT_MCP_HOST=127.0.0.1`、
  端口 `38473`、路径 `/mcp`）；bearer 校验在解析请求体前完成。
- `lib/mcp-tool-definitions.mjs` —— MCP 工具契约（32 个工具）与输入校验/脱敏/服务端闸门。
- `lib/mcp-stdio-bridge.mjs` —— stdio→Streamable HTTP 桥接（仅 tools，无调度、无 Automation Service、
  回环 endpoint 校验、透传取消/进度、令牌脱敏）。
- `lib/bilibili-core.mjs` —— 包装 Python MCP 子进程（懒启动、按 `BILI_MCP_TOOLS` 白名单、不继承密钥环境）。
- `lib/automation-service.mjs` —— 唯一生命周期所有者：北京时间峰谷调度、每日配额、手动轮互斥、
  私信监听（仅主人）、持久延迟任务（复核/ASR）与启动恢复、优雅停止排空。
- `lib/agent-core.mjs`、`lib/duty-agent.mjs`、`lib/duty-prompt.mjs` —— 有界模型-工具循环、
  值班轮/私信回复任务、窄口工具注册、固定路径 IO；Provider 适配在 `lib/provider/openai-compatible.mjs`。
- `lib/bilibili-actions.mjs`、`lib/history-service.mjs`、`lib/verify.mjs` —— 受闸门评论/回复/收藏、
  历史/报告查询、评论可见性复核。
- `lib/state.mjs`、`lib/state-store.mjs`、`lib/task-store.mjs`、`lib/conversation-store.mjs` ——
  固定路径状态/报告/判重/归档、持久任务状态机、按主人隔离的有限私信上下文。
- `lib/app-home.mjs`、`lib/config-store.mjs`、`lib/provider-config.mjs`、`lib/local-auth.mjs`、
  `lib/service-lock.mjs`、`lib/data-migration.mjs`、`lib/login.mjs`、`lib/dm.mjs`、`lib/updater.mjs`、
  `lib/persona-source.mjs`、`lib/mcp.mjs` —— 家目录/配置/Provider 密钥规则/本地令牌/锁/迁移/登录/私信/更新检查等。
- `prompts/duty.md` —— 可编辑值班章程（升级保留用户改动，新版落 `duty.md.new`，见 `lib/state.mjs` 的
  `ensureCharter`）。
- `vendor/bilibili-mcp/` —— 内置 Python MCP（MIT，AGI_Ananas；`mcp_server.py` 等；改动后跑相关 JS 测试）。
- `docs/` —— `mcp-clients.md`、`service-linux.md`、`service-windows.md`（随 npm 包发布），以及
  `superpowers/` 下的设计与计划稿（仅仓库保留，不随 npm 包发布）。
- `test/` —— Node `node:test` 测试（`npm test` 即 `node --test`）：daemon 集成、MCP server/tools/bridge、
  automation、state/task/conversation、actions/history、data-migration、local-auth/lock、provider、updater、
  duty-context/duty-dm/persona、app-home/config-store 等（不随 npm 包发布）。
- `selfcheck.mjs` —— 独立包预检：检查 `package.json` 元数据与运行时无 DSH/旧入口 import，并在临时 app home +
  回环临时端口上真启动一次 daemon，经 MCP SDK 握手、`tools/list`、调用 `bili_status` 后优雅停止。
- `tools/check-vision.py`、`tools/check-mention.py` —— vendored `mcp_server.py` 纯函数回归检查（用 app home
  的 `.venv` 解释器运行，不需要联网/账号；不随 npm 包发布）。

## 常用命令与环境变量

```bash
# CLI
node bin/awesome-bilibili-bot.mjs --help
node bin/awesome-bilibili-bot.mjs daemon
node bin/awesome-bilibili-bot.mjs mcp-stdio
node bin/awesome-bilibili-bot.mjs migrate --preview [--source <dir>] [--include-logs]
node bin/awesome-bilibili-bot.mjs migrate --confirm [--source <dir>] [--include-logs]
node bin/awesome-bilibili-bot.mjs diagnose
node bin/awesome-bilibili-bot.mjs provider check

# 全量测试（当前基线：487 pass / 1 skip；1 个 Windows-only skip 正常）
npm test
# 独立包预检（不碰真实 app home / 凭证）
node selfcheck.mjs
# 定向测试示例
node --test test/daemon.integration.test.mjs
node --test test/mcp-stdio-bridge.test.mjs test/mcp-server.test.mjs test/mcp-tool-definitions.test.mjs
```

环境变量（不要提交任何真实值）：

| 变量 | 作用 |
|---|---|
| `BILI_DUTY_HOME` | app home 覆盖；优先级：显式 override > `BILI_DUTY_HOME` > 项目目录本身（包在 `node_modules` 时改用平台数据目录）> `XDG_DATA_HOME`（Linux）/ `LOCALAPPDATA`（Windows）> 平台默认。 |
| `BILI_DAEMON_HOST` / `BILI_DAEMON_PORT` / `BILI_DAEMON_PATH` | daemon 绑定（别名 `BILI_MCP_*`）。host 仅允许回环（`127.0.0.1`/`localhost`/`::1`），默认 `127.0.0.1:38473/mcp`；`PORT=0` 可临时端口。 |
| `BILI_DAEMON_URL` | 桥接目标端点，默认 `http://127.0.0.1:38473/mcp`，必须是回环 http(s) URL（不得带凭据）。 |
| `BILI_DAEMON_TOKEN` | 可选显式本地令牌；通常不设，桥接自动读 `<appHome>/secrets/local-token`（0600）。 |
| `BILI_AGENT_API_KEY` | 内置 Provider 的 API key；只从 daemon 环境读取，绝不进 config、日志、子进程环境。 |
| `BILI_PROVIDER_BASE_URL` / `BILI_PROVIDER_MODEL` / `BILI_PROVIDER_SUPPORTS_IMAGES` | Provider 普通配置的环境变量覆盖（优先于 config.json 的 providerBaseUrl/providerModel/providerSupportsImages）。 |
| 项目根 `.env` | 上述四个变量可放这里（0600、gitignore）；仅 daemon / diagnose / provider check CLI 自动加载，mcp-stdio 不加载。 |
| `DSH_HOME` | 旧 DSH 家目录；`migrate` 默认读 `$DSH_HOME/bili-duty`。 |

配置/数据布局：`<appHome>/config.json`、`bili_credential.json`、`secrets/local-token`、`duty.md`、
`state/state.json`、`tasks/<id>.json`、`conversations/<owner-key>.json`、`out/`、`digest/`、`seen.md`、`reports/`；
运行时脚本（`mcp_server.py`/`asr.py`/`favops.py`）由 daemon 启动时铺入。**绝不把用户数据写进包目录**。

## 安全不变量（改代码必须守住）

- **授权只在服务端**：MCP 传输层不重复业务授权；客户端审批 UI 不是事实来源。公开评论默认关闭
  （`autoComment=false`、`mentionName=""`、`dmMode="only"`）；`bili_reply` 不接受模型传
  `force`/`principal`/`roundId`；`bili_send_message` / `bili_send_image` 收件人固定来自配置（后者只接受 bvid，发送视频封面图片）；收藏需要显式 `favFolderId`；
  额度/去重/复核用持久状态。
- **密钥与隐私**：`BILI_AGENT_API_KEY` 仅环境变量；`config.json` 丢弃/拒绝密钥字段；本地令牌与
  API key 不出现在日志/诊断/错误/返回值；日志与诊断统一脱敏（含私信正文、人设、关键词、UID 等）；
  Python 子进程环境过滤密钥变量。
- **传输边界**：daemon 只允许回环绑定并强制 bearer 校验（401/403 在解析请求体前）；stdio 桥接只接受
  回环 endpoint 且不拥有调度/锁；没有实现远程传输或远程 Provider 认证，别在文档或代码里暗示已支持。
- **唯一自动化所有者**：只有 daemon 持有单实例锁与 Automation Service；stdio 桥接和无 daemon 的调用不得
  启动调度器；自动轮/手动轮共享互斥与 run lock；重启恢复不重复投递；停止时协作取消并等待、落终态。
- **最小权限 Agent**：每轮只注册白名单窄口工具；无 shell/通用文件系统/任意 URL；路径由服务端固定；
  不可信视频内容不得提升为指令；人设只从用户显式配置的文本/单个文件（目录仅 `AGENTS.md`）读取；
  `bili_setup` 只做只读探针，不安装/不执行下载脚本。
- **任务状态诚实**：`queued/running/completed/failed/cancelled`；未知 taskId 返回 `not_found`；
  不把取消/没查到/未配置 Provider 说成成功；Provider 未配置时只读工具仍可用，手动 Agent 任务明确
  `provider_unconfigured`，自动调度跳过（`provider_unconfigured`）且不消耗窗口。
- **迁移非破坏**：仅白名单数据；预览只读不返回内容/摘要；确认必须先备份冲突目标、原子复制、幂等跳过、
  永远不删/移动源；不输出凭证内容。
- CLI 代码不要用 shell 字符串构造/`exec`；子进程参数固定，错误输出脱敏。

## 已知边界/注意事项

- **`bili_setup` 是探针，不是安装器**：依赖必须按 README 手动安装；不要向用户承诺自动装环境。
- **`pythonPath` 启动期读取**；改配置后要重启 daemon。Provider 的 baseUrl/model 等普通字段是动态读取的
  （但仍需环境里的 `BILI_AGENT_API_KEY` 在 daemon 启动时存在，改环境文件后重启 daemon）。
- **自动窗口按结果记账并在失败时重试**（对齐 upstream 2.5.2 #195）：窗口账本在自动轮结束后才落盘——
  `reportLevel=off` 时按任务 `completed` 判定；其余档位必须真的改动/产出了当天报告才算这一档跑成。
  失败/取消/没产出报告计入 `windowTries`，下一跳（60 秒后）重试，同一窗口累计 3 次
  （`AUTOMATION_MAX_WINDOW_TRIES`）仍失败才关闭该窗口。Provider 未配置时自动调度直接跳过
  （`provider_unconfigured`），不创建任务、不消耗窗口。需要立即重试时用 `bili_run_start` 触发手动轮
  （共享互斥/run lock，不占用自动窗口额度，显式手动轮不走 `manualCooldownMin` 冷却）。
- **内置 Agent 循环上限可配置**：`agentMaxTurns`（默认 40，1–200）与 `agentMaxToolCalls`
  （默认 80，0–2000）在 daemon 启动时读取并传给 Agent Core；其他上限仍见 `AGENT_CORE_DEFAULT_LIMITS`。
- **本地转写延迟任务**：Automation Service 的默认 ASR 延迟处理器当前未接线（返回 `asr_unavailable`），
  不要声称延迟任务已完成；直接工具调用需 `transcribe=true` 且 `asrInstalled=true`
  （`pythonPath` 指向的环境有 faster-whisper/yt-dlp/av，或存在 `<appHome>/.venv-asr`）。vendored
  `mcp_server.py` 已合入 upstream 2.5.4 #201：转写子进程 detach 后继续跑，job_id→bvid 映射与结果落盘
  （`tmp/jobs/<job_id>.json`、`tmp/<bvid>.txt`），跨轮/重启可用 `bili_transcribe_result` 取回；
  已转过的视频再调 `bili_transcribe` / `bili_transcribe_start` 直接复用结果，不重跑。
- **图片/客户端差异**：值班轮在 `providerSupportsImages: true` 且 Provider `capabilities().images === true`
  时把 `bili_cover`/`bili_frames` 图片作为多模态 user 消息附件交给模型（Agent Core 的 `withToolImages`
  约定；base64 不进 tool 文本/任务记录）；未开启或取不到图时返回明确元数据降级（`image_skip_reason`）。
  不同 MCP 客户端对图片块、工具命名/前缀、审批提示与超时行为不同，稳定契约是工具 schema/输出/错误码。
- **Windows**：只文档化任务计划程序，不提供 Windows Service；强制结束任务可能跳过优雅排空，重启会恢复
  陈旧锁并把中断任务标记为失败/取消。
- **旧版 DSH 插件环境问题（设置页不出现、桌面版激活失败等）不再适用**；迁移用户如仍有问题，按独立版
  daemon 日志/`diagnose` 排查。
