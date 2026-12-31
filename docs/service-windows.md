# Windows 常驻服务（任务计划程序 Task Scheduler）

本页把 `awesome-bilibili-bot daemon` 配置为 **Windows 任务计划程序（Task Scheduler）** 任务：
在**用户登录时**启动，并在失败时自动重启。

> **说明**：当前版本**没有**提供 Windows Service（`sc.exe create` / `New-Service`）安装器或服务包装器；
> 本文只使用任务计划程序，不声称支持 Windows Service。
>
> 远程绑定默认关闭：daemon 默认只监听回环地址（默认 `127.0.0.1:38473`，MCP 路径 `/mcp`）；
> 非回环 `BILI_DAEMON_HOST` 默认拒绝，只有显式设置 `BILI_DAEMON_ALLOW_REMOTE=1`（例如 Docker / 内网 HTTP MCP 场景）才允许绑定 `0.0.0.0` / 内网 IP，且仍强制 bearer 令牌校验；不要把端口直接暴露到公网。
>
> 任务必须以**拥有 B 站凭证与 app home 的同一个 Windows 用户**运行；不要用 SYSTEM 或其他账户，
> 否则读不到用户目录下的凭证、令牌与环境变量。

## 1. 准备

假设：

- 仓库/安装目录：`C:\Users\<user>\awesome-bilibili-bot`（或 npm 全局安装位置
  `C:\Users\<user>\AppData\Roaming\npm\node_modules\awesome-bilibili-bot`；下文用 `<PKG_DIR>` 指代）
- Node.js ≥ 22：在 PowerShell/CMD 中执行 `where.exe node` 记下真实路径（下文以
  `C:\Program Files\nodejs\node.exe` 为例）
- app home 默认就是**项目目录本身**（例如 `C:\Users\<user>\awesome-bilibili-bot`；npm 全局安装到
  `node_modules` 时才退回 `%LOCALAPPDATA%\awesome-bilibili-bot`）。可用 `BILI_DUTY_HOME` 显式覆盖
- 先手动验证一次入口：

```powershell
node --version
& "C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" --help
```

### 手动安装 Python / uv 依赖（必读）

本产品**不包含**早期版本设置页的自动安装器；`bili_setup` 只做只读就绪检查，不会安装依赖。
请手动创建虚拟环境并安装 `vendor\bilibili-mcp\requirements.txt`（Python 3.10+，推荐 3.12；
3.14+ 可能缺少部分依赖的 wheel）：

```powershell
$env:APP_HOME = "$env:LOCALAPPDATA\awesome-bilibili-bot"
New-Item -ItemType Directory -Force $env:APP_HOME | Out-Null

# 方式 A：有 uv（单个 exe；可用 winget/官方安装包安装，或放置一份 uv.exe 并在 PATH 中）
uv venv --seed --python 3.12 "$env:APP_HOME\.venv"
uv pip install --python "$env:APP_HOME\.venv\Scripts\python.exe" `
  -r "C:\Users\<user>\awesome-bilibili-bot\vendor\bilibili-mcp\requirements.txt"

# 方式 B：只有系统 Python
python -m venv "$env:APP_HOME\.venv"
& "$env:APP_HOME\.venv\Scripts\python.exe" -m pip install `
  -r "C:\Users\<user>\awesome-bilibili-bot\vendor\bilibili-mcp\requirements.txt"

# 验证（requirements.txt 包含 bilibili-api-python / aiohttp / mcp<2 / qrcode[pil] / Pillow）
& "$env:APP_HOME\.venv\Scripts\python.exe" -c "import bilibili_api, mcp, qrcode, PIL; print('imports ok')"
```

把 `pythonPath` 设为 venv 的绝对路径（推荐先写进 `<appHome>\config.json`，或在 daemon 运行后通过
MCP `bili_config_update` 更新；直接编辑 `config.json` 时内容如下，不需要 `patch` 包装）：

```json
{
  "pythonPath": "C:\\Users\\<user>\\AppData\\Local\\awesome-bilibili-bot\\.venv\\Scripts\\python.exe"
}
```

`pythonPath` 只在 daemon 启动时读取；修改后要重启 daemon（结束任务再启动，或重启任务计划任务）。
运行时脚本 `mcp_server.py`、`asr.py`、`favops.py` 会在 daemon 启动时自动铺到 app home；
`bili_setup` 只检查它们、Python 可执行性与 `import mcp, bilibili_api`，不会安装任何东西。

