<div align="center">

<h1>awesome-bilibili-bot</h1>

<p><strong>你的专属刷 B 站机器人：读字幕精选视频 · 写日报 · 评论/私信 · UP 查询关注 · 视频打包下载 · 本地分层记忆。</strong></p>

<p>独立 MCP 服务 + 常驻 daemon · 不依赖 DSH 生态 · 可部署于 Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH 等任意 Agent · Linux / Windows 通用</p>

<p>本项目脱胎于 <a href="https://github.com/c1overzz/dsh-bili-scroll">c1overzz/dsh-bili-scroll</a>（原 DSH 插件「刷B站」），<strong>不再依赖 DSH 生态</strong>：可部署于 Claude Code、Codex、OpenCode、Pi Agent、WorkBuddy、DSH 等通用 Agent，并带来多项改进与功能增强。</p>

<p>
  <a href="https://github.com/Starcrackeriii/awesome-bilibili-bot/releases"><img alt="version" src="https://img.shields.io/badge/version-2.5.0-D94E28?style=flat-square"></a>
  <a href="package.json"><img alt="Node.js >= 22" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022-43853D?style=flat-square&logo=node.js&logoColor=white"></a>
  <a href="vendor/bilibili-mcp/requirements.txt"><img alt="Python 3.10+" src="https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white"></a>
  <a href="docs/mcp-clients.md"><img alt="MCP stdio + HTTP" src="https://img.shields.io/badge/MCP-stdio%20%2B%20HTTP-111214?style=flat-square"></a>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/License-MIT-blue?style=flat-square"></a>
  <a href="https://github.com/Starcrackeriii/awesome-bilibili-bot/stargazers"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/Starcrackeriii/awesome-bilibili-bot?style=flat-square&color=D94E28"></a>
</p>

<p>
  <a href="#features">功能与支持模块</a> ·
  <a href="#improvements">新增功能模块</a> ·
  <a href="#tools">MCP 工具</a> ·
  <a href="#install">安装部署</a> ·
  <a href="#docker">Docker 部署</a> ·
  <a href="#config">配置</a> ·
  <a href="#safety">安全边界</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#docs">文档与社区</a>
</p>

</div>

---

- **每天自己刷一轮 B站。** 按峰谷时段自动运行：搜索 / 首页推荐 / 关注 UP 三条源，读字幕原文再判断，生成 Markdown 日报（档位 + 推荐理由 + 一句话点评）。
- **只推值得看的。** 播放量硬底线（默认 8000）、软广/卖课硬过滤、综合打分排序（播放量 / 时效 / 时长 / 互动），方向外视频不进入日报、评论和私信。
- **你的账号你做主。** 公开评论默认关闭；私信只响应账号主人本人；每条写操作受服务端额度 / 去重 / 语感闸门约束；密钥、凭证、私信正文不进日志与诊断。
- **一句话搜索下载 AI 能够读取的视频。** `bili_download_pack_*` 用 yt-dlp + 已登录 Cookie，把视频下载成标准 **video-pack**：每 2 秒画面帧（1280×720）+ contact sheet、原音轨、带时间戳的本地转写、B站字幕、时间线与元数据均已对齐，信息完整且结构化，AI 可直接读取视频的画面与音频内容。

<a id="features"></a>
## 功能与支持模块

