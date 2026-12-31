# Linux 常驻服务（systemd 用户服务）

本页把 `awesome-bilibili-bot daemon` 配置为 **systemd 用户服务**：登录后常驻、异常退出自动重启，
且服务进程以**拥有 B 站凭证与 app home 的同一个 Linux 用户**运行。

> 适用场景：需要峰谷定时刷、私信监听和后台任务的无人值守部署。
> 只让 MCP 客户端临时调用 B 站工具也必须先有常驻 daemon；`mcp-stdio` 只是桥接，不负责调度。
>
> 远程绑定默认关闭：daemon 默认只监听回环地址（默认 `127.0.0.1:38473`，MCP 路径 `/mcp`）。
> 非回环 `BILI_DAEMON_HOST` 默认拒绝，只有显式设置 `BILI_DAEMON_ALLOW_REMOTE=1`（例如 Docker / 内网 HTTP MCP 场景）才允许绑定 `0.0.0.0` / 内网 IP，且仍强制 bearer 令牌校验；不要暴露到公网（需要时请加 TLS 反代）。

## 1. 准备

以下命令以普通用户身份执行，假设：

- 仓库/安装目录：`~/awesome-bilibili-bot`（可以是任意绝对路径，`<PKG_DIR>` 指代它）
- Node.js ≥ 22：用 `command -v node` 查真实路径（下文以 `/usr/bin/node` 为例）
- app home：默认就是**项目目录本身**（例如 `~/awesome-bilibili-bot`）；只有 npm 安装到 `node_modules` 时才退回
  `$XDG_DATA_HOME/awesome-bilibili-bot`（默认 `~/.local/share/awesome-bilibili-bot`）。可用 `BILI_DUTY_HOME` 显式覆盖

先确认：

```bash
node --version                 # 需要 v22 或更高
command -v node                # 记下绝对路径，systemd 用户服务不一定加载 nvm/fnm 的 PATH
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs --help
```

不要直接写 `ExecStart=/usr/bin/env node ...` 或 `node ...`：systemd 用户服务环境的 `PATH` 往往比交互 shell 小，
nvm/fnm 等版本管理器安装的 node 请写它的绝对路径。

### 手动安装 Python / uv 依赖（必读）

本产品**没有**早期版本设置页里的自动安装器；`bili_setup` 只是只读就绪探针，不会安装任何包。
主运行时依赖 `vendor/bilibili-mcp/requirements.txt`，需要 Python 3.10+（仓库实践推荐 3.12；3.14+ 可能缺少部分依赖的 wheel），
并在**项目目录**下建 `./.venv`（app home 默认就是项目目录本身；如用 `BILI_DUTY_HOME` 自定义，按下面对应路径调整）：

```bash
cd ~/awesome-bilibili-bot

# 方式 A：有 uv（可用单个二进制）
uv venv --seed --python 3.12 .venv
uv pip install --python .venv/bin/python -r vendor/bilibili-mcp/requirements.txt

# 方式 B：只有系统 Python
python3 -m venv .venv
.venv/bin/python -m pip install -r vendor/bilibili-mcp/requirements.txt
```

`requirements.txt` 里有 `bilibili-api-python`、`aiohttp`、`mcp`（**必须 <2**）、`qrcode[pil]`、`Pillow`。
安装完成后，用同一个解释器验证：

```bash
./.venv/bin/python -c 'import bilibili_api, mcp, qrcode, PIL; print("imports ok")'
```

把 `pythonPath` 指到这个 venv 的解释器（**绝对路径**）。直接编辑 `<appHome>/config.json` 时内容如下
（不需要 `patch` 包装）；也可以在 daemon 运行后通过 MCP `bili_config_update` 更新
（工具参数为 `{ "patch": { "pythonPath": "..." } }`）：

```json
{
  "pythonPath": "/home/<user>/awesome-bilibili-bot/.venv/bin/python"
}
```