可选本地转写环境同样放在 `<appHome>\.venv-asr`（daemon 以该目录是否存在判定 `asrInstalled`）：

```powershell
uv venv --seed --python 3.12 "$env:APP_HOME\.venv-asr"
uv pip install --python "$env:APP_HOME\.venv-asr\Scripts\python.exe" `
  faster-whisper yt-dlp "av>=12,<17"
# 可选：预热 Whisper 模型（缓存放在 <appHome>\.hf-cache）
$env:HF_ENDPOINT = "https://hf-mirror.com"
$env:HF_HOME = "$env:APP_HOME\.hf-cache"
$env:HF_HUB_DISABLE_XET = "1"
& "$env:APP_HOME\.venv-asr\Scripts\python.exe" -c `
  "from faster_whisper import WhisperModel; WhisperModel('small')"
```

建好转写环境后重启 daemon，并在配置里显式设置 `transcribe: true`。

### 迁移旧 DSH 数据（仅旧用户）

旧数据来源默认是 `%DSH_HOME%\bili-duty`（未设置 `DSH_HOME` 时是 `%USERPROFILE%\.dsh\bili-duty`）。
**预览只读**：

```powershell
& "C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" `
  migrate --preview
# 可选：指定来源、包含白名单日志
& "C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" `
  migrate --preview --source "D:\old\bili-duty" --include-logs
```

确认后先停止本 daemon 任务，再执行 `migrate --confirm`（冲突目标会先备份到
`<target>\.migration-backup\<时间戳>-<随机>\`，原子复制，不删除/移动源目录；有错误时退出码为 1）：

```powershell
# 如任务已创建：先结束任务（见下文“停止”）
& "C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" `
  migrate --confirm --source "D:\old\bili-duty"
```

迁移不会复制 `.venv` / `.venv-asr` / 缓存 / 锁 / 旧 DSH 会话，也不复制旧的 `uid-cache.json`。完成后请：

1. 按上一节重建新 venv，设置 `pythonPath`（Windows 路径用 `.venv\Scripts\python.exe`）；
2. 配置内置 Provider（见第 4 节）—— 旧 DSH 的 `modelProvider`/`modelName`/`dshBin` 等不再生效；
3. **设置数字私信收件人 UID**（`dmOwnerUid` 或 `dmUid`）：独立版不再按昵称（`mentionName`）解析 UID，
   旧版只填昵称的用户迁移后私信投递/自动回复会明确失败（`dm_recipient_unconfigured` /
   `owner_unconfigured`）。登录后用 `bili_whoami` 查看自己的 UID，再通过 MCP `bili_config_update`
   （`{ "patch": { "dmOwnerUid": 123456 } }`）或 `<appHome>\config.json` 设置；
4. 收紧迁移过来的凭证文件权限（迁移只复制文件，不保证目标 ACL 已收紧）：

```powershell
$cred = "$env:LOCALAPPDATA\awesome-bilibili-bot\bili_credential.json"
icacls "$cred" /inheritance:r /grant:r "${env:USERNAME}:F"
```

5. 启动 daemon 后验证 `bili_whoami` / `bili_status`。

## 2. 密钥与环境变量（不要写进任务或仓库）

daemon 需要 `BILI_AGENT_API_KEY`（内置 Agent Provider 的 API key）。**不要把密钥写进任务计划程序的
“参数”字段、仓库文件或示例脚本。** 二选一：

### 方式 A：用户环境变量（最简单）

在**当前用户**的环境变量中设置（PowerShell）：

```powershell
# 写入 HKCU\Environment；只对之后新启动的进程（含重新登录后的任务计划任务）生效
setx BILI_AGENT_API_KEY "replace-with-your-provider-api-key"
```

- 设置后重新登录 Windows，或重启任务计划任务（现有终端/资源管理器不会自动刷新环境）。
- 不要在共享机器上使用；用户环境变量对当前用户的其他进程可读。
- 清除：`reg delete HKCU\Environment /v BILI_AGENT_API_KEY /f`（或系统属性 → 环境变量界面删除）。
- 默认 app home 就是项目目录本身（例如 `C:\Users\<user>\awesome-bilibili-bot`；只有 npm 安装在
  `node_modules` 时才退回 `%LOCALAPPDATA%\awesome-bilibili-bot`）。如果使用自定义 app home，也可以设置用户环境变量
  `BILI_DUTY_HOME`（例如 `setx BILI_DUTY_HOME "D:\bili-scroll-data"`）。