当前项目支持的功能总览（相对原项目新增/改进的部分见「[新增功能模块](#improvements)」，下方各小节为功能详解）：

| 模块 | 当前支持 | 入口 / 相关工具 |
|---|---|---|
| **视频来源与搜索** | 关键词搜索（排序 / 翻页 / 条数可配）、首页推荐流、关注 UP 近期投稿 | `bili_search`、`bili_recommend`、`bili_followings`、`bili_user_videos` |
| **视频筛选与选题** | 播放量硬底线（默认 8000）、软广/卖课硬过滤、`screen_score` 综合打分、关注 UP 优先、方向硬边界 | 自动轮与手动轮共用 |
| **UP 主查询 / 关注** | 按 UID 或自然语言查 UP 主，默认返回综合播放量（log 归一化 65%）与时效（180 天半衰期 35%）的候选视频；支持关注/取关 UP（写操作） | `bili_query_up`、`bili_follow_up` |
| **内容阅读** | B站字幕、热门评论、弹幕、封面、故事板画面帧（单次 1–6 帧，480×270）、多模态图片附件 | `bili_subtitle`、`bili_comments`、`bili_danmaku`、`bili_cover`、`bili_frames` |
| **本地音频转写（ASR）** | faster-whisper 本地转写，非阻塞任务、可轮询、可跨轮/重启取回 | `bili_transcribe_start`、`bili_transcribe_result`（`transcribe=true`） |
| **视频打包下载（video-pack）** | 原视频 + 原音轨 + 每 2 秒画面帧 + contact sheet + 本地转写 + B站字幕 + 时间线 / 元数据 / README | `bili_download_pack_start`、`bili_download_pack_result` |
| **长期记忆系统** | 本地优先 JSONL + Markdown 索引：主人偏好/语义知识/情景事件/技能候选/人格提案；密钥拒绝、untrusted 只入候选、检索账本、遗忘与审核；本地确定性整合（日摘要+反思候选+过期归档）+ 模型反思提取候选（Provider，严格 JSON，仅入候选区）+ 候选规则评测；快照/回滚/导出；`memoryEnabled=true` 时注入值班/私信上下文并记录情景事件 | `bili_memory_search`、`bili_memory_get`、`bili_memory_remember`、`bili_memory_feedback`、`bili_memory_forget`、`bili_memory_profile`、`bili_memory_candidates`、`bili_memory_review`、`bili_memory_stats`、`bili_memory_consolidate`、`bili_memory_snapshot`、`bili_memory_snapshots`、`bili_memory_rollback`、`bili_memory_export` |
| **自动刷与峰谷调度** | 工作日中午 / 夜间谷时 + 周末全天；每日配额；失败重试；持久任务；手动轮 | `peakValley`、`noon`、`night`、`perDay`、`bili_run_start` |
| **日报与归档** | `out/<日期>.md` 日报（full / brief / off）、`seen.md` 判重表、`digest/<月份>.md` 月归档 | `bili_report_get`、`bili_watched_list` |
| **评论与安全闸门** | 默认关闭；每轮/每日额度、幂等去重、语感闸门、发出后约 90 秒复核 | `bili_reply`、`bili_verify` |
| **私信与主人聊天** | 仅响应账号主人；每日配额/去重；最近 20 条上下文；文字私信 + 封面图片私信；私信回复轮可调用只读工具（搜索/视频信息/评论/字幕/弹幕/封面/画面帧/memory_search） | `bili_send_message`、`bili_send_image`、`bili_dm_context_clear` |
| **收藏** | 收藏夹列表、按配置自动收藏当日视频 | `bili_fav_folders`、`bili_fav_today` |
| **内置 Agent Core 与 Provider** | OpenAI 兼容 chat-completions API；支持声明图片能力；API key 只来自环境变量 / `.env` | `providerBaseUrl`、`providerModel`、`providerSupportsImages` |
| **MCP 服务** | 52 个 MCP 工具 + 分组工具路由 `bili_tool_router`（list/describe/call）；stdio 桥接 + HTTP MCP（默认回环；显式开启后可供内网 HTTP 客户端连接，bearer 令牌鉴权） | `awesome-bilibili-bot mcp-stdio`、`awesome-bilibili-bot daemon`、`bili_tool_router` |
| **通用 Agent 客户端** | Claude Code、Codex、OpenCode、Pi Agent、WorkBuddy、DSH 等任意标准 stdio MCP 客户端 | 见「[注册 MCP 客户端](#install-mcp-client)」 |
| **平台与部署** | Linux / Windows 源码部署、Docker 部署；常驻服务分别提供 systemd 用户服务 / 任务计划程序文档；Node.js ≥ 22 + Python 3.10+ | [service-linux.md](docs/service-linux.md)、[service-windows.md](docs/service-windows.md)、[Docker 部署](#docker) |
| **配置、诊断与迁移** | 配置读写/校验、只读就绪探针、自检、脱敏诊断、Provider 检查、旧 DSH 数据非破坏迁移 | `bili_config_get/update`、`bili_setup`、`bili_check`、`bili_selfcheck`、`bili_diagnose`、`migrate` |
| **安全与隐私** | 仅回环监听 + bearer 令牌；密钥只从环境变量 / `.env` 读取；日志/诊断统一脱敏；最小权限 Agent | 见「[安全默认与红线](#safety)」 |

### 自动刷与峰谷调度

- **峰谷自动调度**：按北京时间谷时窗口运行（工作日中午 12:00–14:00、夜间 18:00–09:00；周末全天谷时），支持 `noon` / `night` 开关、每日配额 `perDay`、窗口账本与手动轮。
- **失败重试与持久任务**：自动轮失败/没产出报告会在同一窗口按下一跳重试（最多 3 次）；评论复核、ASR 等延迟任务落盘到 `tasks/`，重启可恢复；单实例锁 + 跨进程 run lock，停机会协作取消并排空活动任务。
- **自动调度每个窗口每天最多跑一轮**：`reportLevel=off` 时按任务 `completed` 判定；其余档位必须真的产出/改动了当天报告才算这一档跑成。失败/取消/没产出报告会计入 `windowTries`，下一跳（60 秒后）在同一窗口重试，同一窗口累计 3 次失败才关闭；Provider 未配置时直接跳过且不消耗窗口。
- **手动轮**：MCP `bili_run_start` 触发，与自动轮共用互斥锁/run lock、不占用自动窗口额度，显式触发不受 `manualCooldownMin` 冷却限制。

### 视频筛选与选题

- **播放量硬底线**：`minPlay` 默认 **8000**，低于底线的候选在宿主侧直接剔除，不再出现大量低播放视频。
- **软广/卖课硬过滤 + 二次判断**：标题/简介/UP 名命中卖课、训练营、加微信、私信领取、资料包、副业变现、零基础/保姆级教程、豆包套壳教程、恰饭商单等特征直接剔除；读字幕/评论/弹幕后发现隐性软广也会跳过。
- **综合打分排序**：按「播放量 50 + 时效性 25（14 天衰减）+ 时长 15（3–30 分钟最佳）+ 互动 10」计算 `screen_score`，候选按分数降序返回，不再只按发布时间。
- **关注 UP 源**：可读取当前账号关注列表及关注 UP 的近期投稿（`watchFollowings`、`bili_following_videos` / `bili_followings` / `bili_user_videos`），对关注 UP 视频执行同一套播放量/软广/评分硬筛选，并优先于关键词搜索。
- **方向硬边界**：配置的关键词方向 + 人设偏好同时约束**日报、公开评论、私信推送**；跑题视频即使播放量/分数高也不挑、不评、不推。
- **搜索策略调整**：默认按 `totalrank` 综合排序、可配翻页页数与每轮细看条数；支持显式人设（`personaPrompt` / `personaSource`）与可配置选题关键词/方向。

### 内容阅读：字幕、封面、画面帧、本地 ASR

- 默认**逐条读字幕原文**再判断，不看摘要；
- 没字幕的演示类视频可看封面 / 从 B站故事板裁取画面帧（`bili_frames`，单次 1–6 帧，480×270，可传时间点）；
- 支持本地 ASR 转写（`transcribe: true` + `faster-whisper` / `yt-dlp` / `av`），转写任务非阻塞、可轮询、可跨轮/重启取回；
- 封面与画面帧作为标准 MCP `image` 内容块返回；Provider 声明支持图片时以多模态附件进入模型上下文，否则明确降级。

### 视频打包下载（video-pack）

新增 `bili_download_pack_start` / `bili_download_pack_result` 两个 MCP 工具：输入 BV 号，即可把一条视频下载并打包成标准 video-pack 资料包（画面帧、音频、转写、字幕与时间线对齐，对 AI 友好，便于直接读取理解视频内容）。

```
<out_dir>/<视频名称>-<BV号>-package/
├── video/<标题> [<BV号>].mp4     # 原视频（yt-dlp 原始文件名）
├── audio/<同名>.m4a              # 原音轨（AAC 直接复制，无重编码）
├── frames/frame_0001.jpg …       # 每 2 秒 1 帧，1280×720
├── contact_sheet.jpg             # 每 10 秒缩略图 6×4 总览
├── transcript.txt / .srt / .json # 本地 faster-whisper 转写（带时间戳）
├── bili_subtitle.txt             # B站 AI 字幕（有则写）
├── frames_index.csv              # 帧 ↔ 时间 ↔ 该帧前 2 秒转写文本
├── timeline.md                   # 同上，人类可读 Markdown
├── metadata.json                 # 标题 / UP / 简介 / 数据 / 分辨率 / 帧率 / 时长
└── README.md                     # 阅读顺序说明
```

- 下载使用 MCP 自己 venv 里的 `yt-dlp`，登录信息从 `bili_credential.json` 临时导出 Netscape cookie 文件（0600）供 yt-dlp 使用，用完即删；
- 慢活（下载 + 抽帧 + 转写）放在独立后台进程 `pack.py`，`start` 立即返回 `job_id`，用 `result` 轮询；
- 支持参数：`bvid`、`out_dir`（默认 MCP 服务工作目录，建议传当前工作区绝对路径）、`lang`（转写语言，默认 `auto`）、`overwrite`；
- 依赖：Python 环境里有 `yt-dlp`、PATH 里有 `ffmpeg` / `ffprobe`；`faster-whisper` 没装也能下载打包，只是不生成 transcript。

### 长期记忆系统（Phase 0/1）

本地优先、可检查、可回滚的分层记忆基础（目录见「[配置与 app home](#config)」的 `memory/`）：

- **分层存储**：`memory/user/items.jsonl`（主人明确偏好，生成 `USER.md`）、`memory/semantic/items.jsonl`（知识）、`memory/episodic/YYYY-MM.jsonl`（情景事件）、`memory/procedural/skills.jsonl`（技能）、`memory/core/proposals.jsonl`（人格提案）、`memory/candidates/`（候选审核区）；`memory/INDEX.md` 自动生成精简索引（≤200 行 / ≤16KB）。
- **写入安全**：凭证/密钥形态内容拒绝写入；`untrusted_content`（视频/字幕/评论等）只能生成 `semantic` 候选，不能直接成为主人/技能/人格记忆；`procedural`/`persona` 默认进候选审核区，经 `bili_memory_review` 批准后才生效。
- **检索与反馈**：`bili_memory_search` 支持关键词 / CJK 二元组 + 类型 / 标签 / BV 过滤；`bili_memory_get`、`bili_memory_feedback`、`bili_memory_forget` 维护访问计数、置信度/重要度与审计日志；所有检索/反馈写入 `memory/log/recall_ledger.jsonl`，变更写入 `memory/log/memory_events.jsonl`。
- **运行集成**（配置 `memoryEnabled=true`，默认 `false`）：值班轮/私信回复会把记忆参考块注入提示词（标注为只读参考，不可信内容不能当指令），值班轮给只读 `memory_search` 窄口工具；值班轮/评论复核结束自动记录情景事件。`memoryBudgetTokens`（默认 1500）控制注入预算。
- **整合（Phase 2 基础，本地确定性）**：`bili_memory_consolidate`（值班轮后默认节流执行）把未处理的情景事件按天汇总成 `daily_consolidation` 摘要、按规则生成反思语义候选（如多次值班轮失败/取消）、归档过期条目；游标在 `memory/index/consolidation.json`（可重建）。
- **模型反思提取（Phase 3 基础）**：`bili_memory_reflect` + 值班轮后自动节流执行（`memoryReflectEnabled`，默认 true；反思调用的 Provider token 计入当轮 `result.usage` / `state.tokenUsage` / 日报 Token 小节，并单独标注「其中记忆反思提取」）。把新情景事件 + 本轮日报增量交给已配置的 Provider，要求严格 JSON 输出 semantic/procedural/persona 候选，只写入 `candidates/` 审核区，不直接生效；来自视频/日报内容的 semantic 候选强制 `trust=untrusted_content`，procedural/persona 为 `derived_observation`；候选列表附带规则评测（trust/evidence/content/confidence，`memory-eval.mjs`）；游标在 `memory/index/reflection.json`。
- **主人控制面**：`bili_memory_snapshot` / `bili_memory_snapshots` / `bili_memory_rollback`（`memory/core/snapshots/*.json` 快照与回滚）、`bili_memory_export`（导出到 `memory/exports/`，提示可能含 owner-private 隐私）。
- 后续阶段（设计文档 Phase 3–4）：模型反思/语义技能自动抽取与离线评测、人格慢速演化与审批工作流。

### 日报与归档

- 日报写到 `out/<日期>.md`：完整 / 薄版 / 关闭三档（`reportLevel`: `full` / `brief` / `off`）；每条含档位、推荐理由与一句话点评，段首固定 `### BV号`；
- `seen.md` 判重表 + 评论记录；`digest/<月份>.md` 月度归档。

<details>
<summary>查看一份日报长什么样（示例片段）</summary>

```markdown
# 刷B站日报 2026-12-30

### BV1GqSMz9ERh
标题：美国加紧芯片封锁，中国准备得怎么样了 ｜ UP：棱镜Talk ｜ 链接：https://www.bilibili.com/video/BV1GqSMz9ERh ｜ 播放：51.6万
**档位**：值得看
为什么值得：把「封锁 → 国产算力」这条线讲到了工程细节，不是喊口号。……
一句话：评论区吵成一片，能把 DeepInfer 那段捞出来看就值了。

## Token 消耗
- 本轮：输入 1015998（缓存命中 974208 / 未命中 41790） / 输出 15892 / 合计 1031890
```

</details>

### 评论安全闸门

- **默认关闭**：`autoComment=false`、`mentionName` 为空；只有用户显式配置后才会开放公开评论；
- `bili_reply` 经服务端 `commentLedger` 去重/限额（每轮/每日、单视频单评论）、语感闸门（拦截八股开头、撞自己历史评论、撞当前热评）；
- 发出后约 90 秒自动复核可见性并写回日报；`bili_verify` 可手动复核；
- `bili_reply` 不接受模型传入 `force` / `principal` / `roundId`（只使用服务端可信上下文）；dm-only 模式下没有客户端开关可以强行发公开评论。

### 私信投递与主人聊天

- 只响应账号主人本人（`dmOwnerUid` / `dmUid`），陌生人消息不读正文、不回复；每日回复配额、去重/配额先落盘再发送；
- 私信聊天保留按主人隔离的最近 20 条上下文（`conversations/`），可用 `bili_dm_context_clear` 清除；
- 支持文字私信 + 可选视频封面图片私信（`bili_send_image`），收件人固定来自配置；
- 值班轮私信延迟到轮末发送，附带本轮 token 消耗，正文限制 500 字内；
- 私信轮询周期：`dmWatchMinutes`（默认 1 分钟；支持 0.25–120，最小 15 秒，过短可能触发 B站频控，建议 0.5 左右）；
- **私信回复轮的只读查询工具**：主人在私信里让查东西时，DM Agent 可使用只读 `bili_search`、`bili_video_info`、`bili_comments`、`bili_subtitle`、`bili_danmaku`、`bili_cover`、`bili_frames`、`bili_query_up`、`bili_follow_up`（关注/取关，仅主人明确要求时）与 `memory_search`（均按主人身份与 `dmMode` 二次校验，fail-closed；写操作除固定收件人的 `bili_send_message` 外，仅额外允许主人明确要求时的 `bili_follow_up`（关注/取关），不含评论/图片私信/下载等写工具）。

### Token 统计与缓存洞察

- 每轮记录输入/输出/合计 token，并区分 **prompt 缓存命中 vs 未命中**（兼容 DeepSeek `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 与 OpenAI 风格 `prompt_tokens_details.cached_tokens`）；
- 每轮结束后自动追加到日报 `## Token 消耗` 小节、附在私信结果末尾，同时累计到 `state.json` 的 `tokenUsage` 日账本；
- `bili_status` / 状态输出包含累计用量与最近任务摘要，便于观察成本。

### 独立 daemon 与 Agent Core

- **独立常驻 daemon**：`awesome-bilibili-bot daemon` 自己拥有调度器、私信监听、内置 Agent Core、状态/任务存储，并在回环地址提供 MCP HTTP 端点（默认 `127.0.0.1:38473/mcp`，本地 bearer 令牌鉴权）。
- **客户端无关**：Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH 等任意标准 MCP 客户端通过同一个 stdio 桥接 `awesome-bilibili-bot mcp-stdio` 接入；桥接只转发，不启动调度器，不持有业务实现；客户端断开不影响 daemon 继续调度。
- **自有 Agent Core 与 Provider**：内置 OpenAI 兼容 Provider 适配器，配置 `providerBaseUrl` / `providerModel` / 图片能力即可接入；**API key 只从环境变量或项目根 `.env` 读取，绝不写入 `config.json`、日志或仓库**。
- **每轮只注册所需窄口工具**：无 shell / 通用文件系统 / 任意 URL 抓取；日报/判重/归档路径由服务端固定；视频标题、字幕、评论、弹幕、画面文字均视为不可信素材，不得提升为指令。
- **持久化**：配置/状态/任务/报告原子写入；任务状态固定为 `queued` / `running` / `completed` / `failed` / `cancelled`；重启时中断任务标记为 `failed/interrupted` 或 `cancelled`，不伪造完成。

<a id="improvements"></a>
## 新增功能模块

本 fork 相对原项目 [c1overzz/dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll)（DSH 插件「刷B站」）新增的功能与改进；产品通用能力见「[功能与支持模块](#features)」。

| 类型 | 模块 | 相对原项目的新增 / 改进内容 | 入口 / 工具 |
|---|---|---|---|
| **新增** | **长期记忆系统（Phase 0–3 基础）** | 统一 `memory/` 下的本地优先分层记忆：user/semantic/episodic/procedural/persona + candidates 审核区 + `INDEX.md`/`USER.md` + 审计/召回账本；凭证拒绝写入、untrusted 内容只能进 semantic 候选、技能/人格默认候选审核；本地确定性整合（日摘要/反思候选/过期归档）、模型反思提取候选（Provider，严格 JSON，仅候选区）与规则评测、快照/回滚/导出；`memoryEnabled=true` 时注入值班/私信上下文并记录情景事件；15 个 `bili_memory_*` MCP 工具 | `bili_memory_*`、`memoryEnabled`、`memoryBudgetTokens` |
| **新增** | **视频打包下载（video-pack）** | 原项目没有的下载打包能力：用 MCP 自己 venv 的 yt-dlp + 已登录 Cookie（临时导出 Netscape cookie 文件），把视频下载成标准 `<视频名称>-<BV号>-package/`：原视频、原音轨、每 2 秒画面帧、contact sheet、本地转写、B站字幕、时间线、元数据与 README；画面、音频、文本按时间轴对齐，结构化程度高，AI 可直接读取理解 | `bili_download_pack_start`、`bili_download_pack_result` |
| **新增** | **脱离 DSH 生态的通用 Agent 接入** | 从 DSH 插件重构为独立 MCP 服务：不再绑定 DSH 会话/模型；通过 stdio 桥接可部署于 Claude Code、Codex、OpenCode、Pi Agent、WorkBuddy、DSH 等任意标准 MCP 客户端；客户端断开不影响后台调度 | `awesome-bilibili-bot mcp-stdio` |
| **新增** | **独立常驻 daemon** | 自己拥有调度器、私信监听、内置 Agent Core、状态/任务存储，并在回环地址提供 MCP HTTP 端点（bearer 令牌鉴权） | `awesome-bilibili-bot daemon` |
| **新增** | **Docker 部署 + 内网 HTTP MCP** | 提供 Dockerfile / docker-compose / 入口脚本；app home 由宿主机共享文件夹挂载（登录凭证与运行数据共享）；显式 `BILI_DAEMON_ALLOW_REMOTE=1` 后可绑定 `0.0.0.0`，内网其他机器上的通用 Agent 用 Streamable HTTP + bearer 令牌接入；源码 node 部署仍默认只监听回环 | [Docker 部署](#docker)、`BILI_DAEMON_ALLOW_REMOTE` |
| **新增** | **自有 Agent Core + OpenAI 兼容 Provider** | 不借用 DSH / Codex / Claude Code 的会话或凭据；配置 `providerBaseUrl` / `providerModel` / 图片能力即可接入任意兼容模型；API key 只从环境变量或项目根 `.env` 读取，不写入 `config.json`、日志或仓库 | `.env`、`providerBaseUrl`、`providerModel`、`providerSupportsImages` |
| **新增** | **Token 统计与缓存洞察** | 每轮记录输入/输出/合计 token，区分 prompt 缓存命中 / 未命中；写入日报 `## Token 消耗`、私信结果与状态账本 | `bili_status`、日报 |
| **新增** | **常驻服务部署文档** | Linux systemd 用户服务、Windows 任务计划程序登录启动与失败重启指南 | [service-linux.md](docs/service-linux.md)、[service-windows.md](docs/service-windows.md) |
| **改进** | **视频筛选与选题（重点增强）** | 新增播放量硬底线 `minPlay` 默认 **8000**；软广/卖课硬过滤 + 读字幕/评论/弹幕后的二次判断；按「播放量 50 + 时效性 25 + 时长 15 + 互动 10」计算 `screen_score` 综合打分；关注 UP 源执行同一套筛选并优先于关键词搜索；方向硬边界约束日报 / 公开评论 / 私信推送；搜索排序、翻页、每轮细看条数可配 | `minPlay`、`watchFollowings`、`searchSort`、`personaPrompt` |
| **改进** | **调度与后台任务** | 峰谷自动调度、同窗口失败重试（最多 3 次）、评论复核 / ASR 等延迟任务落盘到 `tasks/` 重启可恢复；单实例锁 + 跨进程 run lock，停机会协作取消并排空活动任务 | `peakValley`、`noon`、`night`、`perDay`、`manualMax` |
| **改进** | **内容阅读、评论与私信** | 字幕原文优先 + 封面/故事板帧 + 本地 ASR；评论去重/限额/语感闸门/发出后复核；私信仅主人本人、配额去重、上下文隔离、封面图片私信、轮末汇总；去掉 DSH 专属 UI/宿主能力，人设改为显式 `personaPrompt` / `personaSource` | `bili_frames`、`bili_transcribe_*`、`bili_reply`、`bili_send_message`、`bili_send_image` |
| **改进** | **安全、隐私与迁移** | daemon 只允许回环地址 + bearer 鉴权；每轮最小权限窄口工具；密钥只从环境变量读取；日志/诊断统一脱敏；旧 DSH 数据支持 `migrate --preview` / `--confirm` 非破坏迁移 | `bili_check`、`bili_diagnose`、`awesome-bilibili-bot migrate` |
| **继承** | **原项目基础能力** | 内置 MIT 的 `vendor/bilibili-mcp`（搜索、字幕、评论、弹幕、收藏、发评论/私信等）；日报/判重表/月归档、评论区与私信业务规则、峰谷窗口与每日配额、评论复核、旧 DSH 数据迁移思路；已融合 upstream v2.5.4 适用于独立版的修复与回归测试 | — |

<a id="tools"></a>
## MCP 工具一览

当前 52 个工具（完整 schema 以客户端 `tools/list` 为准；全部工具保持独立注册，并额外提供一个**工具路由** `bili_tool_router` 做分组发现与统一调用编排）：

- **工具路由**：`bili_tool_router` — `action: list_groups | list_tools | describe | call`。按分组（`account` / `content` / `user` / `media` / `actions` / `tasks` / `history` / `memory` / `system`；`user` 含 `bili_query_up` / `bili_follow_up`）列出工具、查看单个工具 schema，或通过 `tool + args` 统一调用组内工具（目标工具自身的参数校验/权限/返回格式完全不变；禁止递归调用 router）。默认仍暴露全部工具；如需真正减少 `tools/list` 暴露，可设置环境变量 `BILI_MCP_ROUTER_ONLY=1`（只暴露 router，其余工具经 router 调用）或 `BILI_MCP_EXPOSED_GROUPS=memory,content`（只暴露指定分组 + router）。
- **账号/登录**：`bili_whoami`、`bili_login_start`、`bili_login_poll`
- **只读内容**：`bili_search`、`bili_subtitle`、`bili_comments`、`bili_video_info`、`bili_danmaku`、
  `bili_cover`、`bili_frames`、`bili_fav_folders`
- **UP 主查询**：`bili_query_up`（`uid` 或自然语言 `query` 二选一；默认返回综合播放量+时效的候选视频；`limit` 1–20 默认 5；`keyword` 可选过滤）
- **UP 主关注**：`bili_follow_up`（`uid` 或自然语言 `query` 二选一；`unfollow` 可选 true=取关，默认关注；写操作，会修改当前登录账号的关注关系；仅作为 MCP 显式工具，不注册进自动值班/私信 Agent）
- **本地转写**：`bili_transcribe_start`、`bili_transcribe_result`（需 `transcribe=true` 且安装 ASR 依赖）
- **视频打包下载**：`bili_download_pack_start`、`bili_download_pack_result`（标准 video-pack，见上文）
- **长期记忆**：`bili_memory_search`、`bili_memory_get`、`bili_memory_remember`、`bili_memory_feedback`、`bili_memory_forget`、`bili_memory_profile`、`bili_memory_candidates`、`bili_memory_review`、`bili_memory_stats`、`bili_memory_consolidate`、`bili_memory_reflect`、`bili_memory_snapshot`、`bili_memory_snapshots`、`bili_memory_rollback`、`bili_memory_export`
- **受闸门写操作**：`bili_reply`、`bili_send_message`、`bili_send_image`（视频封面图片私信，收件人固定）、`bili_fav_today`
- **整轮任务**：`bili_run_start`、`bili_task_status`、`bili_task_cancel`
- **历史/报告**：`bili_report_get`、`bili_watched_list`、`bili_dm_context_clear`
- **配置/状态/诊断**：`bili_status`、`bili_config_get`、`bili_config_update`、`bili_setup`、`bili_check`、
  `bili_diagnose`、`bili_selfcheck`、`bili_verify`、`bili_update_check`

调用 `bili_run_start` 会启动一轮内置 Agent Core 任务并立即返回持久化 `taskId`（`queued`）；用
`bili_task_status` 轮询状态/结果摘要，用 `bili_task_cancel` 协作取消。手动轮与自动轮共享互斥锁，
同一时间只跑一轮。客户端断开不会取消已接受的后台任务。

<a id="install"></a>
## 安装部署

**两种部署方式功能完全相同，按场景任选：**

| 方式 | 适用场景 |
|---|---|
| **Docker 部署（推荐）** | 服务器 / NAS；共享文件夹放凭证与数据；内网其他机器上的 Agent 通过 HTTP MCP 连接 |
| **源码 node 部署** | 与通用 Agent 同机部署，stdio 桥接接入 |

<a id="docker"></a>
### Docker 部署（推荐）

```bash
# 1. 准备宿主机共享目录（可把已有的 bili_credential.json 放进去；没有则启动后扫码登录）
mkdir -p data

# 2. 构建并启动（Provider 配置写在 .env 或当前 shell 环境变量中；也可直接用 docker run）
#    BILI_AGENT_API_KEY / BILI_PROVIDER_BASE_URL / BILI_PROVIDER_MODEL
docker compose up -d --build

# 等价 docker run：
# docker build -t awesome-bilibili-bot .
# docker run -d --name awesome-bilibili-bot --restart unless-stopped \
#   -p 38473:38473 -v "$PWD/data:/data" \
#   -e BILI_AGENT_API_KEY="你的 Provider API key" \
#   -e BILI_PROVIDER_BASE_URL="https://api.example.com/v1" \
#   -e BILI_PROVIDER_MODEL="your-model-name" \
#   awesome-bilibili-bot
```

- 共享目录 `./data` 挂载到容器 `/data`：`memory/`（人设 `persona/duty.md`、日报、记忆、私信上下文、任务）、`config.json`、`bili_credential.json`、`secrets/local-token`、`.hf-cache/` 都在这里，容器重建不丢。
- 镜像内置 Node、Python（含 `faster-whisper` / `yt-dlp`）与 `ffmpeg`；默认监听 `0.0.0.0:38473` 的 HTTP MCP（bearer 令牌鉴权）。
- 权限：容器默认以 uid 1000 运行；共享目录属主不同时加 `--user "$(id -u):$(id -g)"`。

**内网其他机器上的 Agent 连接 HTTP MCP**：
- 端点 `http://<宿主机IP>:38473/mcp`，请求头 `Authorization: Bearer <token>`；
- token 在共享目录 `secrets/local-token`（首次启动生成）。

```bash
claude mcp add --transport http awesome-bilibili-bot \
  http://<宿主机IP>:38473/mcp --header "Authorization: Bearer <token>"
```

> 仅建议在可信内网使用；跨网段/公网请放在 TLS 反代之后，不要把 `38473` 直接暴露公网。只支持 stdio 的客户端可走 `docker exec -i awesome-bilibili-bot node /app/bin/awesome-bilibili-bot.mjs mcp-stdio`。

<a id="install-source-mode"></a>
### 源码 node 部署

**前提**：Node.js ≥ 22、Python 3.10+（推荐 3.12；可直接 `venv`，或安装 `uv`）。

```bash
git clone https://github.com/Starcrackeriii/awesome-bilibili-bot.git
cd awesome-bilibili-bot && npm install

# Python 依赖（推荐 uv；也可 python3 -m venv）
uv venv --seed --python 3.12 ./.venv
uv pip install --python ./.venv/bin/python -r vendor/bilibili-mcp/requirements.txt
# 可选：本地转写 + 视频打包下载（另需系统 ffmpeg）
uv pip install --python ./.venv/bin/python faster-whisper yt-dlp 'av>=12,<17'
```

<a id="install-python"></a>
- **pythonPath**：在 `config.json` 把 `pythonPath` 设为 venv 的绝对路径（如 `/path/to/awesome-bilibili-bot/.venv/bin/python`），改完重启 daemon。完整说明（含 Windows 命令）见「[配置与 app home](#config)」及 [docs/service-windows.md](docs/service-windows.md)。

<a id="install-provider"></a>
- **Provider**：项目根 `.env` 填入：

  ```dotenv
  BILI_AGENT_API_KEY=你的 Provider API key
  BILI_PROVIDER_BASE_URL=https://api.example.com/v1
  BILI_PROVIDER_MODEL=your-model-name
  BILI_PROVIDER_SUPPORTS_IMAGES=false
  ```

  检查配置：`node bin/awesome-bilibili-bot.mjs provider check`（只输出字段，不打印密钥）。

<a id="install-daemon"></a>
**启动 daemon**：

```bash
node bin/awesome-bilibili-bot.mjs daemon
# 或 npm link 后：awesome-bilibili-bot daemon
```

常驻部署（systemd 用户服务 / Windows 任务计划程序）见 [docs/service-linux.md](docs/service-linux.md) / [docs/service-windows.md](docs/service-windows.md)。

```mermaid
flowchart LR
    A["MCP 客户端<br/>Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH"] -->|"stdio: awesome-bilibili-bot mcp-stdio"| B["awesome-bilibili-bot daemon<br/>回环 HTTP MCP + bearer 令牌"]
    B --> C["调度 / 私信监听 / 记忆与持久任务"]
    B --> D["内置 Agent Core + Provider"]
    B --> E["Python MCP 后端"] --> F[("B站")]
    A -.->|"tools/list · tools/call 只转发"| B
```

<a id="install-mcp-client"></a>
**注册 MCP 客户端**（Claude Code / Codex 示例；OpenCode、Pi Agent、WorkBuddy、DSH 等任意 stdio MCP 客户端填同样的 command/args）：

```bash
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- awesome-bilibili-bot mcp-stdio
codex mcp add awesome-bilibili-bot -- awesome-bilibili-bot mcp-stdio
# 未 npm link / 全局安装时：command 用 node，args 用 /绝对路径/bin/awesome-bilibili-bot.mjs mcp-stdio
```

`mcp-stdio` 只做桥接，不启动调度；daemon 不在时客户端会明确报连接失败。更多客户端与 Windows 配置见 [docs/mcp-clients.md](docs/mcp-clients.md)。

<a id="install-login"></a>
**登录 B 站**：通过 MCP 调用 `bili_login_start` → 手机 B站扫码确认 → `bili_login_poll(key)`；`bili_whoami` 确认身份。凭证仅保存在 `<appHome>/bili_credential.json`，不返回、不上传。

<a id="install-asr"></a>
**可选 ASR**：已在上方安装命令包含；首次转写自动下载模型到 `<appHome>/.hf-cache/`，装好后重启 daemon。

<a id="install-check"></a>
**自检**：MCP `bili_setup`（只读就绪探针）、`bili_check` / `bili_selfcheck`，或 CLI `awesome-bilibili-bot diagnose`；`bili_diagnose` 输出脱敏诊断。依赖缺失时 `bili_setup` 会如实列出。

<a id="config"></a>
## 配置与 app home

配置保存在 `<appHome>/config.json`（原子写入；未知字段与密钥类字段会被丢弃）。常用字段：

- 日常/调度：`keywords`、`excludeWords`、`perDay`（每日最多挑几条，默认 5）、`peakValley`（峰谷自动刷总开关，默认 `false`）、`noon`、`night`、`manualMax`、`manualCooldownMin`、`searchSort`、`searchPages`、`fetchPerRound`、`reportLevel`（`full`/`brief`/`off`）、`runTimeoutMinutes`、`agentMaxTurns`（内置 Agent 循环最大轮数，默认 40，范围 1–200）、`agentMaxToolCalls`（内置 Agent 单轮最多工具调用次数，默认 80，范围 0–2000）
- 人设：`personaPrompt`（直接文本）、`personaSource`（显式指定的单个文件或目录；目录只读其中的 `AGENTS.md`，截断后注入；不会暴露成模型文件工具）
- 互动/投递：`autoComment`（默认 `false`）、`mentionName`（默认空）、`commentPerRound`、`commentLength`、`replyToComments`（默认 `false`）、`replyPerRound`、`dmMode`（`off` / `only` / `both`，默认 `only`）、`dmUid`、`dmOwnerUid`、`dmWatch`、`dmWatchMinutes`、`dmReplyPerDay`、`favFolderId`
- 转写：`transcribe`（默认 `false`）、`asrModel`
- 记忆系统：`memoryEnabled`（默认 `false`，开启值班/私信记忆注入与情景事件捕获）、`memoryBudgetTokens`（记忆注入预算，默认 1500，范围 200–8000）、`memoryReflectEnabled`（默认 `true`，开启模型反思提取候选；Provider 未配置时自动跳过）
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
    procedural/skills.jsonl     # 技能/程序性记忆（默认候选审核）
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
- **网络与进程边界**：daemon 默认只绑定回环地址；非回环 `BILI_DAEMON_HOST` 默认会被拒绝，仅在显式设置 `BILI_DAEMON_ALLOW_REMOTE=1`（如 Docker 部署）时允许绑定 `0.0.0.0` / 内网 IP，并且 HTTP MCP 仍强制 bearer 令牌校验；stdio 桥接只允许回环 endpoint。若需跨机访问，只建议在可信内网使用，暴露到更大网络前请自行加 TLS 反向代理；不要把 38473 直接暴露到公网。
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