> `pythonPath` 只在 daemon 启动时读取；改完后需要重启 daemon。`bili_setup` 会用这个解释器检查
> `mcp_server.py` 是否已铺到 app home、Python 是否可执行、以及 `import mcp, bilibili_api` 是否成功；
> 它只报告结果，不负责安装。

可选：本地转写（`transcribe: true`）使用独立环境 `<appHome>/.venv-asr`，daemon 以该目录是否存在判定
`asrInstalled`。需要手动安装（依赖约束见 `lib/asr.py` 顶部说明）：

```bash
uv venv --seed --python 3.12 "$APP_HOME/.venv-asr"
uv pip install --python "$APP_HOME/.venv-asr/bin/python" \
  faster-whisper yt-dlp 'av>=12,<17'
# 可选：预热 Whisper 模型（模型缓存放在 app home 的 .hf-cache）
HF_ENDPOINT=https://hf-mirror.com HF_HOME="$APP_HOME/.hf-cache" HF_HUB_DISABLE_XET=1 \
  "$APP_HOME/.venv-asr/bin/python" -c 'from faster_whisper import WhisperModel; WhisperModel("small")'
```

首次使用转写前重启一次 daemon，让运行时脚本（`mcp_server.py`、`asr.py`、`favops.py`）重新铺到 app home。

### 迁移旧 DSH 数据（仅旧用户）

确认旧数据目录（默认 `$DSH_HOME/bili-duty`，未设置 `DSH_HOME` 时为 `~/.dsh/bili-duty`）。
**预览只读**，不会创建目录或写入文件：

```bash
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs migrate --preview
# 指定来源或同时迁移白名单日志
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs migrate --preview \
  --source "/path/to/old/bili-duty" --include-logs
```

输出包含 `source`/`target`、`files: N`、每个文件的动作（`copy` / `skip-identical` /
`backup-and-copy`）、`conflicts: N` 和 `warnings`。确认无误后**先停掉旧服务或本 daemon**，再执行：

```bash
systemctl --user stop awesome-bilibili-bot 2>/dev/null || true
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs migrate --confirm
```

`--confirm` 只复制白名单数据（配置、B 站凭证、章程、判重表、日报/归档/报告、私信状态、运行状态等）；
冲突目标先备份到 `<target>/.migration-backup/<时间戳>-<随机>/`，每个文件原子复制；已相同的跳过；
**不会删除或移动源目录**；任何单文件失败会记入 `errors` 且命令退出码为 1。凭证内容不会打印。
运行脚本、虚拟环境、缓存、锁、DSH 会话指针不迁移。

迁移后请检查：

1. 新 app home 里重新建好 Python venv（旧 `.venv` 不迁移），并把 `pythonPath` 指向新解释器；
2. 旧配置里的 `providerBaseUrl` / `providerModel` 若为空或是旧 DSH 字段，请按下面配置内置 Provider；
3. **设置数字私信收件人 UID**（`dmOwnerUid` 或 `dmUid`）：独立版不再按昵称（`mentionName`）解析 UID，
   旧版只填昵称的用户迁移后私信投递/自动回复会明确失败（`dm_recipient_unconfigured` /
   `owner_unconfigured`）。登录后用 `bili_whoami` 查看自己的 UID，再通过 MCP `bili_config_update`
   （`{ "patch": { "dmOwnerUid": 123456 } }`）或 `<appHome>/config.json` 设置；迁移不复制旧的
   `uid-cache.json`；
4. 检查 `<appHome>/bili_credential.json` 权限（迁移是复制文件，不保证目标 ACL/权限已收紧）：
   `chmod 600 "$APP_HOME/bili_credential.json"`；
5. 旧 DSH 的 `dshBin`、`headlessProfile`、`overlayMcp`、`workspace` 等字段不再参与独立版运行。

## 2. 密钥与用户环境文件（权限 600）

**不要把任何密钥写进 unit 文件。** `BILI_AGENT_API_KEY` 只从用户环境文件读取，该文件只允许当前用户读：