### 方式 B：受限文件 + 启动包装脚本

把密钥单独放在只有当前用户可读的文件里，由任务调用的 `.cmd` 包装脚本读入内存后传给 node：

```powershell
$secrets = "C:\Users\<user>\awesome-bilibili-bot\secrets"
New-Item -ItemType Directory -Force $secrets | Out-Null
# 目录/文件仅当前用户可访问
icacls $secrets /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F"
# 文件内容只放 key 本身（一行，不要写 BILI_AGENT_API_KEY= 前缀）
Set-Content -Path "$secrets\provider.key" -Value "replace-with-your-provider-api-key" -NoNewline -Encoding ascii
icacls "$secrets\provider.key" /inheritance:r /grant:r "${env:USERNAME}:F"
```

在仓库**之外**（例如 `%LOCALAPPDATA%\awesome-bilibili-bot\start-daemon.cmd`）创建启动脚本，按需修改路径：

```bat
@echo off
setlocal
set "APP_HOME=C:\Users\<user>\awesome-bilibili-bot"
if exist "%APP_HOME%\secrets\provider.key" (
  set /p BILI_AGENT_API_KEY=<"%APP_HOME%\secrets\provider.key"
)
cd /d "C:\Users\<user>\awesome-bilibili-bot"
"C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" daemon >> "%APP_HOME%\daemon.log" 2>&1
exit /b %ERRORLEVEL%
```

这样任务里只需要指向这个 `.cmd`，密钥既不在任务参数里也不在工作目录里；`daemon.log` 用于查看
stderr/stdout（CLI logger 本身已脱敏，但仍请勿把日志原样公开）。如果想用用户环境变量，把 `set /p`
那段删掉即可。注意包装脚本里的 `APP_HOME` 只用于定位密钥文件和日志；如果通过用户环境变量设置了自定义
`BILI_DUTY_HOME`，请让 `APP_HOME`（或脚本里显式 `set "BILI_DUTY_HOME=..."`）指向同一个 daemon app home，
否则日志/密钥文件位置会和 daemon 实际数据目录不一致。

本地 MCP bearer 令牌不需要在这里配置：daemon 启动时自动生成到 `<appHome>\secrets\local-token`
（与 `secrets\provider.key` 分开），由 stdio 桥接进程自动读取；**不要打印或复制它**。

## 3. 创建任务计划程序任务（登录时启动 + 失败重启）

1. 打开 **任务计划程序（Task Scheduler）** → 右侧 **创建任务（Create Task…）**（不要用“创建基本任务”）。
2. **常规（General）**：
   - 名称：`awesome-bilibili-bot daemon`（或自定）。
   - 选择 **只在用户登录时运行（Run only when user is logged on）**。
   - 使用运行 daemon 的**同一个用户**；一般不需要“使用最高权限运行”。
3. **触发器（Triggers）** → **新建（New…）**：
   - 开始任务：**登录时（At log on）**。
   - 指定：**特定用户（Specific user）** → 选择拥有凭证/app home 的用户。
   - 勾选“启用”，确定。
4. **操作（Actions）** → **新建（New…）**：
   - 操作：**启动程序（Start a program）**。
   - **程序或脚本**：`C:\Program Files\nodejs\node.exe`（`where.exe node` 的真实路径）。
   - **添加参数**：
     `"C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" daemon`
     （如果使用方式 B 的包装脚本，这里改为：程序 `cmd.exe`，参数 `/c "C:\Users\<user>\AppData\Local\awesome-bilibili-bot\start-daemon.cmd"`。）
   - **起始于（可选）**：`C:\Users\<user>\awesome-bilibili-bot`。
   - 确定。
5. **设置（Settings）**：
   - 勾选 **“如果任务失败，按以下频率重新启动”**：例如每 **1 分钟**，尝试 **3** 次
     （可按需增大；任务计划程序的失败重启次数有上限，持续崩溃请看日志并修复，而不是无限重试）。
   - **取消勾选**“如果任务运行时间超过以下时间，停止任务”（重要：daemon 需要长期运行）。
   - **如果任务已经在运行，则新实例应用于**：选择 **不启动新实例（Do not start a new instance）**。
6. **条件（Conditions）**：如使用笔记本，取消勾选“只有在计算机使用交流电源时才启动任务”和
   “如果计算机改用电池电源，则停止”；唤醒/网络条件不是必须的。
7. 保存任务。右键任务 → **运行（Run）** 做一次手动测试。
8. 打开任务计划程序查看任务：状态应为 **“正在运行”**；长运行任务在运行中的“上次运行结果”通常显示
   **`0x41301`**（The task is currently running，**正常**）。`0x0` 只表示最近一次运行已正常退出
   （例如你手动停止或前台测试退出后），不是 daemon 运行中的预期值。然后用 MCP 客户端调用
   `bili_status` 确认 daemon 正常（见第 5 节）。

> 任务只在用户登录后运行；本仓库当前不提供“未登录/开机即运行”的 Windows Service 安装方式。

## 4. 登录与 Provider 配置

完成扫码登录和内置 Provider 配置需要连接 MCP 客户端（见 [mcp-clients.md](mcp-clients.md)）；
也可以在首次配置时先手动运行 daemon（在终端执行 `node ... daemon`，Ctrl+C 优雅停止）再接入客户端：

1. **B 站扫码登录**：`bili_login_start` 返回 `key` + `url`（以及可选的 `qr` 图片），用 B 站 App
   扫码并确认（选「记住我 / 长期」）；再调用 `bili_login_poll({ "key": "..." })` 直到 `state: "ok"`。
   凭证只写入 `<appHome>\bili_credential.json` 并尽力收紧为当前用户可读；工具结果不返回凭证内容。
   用 `bili_whoami` 确认登录身份。
2. **内置 Provider 配置**：`providerBaseUrl`、`providerModel`、`providerSupportsImages`、
   `allowInsecureLocalProvider` 放在 `<appHome>\config.json`，推荐通过 MCP `bili_config_update` 更新
   （工具参数必须带 `patch` 包装，顶层 `additionalProperties: false`，不能直接传裸字段对象）：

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

   如果停掉 daemon 后直接编辑 `<appHome>\config.json`，则直接写以下字段（不需要 `patch` 包装）：

   ```json
   {
     "providerBaseUrl": "https://api.example.com/v1",
     "providerModel": "your-model-name",
     "providerSupportsImages": false,
     "allowInsecureLocalProvider": false
   }
   ```

   - 内置 Provider 是 OpenAI-compatible chat-completions API；`providerBaseUrl` 默认必须 `https://`，
     适配器会自动补 `/chat/completions`（已带则不重复）。
   - 只有显式 `allowInsecureLocalProvider: true` 时，才允许 `http://localhost`、`http://127.0.0.1`、
     `http://[::1]` 本机测试端点；其他 `http` 无效。
   - 密钥（`apiKey`/`token`/`BILI_AGENT_API_KEY`）不能写进 `config.json`，`bili_config_update` 会拒绝。
   - `BILI_AGENT_API_KEY` 通过第 2 节的用户环境变量或受限文件提供；修改后需要重新启动 daemon 任务，
     使新环境生效。
   - Provider 未配置时 daemon 仍能启动，只读 MCP 工具正常；手动轮任务会明确以
     `provider_unconfigured` 失败；自动调度直接跳过（`provider_unconfigured`），不创建任务、不消耗窗口。

## 5. 启动、停止、状态与日志

**启动**

- 用户登录时由任务计划程序自动启动。
- 手动启动：任务计划程序右键任务 → **运行**，或：

```powershell
schtasks.exe /Run /TN "awesome-bilibili-bot daemon"
```

**停止**

- 任务计划程序右键任务 → **结束（End）**，或：

```powershell
schtasks.exe /End /TN "awesome-bilibili-bot daemon"
```

- 任务计划程序的“结束”（或 `schtasks /End`）会终止任务进程，属于**强制停止**，可能来不及走
  daemon 的优雅停止流程（停止调度、协作取消在途任务、关闭 HTTP/Python 子进程、释放锁）。
  请尽量避免在公开评论或私信发送途中结束任务；如要测试优雅停止，可在前台终端运行
  `node ...\bin\awesome-bilibili-bot.mjs daemon`，用 `Ctrl+C` 触发 `SIGINT` 优雅停止。