```bash
install -d -m 700 "$HOME/.config/awesome-bilibili-bot"
# 创建空文件并立即收紧权限
install -m 600 /dev/null "$HOME/.config/awesome-bilibili-bot/env"
```

编辑 `~/.config/awesome-bilibili-bot/env`（示例，值是占位符）：

```dotenv
# 内置 Agent Provider 的 API key；只在这里（daemon 环境）设置，不写入 config.json
BILI_AGENT_API_KEY=replace-with-your-provider-api-key
# 可选：使用自定义 app home（默认就是项目目录 ~/awesome-bilibili-bot；EnvironmentFile 内请写绝对路径，不用 %h）
# BILI_DUTY_HOME=/home/<user>/awesome-bilibili-bot
# 可选：改端口（默认只允许回环地址；改后客户端 BILI_DAEMON_URL 要同步）
# BILI_DAEMON_PORT=38473
```

确认权限：

```bash
chmod 600 "$HOME/.config/awesome-bilibili-bot/env"
ls -l "$HOME/.config/awesome-bilibili-bot/env"   # 应为 -rw-------
```

本地 MCP bearer 令牌不需要放进这个文件：daemon 启动时会在 `<appHome>/secrets/local-token` 自动生成
（目录 0700、文件 0600），桥接进程直接读同一个文件；**绝不要打印或提交令牌**。

## 3. systemd 用户 unit

创建 `~/.config/systemd/user/awesome-bilibili-bot.service`（把 `<user>`、`<PKG_DIR>`、node 路径换成实际值）：

```ini
[Unit]
Description=awesome-bilibili-bot resident MCP daemon
Documentation=https://github.com/Starcrackeriii/awesome-bilibili-bot

[Service]
Type=simple
# 仓库/安装目录（工作目录不影响 app home，但显式指定便于排查）
WorkingDirectory=%h/awesome-bilibili-bot
# app home：默认就是项目目录本身（WorkingDirectory）；如需自定义再设 BILI_DUTY_HOME
# Environment=BILI_DUTY_HOME=/home/<user>/awesome-bilibili-bot
# BILI_AGENT_API_KEY 等密钥只来自权限 600 的用户环境文件（不要在 unit 里写密钥）
EnvironmentFile=%h/.config/awesome-bilibili-bot/env
# 使用 node 的绝对路径，不依赖 systemd 的最小 PATH
ExecStart=/usr/bin/node %h/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs daemon
# 异常退出自动重启；正常 SIGTERM 停止（exit 0）不重启
Restart=on-failure
RestartSec=5
# SIGTERM 让 daemon 先停止调度、协作取消并排空活动任务、关闭 HTTP 与 Python 子进程、释放锁
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=default.target
```

说明：

- `Environment=BILI_DUTY_HOME=%h/.local/share/awesome-bilibili-bot` 与默认路径一致；若你设了 `XDG_DATA_HOME`
  或想把数据放在别处，改这一行，并在 `~/.config/awesome-bilibili-bot/env` 与客户端配置里同步。
- `EnvironmentFile=%h/.config/awesome-bilibili-bot/env` 是必需的（请按上一节创建）；如果暂时不配置 Provider
  key、只想先启动服务，保留一个空的 600 文件即可（daemon 会以 `provider: unconfigured` 正常启动，
  只读工具可用，手动任务会以 `provider_unconfigured` 失败，自动调度直接跳过且不消耗窗口）。
- `Restart=on-failure` 不会在正常停止时重启；`RestartSec=5` 避免崩溃后忙等。
- `TimeoutStopSec=30` 给自动化停止/排空留出时间（daemon 内部停止超时约 5 秒，加清理足够）。
- 不要用 `KillMode=process` 或 `SIGKILL` 直接杀；按正常 `systemctl --user stop` 走优雅停止。

## 4. 启用、启动、停止与日志

```bash
# 让用户服务在未登录/开机时就运行（可选；需要它随系统启动时执行）
loginctl enable-linger "$USER"

systemctl --user daemon-reload
systemctl --user enable --now awesome-bilibili-bot
systemctl --user status awesome-bilibili-bot --no-pager
```

查看日志（daemon 的 CLI logger 把脱敏后的 info/warn/error 写到 stderr，由 journald 收集）：

```bash
journalctl --user -u awesome-bilibili-bot -f
journalctl --user -u awesome-bilibili-bot -n 100 --no-pager
```

正常启动时 journal/stderr 会看到类似：

```text
info: daemon listening on http://127.0.0.1:38473/mcp
```

以及脱敏的 setup hints（MCP 桥接命令、本地令牌存放位置、Provider 是否已配置；不会输出令牌/API key）。
如果 38473 被占用，daemon 会以 `cannot bind 127.0.0.1:38473: address already in use` 失败并由
`Restart=on-failure` 重试；请先排查占用或通过 `BILI_DAEMON_PORT` 改端口（客户端同步 `BILI_DAEMON_URL`）。
同一 app home 只允许一个 daemon（单实例锁）；第二个会明确失败 `another daemon is already running`。

停止与重启：

```bash
systemctl --user stop awesome-bilibili-bot       # 优雅停止：停止调度/私信/延迟任务，排空，释放锁
systemctl --user restart awesome-bilibili-bot    # 修改 env/config（pythonPath 等）后重启
systemctl --user disable --now awesome-bilibili-bot
```

停止时：

- daemon 先阻止新任务，协作取消在途任务并等待排空；仍未完成的活动任务落为 `cancelled`（不会伪造 `completed`）；
- 然后关闭 HTTP MCP、Python 子进程并释放服务锁；
- 进程异常退出留下的陈旧锁会在下次启动时按 PID 存活/超时回收；
- 被中断的运行中任务在下次启动时标记为 `failed/interrupted`，不会重复执行已发送的私信。

## 5. B 站登录与 Provider 配置

通过已接入的 MCP 客户端（见 [mcp-clients.md](mcp-clients.md)）完成，不要把凭证写进文件模板或仓库：

1. **扫码登录**：调用 `bili_login_start` 得到 `key` 与 `url`（如登录服务支持还可能有 `qr`），
   用 B 站 App 扫码并确认（选「记住我 / 长期」）；轮询 `bili_login_poll({ "key": "..." })` 直到
   `state: "ok"`。凭证只写入 `<appHome>/bili_credential.json`（登录时自动收紧权限），工具结果不返回凭证。
   可用 `bili_whoami` 确认登录身份。
2. **Provider 配置**：`BILI_AGENT_API_KEY` 已在环境文件中；base URL / model / 图片能力属于普通配置，
   推荐用 MCP `bili_config_update` 写入（`patch` 包装是工具参数要求的必填外层）：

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

   也可以停 daemon 后直接编辑 `<appHome>/config.json`；此时字段不需要 `patch` 包装，直接写：

   ```json
   {
     "providerBaseUrl": "https://api.example.com/v1",
     "providerModel": "your-model-name",
     "providerSupportsImages": false,
     "allowInsecureLocalProvider": false
   }
   ```

   - 内置 Provider 是 OpenAI-compatible chat-completions API；`providerBaseUrl` 默认要求 `https://`，
     适配器会自动补 `/chat/completions`（已带则不重复）。
   - 仅当显式 `allowInsecureLocalProvider: true` 时，才允许 `http://localhost`、`http://127.0.0.1`、
     `http://[::1]` 这类本机测试端点；其他 `http` 一律视为无效。
   - 密钥字段（`apiKey`、`token`、`BILI_AGENT_API_KEY` 等）写不进 `config.json`，`bili_config_update` 会拒绝。
   - 未配置 Provider 时 daemon 仍可启动，只读 MCP 工具正常；`bili_run_start` 手动任务会明确以
     `provider_unconfigured` 失败；自动调度直接跳过（`provider_unconfigured`），不创建任务、不消耗窗口。
   - 修改环境文件或 `pythonPath` 后执行 `systemctl --user restart awesome-bilibili-bot`。