- ⚠️ **使用方式 B 的 `cmd.exe /c start-daemon.cmd` 包装脚本时**：任务计划程序“结束”任务可能只结束
  `cmd.exe`，而它启动的 `node.exe` 子进程可能继续存活（成为孤儿进程，仍持有服务锁）。此时 daemon
  仍在运行，下一次启动会因锁被活进程持有而报 `another daemon is already running`，**不会**被当成
  陈旧锁回收。结束任务后请确认没有残留 daemon；可在 PowerShell 中按命令行筛选并结束对应 PID：

  ```powershell
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*awesome-bilibili-bot.mjs*daemon*' } |
    Select-Object ProcessId, CommandLine
  # 确认只命中本 daemon 后，按 PID 结束（不要盲目 taskkill /IM node.exe，可能杀掉别的 Node 进程）
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*awesome-bilibili-bot.mjs*daemon*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId }
  # 或：taskkill /PID <PID> /T /F
  ```

  也可在任务管理器详细信息里按命令行找到对应的 `node.exe` 结束。
- 若 daemon 进程确实已退出（包括直接以 `node.exe` 为任务操作或上述残留已清理），下次启动时
  陈旧服务锁会按 PID 存活/超时回收；上次运行中未完成的任务会标记为 `failed/interrupted`，
  不会重复执行已记录的私信/评论投递。若任务反复崩溃，查看日志与事件历史。

**状态**

CLI **没有** `status` 子命令；查看方式：

```powershell
# 任务计划程序里看状态（正在运行）
schtasks.exe /Query /TN "awesome-bilibili-bot daemon" /V /FO LIST

# 脱敏诊断（版本、Provider 状态、config 脱敏视图、自动化、最近任务、duty.log 尾部等）
& "C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" diagnose

# Provider 检查：只输出 configured/baseUrl/model/supportsImages；退出码 0=已配置，1=未配置
& "C:\Program Files\nodejs\node.exe" "C:\Users\<user>\awesome-bilibili-bot\bin\awesome-bilibili-bot.mjs" provider check
```

通过 MCP 客户端：`bili_status`（服务/Provider/自动化/最近任务）、`bili_check`（逐项检查）、
`bili_selfcheck`（在 check 基础上附带 daemon 状态与任务存储可读性）、`bili_diagnose`、
`bili_setup`（只读就绪探针，不安装依赖）。

**日志**

- 任务计划程序：**历史记录（History）**（如未启用，在右侧“启用所有任务历史记录”）可看任务启动/退出码。
- 直接运行 `node.exe` 时 stdout/stderr 不会自动落盘；CLI logger 把脱敏日志写到 stderr。
  如需要文件日志，使用第 2 节方式 B 的包装脚本重定向到 `%LOCALAPPDATA%\awesome-bilibili-bot\daemon.log`。
- CLI `diagnose` / MCP `bili_diagnose` 会显示脱敏诊断和（若存在）`<appHome>\duty.log` 尾部。
  日志、诊断、状态均不会输出令牌、API key、B 站凭证或私信正文。

## 6. 远程访问与安全边界

- daemon 默认监听 `127.0.0.1:38473`（路径 `/mcp`）；`BILI_DAEMON_HOST` 设为非回环地址默认会在启动时失败，
  只有显式设置 `BILI_DAEMON_ALLOW_REMOTE=1`（如 Docker / 内网 HTTP MCP 场景）才允许绑定 `0.0.0.0` / 内网 IP，
  且仍需 bearer 令牌；只建议可信内网使用，公网请加 TLS 反代，不提供远程 Provider 认证。
- stdio 桥接只连接本机回环端点并使用 `<appHome>\secrets\local-token` 的 bearer 令牌；不要把令牌写进
  客户端配置或任务参数。
- `BILI_AGENT_API_KEY` 只放在用户环境变量或受限文件中；任务计划程序参数/仓库/README 示例中不得出现真实密钥。
- 任务以凭证所有者本人运行；`%LOCALAPPDATA%\awesome-bilibili-bot\secrets`、`provider.key`、
  `bili_credential.json` 应仅当前用户可读（`icacls` 收紧继承）。
- 公开评论默认关闭（`autoComment=false`、`mentionName` 为空、`dmMode="only"`）；私信只响应账号主人；
  所有写操作由服务端闸门、配置开关、目标校验与去重/额度限制，不依赖客户端审批 UI。