## 6. 状态、自检与诊断

CLI **没有** `status` 子命令。查看方式：

```bash
# 脱敏诊断输出（版本、provider 状态、config 脱敏视图、自动化、最近任务、duty.log 尾部等；可随时运行）
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs diagnose

# Provider 配置检查：只打印 configured/baseUrl/model/supportsImages，退出码 0=已配置，1=未配置
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs provider check
```

通过 MCP 客户端调用：

| 工具 | 用途 |
|---|---|
| `bili_status` | 版本、平台、Provider 状态（`configured`/`reasons`，不返回 key）、脱敏配置、登录/运行脚本/ASR 标志、自动化状态、最近任务 |
| `bili_check` | 逐项检查配置、Python、运行时脚本、B 站登录、Provider |
| `bili_selfcheck` | 在 check 基础上附带 daemon/任务存储状态 |
| `bili_diagnose` | 与 CLI `diagnose` 同口径的脱敏诊断文本 |
| `bili_setup` | 只读就绪探针：检查运行时脚本、Python 与 `import mcp, bilibili_api`，不安装任何东西 |
| `bili_verify` | 复核最近发过的评论是否公开可见 |

`bili_setup` 的返回会明确写出 `probeOnly: true`、`started: false`；依赖缺失时按第 1 节手动安装。
`bili_diagnose`/CLI `diagnose` 会遮蔽令牌、API key、凭证字段、私信正文和隐私配置；不要把原始
`config.json` 或环境文件贴到公开 issue。

## 7. 迁移预览与确认（摘要）

```bash
# 只读预览（不创建目录、不写文件）
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs migrate --preview \
  [--source "$DSH_HOME/bili-duty"] [--include-logs]

# 先停服务，再确认迁移（冲突目标先备份，原子复制，不删除源文件）
systemctl --user stop awesome-bilibili-bot
node ~/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs migrate --confirm \
  [--source "$DSH_HOME/bili-duty"] [--include-logs]
systemctl --user start awesome-bilibili-bot
```

默认来源优先级：`--source` > `$DSH_HOME/bili-duty` > `~/.dsh/bili-duty`；目标为当前 app home
（`BILI_DUTY_HOME` 或平台默认目录）。预览来源不存在时只给 warning 且退出码 0；`--confirm` 有错误时
退出码 1。重复执行是幂等的（相同文件跳过）。迁移不包含 venv/缓存/锁/旧 DSH 会话；完成后按第 1 节
重建 Python 环境并设置 `pythonPath`，并确认凭证文件权限已收紧。

## 8. 关于远程访问与安全边界

- 默认只监听 `127.0.0.1`；非回环 `BILI_DAEMON_HOST` 默认在启动时被拒绝，只有显式设置
  `BILI_DAEMON_ALLOW_REMOTE=1` 后才允许绑定 `0.0.0.0` / 内网 IP（如 Docker 部署），HTTP MCP 仍需 bearer 令牌；
  只建议在可信内网使用，公网请加 TLS 反代；不提供远程 Provider 认证。
- Streamable HTTP 端点要求本地 bearer 令牌；令牌在 `<appHome>/secrets/local-token`，权限 0600；
  桥接进程自动读取，不要写进 unit/客户端配置或日志。
- `BILI_AGENT_API_KEY` 只在 daemon 环境文件中；`config.json` 不含密钥；日志/诊断/状态输出会脱敏。
- 服务以你的用户运行，能读写你的 app home；请确保 `~/.config/awesome-bilibili-bot/env`、app home 的
  `secrets/` 和 `bili_credential.json` 不对其他用户可读。
- 公开评论默认关闭；私信只响应配置的账号主人；写操作均由服务端闸门和额度/去重保护，
  与 MCP 客户端审批 UI 无关。
