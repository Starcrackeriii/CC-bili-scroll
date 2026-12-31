<div align="center">

<h1>awesome-bilibili-bot</h1>

<p><strong>你的专属刷 B 站机器人：每天替你刷一轮 B 站，读字幕挑出值得看的视频，写一份说人话的日报，按需评论 / 私信你；还支持 UP 查询/关注、视频打包下载与本地分层记忆。</strong></p>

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

**两种部署方式功能完全相同，按使用场景任选：**

| 方式 | 适用场景 |
|---|---|
| **Docker 部署（推荐）** | 服务器 / NAS / 隔离环境；凭证与数据放在宿主机共享文件夹；内网其他机器上的通用 Agent 通过 HTTP MCP 连接 |
| **源码 node 部署** | 与通用 Agent 同机部署，stdio 桥接接入（与历史版本行为完全一致） |

<a id="docker"></a>
### Docker 部署（推荐 · 内网 HTTP MCP，供内网其他机器上的 Agent 使用）

源码 node 部署（同机 Agent + stdio 桥接）与 Docker 部署（宿主机共享文件夹放凭证/数据，内网其他机器上的 Agent 通过 HTTP MCP 连接）使用**同一套代码、目录结构与功能**（daemon、52 个 MCP 工具、调度、日报、私信、本地转写、video-pack 下载等），互不影响；不使用 Docker 时默认行为与原来完全一致（只监听回环地址 + stdio 桥接）。

#### 1. 准备宿主机共享文件夹

在宿主机准备一个共享目录（例如 `./data`），挂载到容器 `/data`（容器内的 app home / `BILI_DUTY_HOME`）。镜像默认设置 `BILI_MEMORY_DIR=/data/memory`，把所有记忆 / 档案类 Markdown 收拢到共享目录的 `memory/` 子目录：

```text
./data/                        # = 容器内 /data（宿主机共享文件夹）
├── memory/                    # 统一记忆根（BILI_MEMORY_DIR=/data/memory）
│   ├── persona/               # 确定性规则 / 人设（不自动改写）
│   │   ├── duty.md            # 值班章程 / 人设与行为约定（可编辑，长期设定）
│   │   ├── duty.md.new        # 章程新版（改过时另存，供手动合并）
│   │   └── charter.sha256     # 章程版本账本
│   ├── evidence/              # 既有运营台账 / 原始证据源
│   │   ├── seen.md            # 判重表 / 投放记录
│   │   ├── comments.md        # 评论台账
│   │   ├── out/YYYY-MM-DD.md  # 每日日报
│   │   ├── digest/YYYY-MM.md  # 月度归档
│   │   └── reports/*.md       # 旧版 / 迁移的逐条视频笔记（只读）
│   ├── conversations/         # 私信上下文记忆（按主人隔离的 JSON）
│   ├── ledger/                # 运行态账本：state.json / verify-state.json / dm-deliveries.jsonl
│   ├── tasks/                 # 持久化任务记录（<task-id>.json）
│   ├── INDEX.md               # 自动生成的精简记忆索引；user/USER.md 为主人可读摘要
│   └── core/ user/ episodic/ semantic/ procedural/ candidates/ index/ log/ exports/
│                              # 分层学习记忆预留目录（见记忆系统设计文档）
├── bili_credential.json       # B 站登录凭证（宿主机已有可直接放进来；没有则扫码登录后写回）
├── config.json                # 普通设置（不含明文密钥）
├── secrets/local-token        # 本地 MCP bearer 令牌
├── state/                     # 仅运行期进程锁（service.lock）
├── tmp/                       # 临时产物
└── .hf-cache/                 # 本地转写模型缓存
```

- 如果宿主机上已经有登录凭证，把 `bili_credential.json` 放进共享目录（与源码部署/旧目录里的同一文件）——daemon 启动后直接读取它，不需要重新扫码；
- 没有凭证也可以先启动，之后通过 MCP `bili_login_start` / `bili_login_poll` 扫码登录，凭证会写回共享目录的 `bili_credential.json`；
- 配置 `config.json`、统一记忆根 `memory/`（含 `conversations/`、`ledger/`、`tasks/`）、本地令牌 `secrets/local-token`、模型缓存 `.hf-cache/` 都会落在共享目录里，容器重建不丢。

| 记忆 / 档案文件（`memory/` 下） | 内容 |
|---|---|
| `memory/persona/duty.md` | 值班章程 / 人设与行为约定（长期设定，可直接编辑；首次启动从镜像模板铺过来） |
| `memory/evidence/seen.md` | 看过视频的判重表 / 投放记录 |
| `memory/evidence/comments.md` | 评论台账 |
| `memory/evidence/out/YYYY-MM-DD.md` | 每日日报 |
| `memory/evidence/digest/YYYY-MM.md` | 月度归档 |
| `memory/evidence/reports/*.md` | 旧版/迁移的逐条视频笔记（只读） |
| `memory/conversations/<owner-hash>.json` | 私信上下文记忆（最近 20 条，可清除） |
| `memory/ledger/state.json` | 运行态账本（配额 / tokenUsage / commentLedger / automation / dm 等） |
| `memory/ledger/verify-state.json`、`memory/ledger/dm-deliveries.jsonl` | 评论复核账本 / 私信投递账本（按需生成） |
| `memory/tasks/<task-id>.json` | 持久化任务记录与状态 |

**统一记忆结构（源码与 Docker 相同）**：所有与记忆 / 档案相关的数据都在 `<appHome>/memory/` 下——确定性人设/规章放 `memory/persona/`，既有运营台账/证据源放 `memory/evidence/`，私信上下文记忆放 `memory/conversations/`，运行态账本放 `memory/ledger/`，持久任务放 `memory/tasks/`，并预建 `core/ user/ episodic/ semantic/ procedural/ candidates/ index/ log/ exports/` 等分层目录为记忆系统开发做铺垫。它们不会进镜像、不会进 git，容器重建/升级也不丢。自定义 memory / 人设 markdown 也可以放进 `memory/`，并在配置里用 `personaSource` 指向容器内路径（如 `/data/memory/xxx.md`）。

> 源码 node 部署同样默认使用 `<appHome>/memory/`；启动时会自动把旧布局（app home 根目录里的 `duty.md`、`seen.md`、`comments.md`、`out/`、`digest/`、`reports/`、`conversations/`、`tasks/`、`state/state.json`、`verify-state.json`、`dm-deliveries.jsonl`）迁移到 `memory/` 对应子目录（目标已存在时不覆盖、不删除）。也可用 `BILI_MEMORY_DIR` 覆盖记忆根（必须在 app home 内）。

**权限**：容器默认以 `node`（uid 1000）运行。如果共享目录/凭证属于宿主机其他 uid，或 `bili_credential.json` 是 600 且属主不同，启动时加 `--user "$(id -u):$(id -g)"`，或把共享目录改归 uid 1000 所有（`chown -R 1000:1000 ./data`）。入口脚本检测到 `/data` 不可写会给出明确提示。

#### 2. 构建并启动

```bash
docker build -t awesome-bilibili-bot .

docker run -d --name awesome-bilibili-bot \
  --restart unless-stopped \
  -p 38473:38473 \
  -v "$PWD/data:/data" \
  -e BILI_AGENT_API_KEY="你的 Provider API key" \
  -e BILI_PROVIDER_BASE_URL="https://api.example.com/v1" \
  -e BILI_PROVIDER_MODEL="your-model-name" \
  awesome-bilibili-bot
```

或使用仓库根目录的 `docker-compose.yml`（把 Provider 配置写在仓库根 `.env`，或改用 `./data/.env`）：

```bash
docker compose up -d --build
```

镜像内置：Node ≥ 22、Python 虚拟环境（`vendor/bilibili-mcp/requirements.txt` + `faster-whisper` + `yt-dlp` + `av<17`）、`ffmpeg`；默认环境变量 `BILI_DUTY_HOME=/data`、`BILI_DAEMON_HOST=0.0.0.0`、`BILI_DAEMON_PORT=38473`、`BILI_DAEMON_ALLOW_REMOTE=1`（非回环绑定开关）。

#### 3. 在内网其他机器上注册 HTTP MCP

本机 HTTP MCP 端点：`http://<docker 宿主机 IP>:38473/mcp`，请求必须带 `Authorization: Bearer <token>`。供内网其他机器上的 Agent 连接时需要该 token，位于宿主机共享目录 `<共享目录>/secrets/local-token`（首次启动 daemon 时生成，权限 0600；也可以在容器内 `cat /data/secrets/local-token` 查看）。

支持 Streamable HTTP 的 MCP 客户端示例（Claude Code）：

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

仍只支持 stdio 的客户端也可以在容器内走桥接：`command: docker`、`args: ["exec","-i","awesome-bilibili-bot","node","/app/bin/awesome-bilibili-bot.mjs","mcp-stdio"]`（桥接连接容器内回环 daemon，行为与源码部署一致）。

#### 4. 安全提示

- HTTP MCP 用 bearer 令牌鉴权，但默认是明文 HTTP：只建议在可信内网使用；需要跨网段/公网时请放在 TLS 反向代理之后（反代需透传 `Authorization` 头）；
- 不要把 `38473` 端口直接暴露到公网；令牌泄露后在共享目录删除 `secrets/local-token` 并重启容器即可轮换；
- 镜像不包含任何凭证或 Provider key（`.dockerignore` 已排除运行数据、`.env` 与本地共享目录）。

<a id="install-source-mode"></a>
### 源码 node 部署（同机 Agent + stdio 桥接）

**两种使用方式（先分清）：**

| 你想做什么 | 需要什么 | 看哪份文档 |
|---|---|---|
| 让 Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH 等 Agent 调用刷B站工具 | 先装好并运行 daemon；客户端配置 `awesome-bilibili-bot mcp-stdio` 桥接 | [docs/mcp-clients.md](docs/mcp-clients.md) |
| 让刷B站每天自动跑、监听主人私信 | 把 `awesome-bilibili-bot daemon` 配成常驻服务 | Linux：[docs/service-linux.md](docs/service-linux.md)<br>Windows：[docs/service-windows.md](docs/service-windows.md) |
| 在 Docker 中运行，让内网另一台机器上的 Agent 用 HTTP 连接 | Docker 镜像 + 宿主机共享文件夹（凭证/数据）+ HTTP MCP | 见「[Docker 部署](#docker)」 |

```mermaid
flowchart LR
    A["通用 MCP 客户端<br/>Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH"] -->|"stdio: awesome-bilibili-bot mcp-stdio"| B["awesome-bilibili-bot daemon<br/>回环 HTTP MCP + bearer 令牌"]
    B --> C["自动化调度 / 私信监听 / 持久化任务"]
    B --> D["内置 Agent Core + OpenAI 兼容 Provider"]
    B --> E["Python MCP 后端<br/>vendor/bilibili-mcp"]
    E --> F[("B站")]
    A -.->|"tools/list · tools/call 只转发"| B
```

> `mcp-stdio` **只做桥接**，不会启动调度器、私信监听或后台任务。daemon 不在运行时，客户端会收到明确的连接失败，自动任务也不会运行。反过来，客户端全部断开不会影响 daemon 继续调度。
>
> daemon 默认只监听本机回环地址 `127.0.0.1:38473`（MCP 路径 `/mcp`）并使用本地 bearer 令牌鉴权；非回环绑定默认拒绝，只有显式设置 `BILI_DAEMON_ALLOW_REMOTE=1` 时（例如 Docker 部署，见「[Docker 部署](#docker)」）才允许绑定 `0.0.0.0` / 内网 IP，且仍强制 bearer 令牌校验（无远程 Provider 认证）。不同 MCP 客户端在 UI、图片呈现、工具命名、审批提示、超时等方面可能不同；稳定契约是 MCP 工具 schema 与输出结构，业务授权 / 安全闸门始终在服务端，不依赖客户端审批 UI。

**环境要求：**

- **Node.js ≥ 22**（自带 `npm`）
- **Python 3.10+ 或 `uv`**（用于 B 站 Python 后端；推荐 Python 3.12）
- 支持 Linux 与 Windows；常驻服务指南分别见 [service-linux.md](docs/service-linux.md) 和 [service-windows.md](docs/service-windows.md)

**最短路径（5 步）：**

```bash
# 1. 获取代码 + Node 依赖
git clone https://github.com/Starcrackeriii/awesome-bilibili-bot.git
cd awesome-bilibili-bot
npm install

# 2. 建 Python 虚拟环境并装依赖（推荐 uv；没有 uv 用 python3 -m venv）
uv venv --seed --python 3.12 ./.venv
uv pip install --python ./.venv/bin/python -r vendor/bilibili-mcp/requirements.txt

# 3. 配置 config.json：pythonPath 指向 venv 的绝对路径（示例）
#    /path/to/awesome-bilibili-bot/.venv/bin/python

# 4. 在项目根 .env 填入 Provider 配置（BILI_AGENT_API_KEY 等），然后启动 daemon
node bin/awesome-bilibili-bot.mjs daemon

# 5. 把 MCP 客户端接到桥接入口
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- \
  node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio
```

下面按步骤展开；每一步的完整命令（含 Windows PowerShell）都在对应小节里。

<a id="install-source"></a>
#### 1. 获取代码与 Node 依赖

**方式一：从源码安装（当前可用）**

```bash
git clone https://github.com/Starcrackeriii/awesome-bilibili-bot.git
cd awesome-bilibili-bot
npm install

# 可选：让 awesome-bilibili-bot 命令进入 PATH
npm link

# 产物验证
node bin/awesome-bilibili-bot.mjs --help
# 或链接后：awesome-bilibili-bot --help
```

源码部署时 **app home 默认就是项目目录本身**（`config.json`、凭证、`state/`、`out/` 等都在项目根，已被 `.gitignore` 忽略）。

**方式二：通过 npm 从 GitHub 安装（当前可用，无需等 npm 发布）**

```bash
npm install -g github:Starcrackeriii/awesome-bilibili-bot
awesome-bilibili-bot --help
```

> 这种方式直接把本仓库作为 npm 包安装；全局包位于 `node_modules` 时，app home 会退回平台数据目录（Linux `~/.local/share/awesome-bilibili-bot`，Windows `%LOCALAPPDATA%\awesome-bilibili-bot`），可用 `BILI_DUTY_HOME` 覆盖。

**方式三：npm registry 全局安装（当前尚未发布）**

```bash
# 当前 npm registry 上还没有 awesome-bilibili-bot（会被 404）；发布后可用：
npm install -g awesome-bilibili-bot
```

> 注意：npm 上的 `dsh-bili-scroll` 是**原 DSH 插件**，不是本独立版；本仓库的包名是 `awesome-bilibili-bot`。

**安装后可用命令：**

```text
awesome-bilibili-bot daemon                    启动常驻服务（调度器 + 回环 HTTP MCP）
awesome-bilibili-bot mcp-stdio                 把 stdio MCP 桥接到运行中的 daemon（不启动调度）
awesome-bilibili-bot migrate --preview         预览从旧 DSH 家目录到 app home 的迁移（只读）
awesome-bilibili-bot migrate --confirm         确认并执行迁移（冲突目标先备份）
awesome-bilibili-bot diagnose                  输出脱敏诊断信息
awesome-bilibili-bot provider check            检查 Provider 配置（只报字段，不打印密钥）
awesome-bilibili-bot --help                    显示帮助
```

若未做全局链接，用 `node /绝对路径/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs ...` 等价调用。

也可以在包目录运行 `node selfcheck.mjs` 做独立包预检（检查包元数据/无旧入口 import，并在临时 app home + 回环临时端口上启动一次 daemon、经 MCP SDK 握手、调用 `bili_status` 后优雅停止，不碰真实数据/凭证）。

<a id="install-python"></a>
#### 2. 手动安装 Python / uv 依赖（必读）

**`bili_setup` 是只读就绪探针，不会自动安装任何东西。** 早期版本设置页里的
「装主依赖 / 装转写依赖」安装器没有移植到独立版；请手动创建虚拟环境并安装依赖。

主运行时依赖见 [`vendor/bilibili-mcp/requirements.txt`](vendor/bilibili-mcp/requirements.txt)：
`bilibili-api-python`（>=17.4.1,<18）、`aiohttp`、`mcp`（**必须 <2**）、`qrcode[pil]`、`Pillow`。
需要 Python 3.10+；实践推荐 **Python 3.12**（3.14+ 可能缺少部分依赖的 wheel）。

app home 默认位置：

- **项目目录本身**（从源码/项目目录部署时；`config.json`、凭证、`state/`、`out/`、`.hf-cache/` 等都在项目根）
- 仅当包位于 `node_modules`（npm 全局安装，包目录不应写用户数据）时才退回平台数据目录：
  Linux `$XDG_DATA_HOME/awesome-bilibili-bot`（默认 `~/.local/share/awesome-bilibili-bot`）；
  Windows `%LOCALAPPDATA%\awesome-bilibili-bot`
- 可用环境变量 `BILI_DUTY_HOME` 覆盖（daemon、桥接进程、CLI 必须指向同一个目录）

**Linux / 通用命令：**

```bash
export APP_HOME="${BILI_DUTY_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/awesome-bilibili-bot}"
export PKG_DIR="/absolute/path/to/awesome-bilibili-bot"   # 仓库目录或 npm 全局包目录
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

**Windows 命令（PowerShell）：**

```powershell
$env:APP_HOME = "$env:LOCALAPPDATA\awesome-bilibili-bot"
$env:PKG_DIR  = "C:\Users\<user>\awesome-bilibili-bot"   # 或 npm 全局包目录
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

**把 `pythonPath` 指向 venv（并重启 daemon）：**

配置项 `pythonPath` 默认是 `"python"`（系统 PATH 上的 python）。建议在 `<appHome>/config.json` 中把
`pythonPath` 写成**绝对路径**：

```json
{
  "pythonPath": "/home/<user>/.local/share/awesome-bilibili-bot/.venv/bin/python"
}
```

```json
{
  "pythonPath": "C:\\Users\\<user>\\AppData\\Local\\awesome-bilibili-bot\\.venv\\Scripts\\python.exe"
}
```

或等 daemon 运行后用 MCP `bili_config_update` 更新 —— **工具参数必须把字段包在 `patch` 里**：

```json
{
  "patch": {
    "pythonPath": "/home/<user>/.local/share/awesome-bilibili-bot/.venv/bin/python"
  }
}
```

（Windows 把 `pythonPath` 换成上面的 `C:\\Users\\...\\Scripts\\python.exe` 即可。）

**为什么建议写绝对路径**：daemon 通常以 systemd 用户服务 / Windows 任务计划程序 / 桌面组件启动，
它们的 `PATH` 往往和你登录终端里的不同，`"python"` 很容易指到没装依赖的系统 Python；相对路径又是
相对 daemon 的工作目录（app home）解析，极容易指错。绝对路径明确指向 venv 里的解释器，最不容易出岔子。

**`pythonPath` 只在 daemon 启动时读取，改完必须重启 daemon。** daemon 启动时会把
`mcp_server.py`、`asr.py`、`pack.py`、`favops.py` 从包内铺到 `<appHome>/`（并维护可编辑的 `duty.md` 值班章程），
所以运行时脚本不需要手动复制；如果 `bili_check` 提示运行脚本缺失，重启一次 daemon 即可重新铺好。

<a id="install-asr"></a>
#### 3. 可选：本地转写（ASR）与视频打包下载依赖

`transcribe` 默认关闭。开启后（配置 `transcribe: true`）需要 `faster-whisper`、`yt-dlp`，
并把 `av` 钉在 `<17`（`faster-whisper` 1.2.x 需要的参数在 av 17+ 被移除）。推荐 Python 3.12。

> **视频打包下载**（`bili_download_pack_start` / `bili_download_pack_result`）需要 `yt-dlp` 在 MCP 的 Python 环境里，以及 `ffmpeg` / `ffprobe` 在 PATH 中；包内的本地转写需要 `faster-whisper`（没装也能下载，只是不生成 transcript）。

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

<a id="install-provider"></a>
#### 4. 用项目根 `.env` 配置 Provider（模型）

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

仓库根目录自带一个**不含任何真实密钥的 `.env` 模板**（`BILI_AGENT_API_KEY` 等均为占位符/注释，见仓库里的 `.env`）。本地使用时填入自己的真实值；真实 `.env` 含密钥时**不要提交到 git**（本地可用 `git update-index --skip-worktree .env` 隐藏修改）。

`daemon`、`diagnose`、`provider check` 启动时会自动加载它（`mcp-stdio` 桥接不会加载，密钥不进客户端进程）：

```dotenv
BILI_AGENT_API_KEY=你的 Provider API key
BILI_PROVIDER_BASE_URL=https://api.example.com/v1
BILI_PROVIDER_MODEL=your-model-name
BILI_PROVIDER_SUPPORTS_IMAGES=false
```

- 环境变量里的 `BILI_PROVIDER_BASE_URL` / `BILI_PROVIDER_MODEL` / `BILI_PROVIDER_SUPPORTS_IMAGES`
  会覆盖 `config.json` 里对应的 `providerBaseUrl` / `providerModel` / `providerSupportsImages`；
- `BILI_AGENT_API_KEY` 仍然只从环境变量（或这个 `.env`）读取，绝不写入 `config.json`、日志或仓库；
- 重启 daemon 后生效：`node bin/awesome-bilibili-bot.mjs daemon`（无需再手动 `export`）。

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

检查配置（只打印字段，不打印 key；退出码 0 = 已配置，1 = 未配置）：

```bash
awesome-bilibili-bot provider check
# 输出示例：
# {
#   "configured": true,
#   "baseUrl": "https://api.example.com/v1",
#   "model": "your-model-name",
#   "supportsImages": false
# }
```

例如在 Linux systemd 服务中，`BILI_AGENT_API_KEY` 放在 `~/.config/awesome-bilibili-bot/env`（`chmod 600`），
详见 [docs/service-linux.md](docs/service-linux.md)；Windows 可用用户环境变量或受限文件，详见
[docs/service-windows.md](docs/service-windows.md)。

> **Provider 未配置时**：daemon 仍可正常启动，只读 MCP 工具（搜索、状态、配置读取等）照常可用；
> `bili_run_start` 手动任务会明确以 `provider_unconfigured` 失败并记录原因；自动调度则直接跳过
> （`provider_unconfigured`），不会创建任务、也不会消耗当天的窗口额度。不会假装完成或偷偷改用其他模型。

<a id="install-daemon"></a>
#### 5. 启动常驻 daemon

最小前台启动（适合先验证配置）：

```bash
BILI_AGENT_API_KEY="your-provider-key" awesome-bilibili-bot daemon
# 或（未全局链接时）
BILI_AGENT_API_KEY="your-provider-key" node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs daemon
```

启动成功后会打印 endpoint 与脱敏 setup hints，例如：

```text
awesome-bilibili-bot daemon listening on http://127.0.0.1:38473/mcp
```

- daemon 先获取单实例锁（同一 app home 只允许一个实例；重复启动会明确失败）、生成本地令牌、铺运行时脚本与
  章程、启动回环 HTTP MCP，再启动自动化服务（调度器、私信监听、延迟任务恢复）。
- 监听地址/端口/路径环境变量：`BILI_DAEMON_HOST`（默认 `127.0.0.1`；默认只允许回环地址，显式设置 `BILI_DAEMON_ALLOW_REMOTE=1` 后才允许绑定非回环 IP 如 `0.0.0.0`）、
  `BILI_DAEMON_PORT`（默认 `38473`；`0` 为临时端口，适合测试）、`BILI_DAEMON_PATH`（默认 `/mcp`）。
  客户端桥接的目标端点用 `BILI_DAEMON_URL`（默认 `http://127.0.0.1:38473/mcp`；stdio 桥接仍只允许回环 endpoint）。
- 前台运行时 `Ctrl+C`（SIGINT）或 SIGTERM 会优雅停止：停止接受新工作、协作取消并排空在途任务
  （未完成活动任务落为 `cancelled`，不伪造完成）、关闭 HTTP 与 Python 子进程、释放服务锁后退出 0。
- **没有 `awesome-bilibili-bot status` 子命令**：状态通过 MCP `bili_status`/`bili_check`/`bili_selfcheck`/
  `bili_diagnose` 或 CLI `awesome-bilibili-bot diagnose`、`awesome-bilibili-bot provider check` 查看。
- 日志（CLI logger）写到 stderr 且自动脱敏；`diagnose` 可包含 `duty.log` 尾部（若存在）并遮蔽私信与凭证。
  常驻部署请用系统服务管理器收集日志并设置自动重启：
  - Linux：[docs/service-linux.md](docs/service-linux.md)（systemd 用户服务，密钥放权限 600 的 EnvironmentFile）
  - Windows：[docs/service-windows.md](docs/service-windows.md)（任务计划程序登录时启动 + 失败重启；
    当前**不提供** Windows Service 安装）

<a id="install-mcp-client"></a>
#### 6. 注册 MCP 客户端（Claude Code / Codex / OpenCode / Pi Agent / WorkBuddy / DSH 等）

装好后还需要在你使用的 MCP 客户端里注册标准的 stdio 桥接入口 **`awesome-bilibili-bot mcp-stdio`**。客户端只连本地桥接，真正在后台运行调度/私信/任务的是 daemon；因此请先把 daemon 跑起来，**不要让客户端直接启动 daemon**。客户端配置里不需要、也不应该写入 `BILI_AGENT_API_KEY` 或 B 站凭证。

```bash
# 已把 awesome-bilibili-bot 放进 PATH（npm link / npm 全局安装）
# Claude Code（user 范围全局注册）
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- awesome-bilibili-bot mcp-stdio

# Codex CLI
codex mcp add awesome-bilibili-bot -- awesome-bilibili-bot mcp-stdio
```

未全局安装时，把命令换成 `node /绝对路径/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio`：

```bash
claude mcp add --scope user --transport stdio awesome-bilibili-bot -- \
  node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio

codex mcp add awesome-bilibili-bot -- \
  node /absolute/path/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs mcp-stdio
```

- **Claude Code** 也会读取项目根 `.mcp.json`（可写 `"type": "stdio"`、`"command": "node"`、`"args": [...]`，不要提交凭据）；注册后重启会话，用 `claude mcp list` 或 `/mcp` 检查。
- **Codex** 也支持 `~/.codex/config.toml` 的 `[mcp_servers.awesome-bilibili-bot]`（`command` + `args`，可配 `startup_timeout_sec = 20` / `tool_timeout_sec = 120`）；修改后用 `codex mcp list` 或 `/mcp` 检查。
- **DSH** 把本产品当普通 MCP 客户端接入（不再装旧 DSH 插件）：在 profile 的 `cordis.patch.yml` 里用 `@deepseek-ai/dsh-mcp-client` 配置 `transport: stdio`、`command: node`、`args: [.../bin/awesome-bilibili-bot.mjs, mcp-stdio]`，改动后重载配置并新建 Session；完整 YAML 示例见 [docs/mcp-clients.md](docs/mcp-clients.md)。
- **OpenCode / Pi Agent / WorkBuddy 等任意标准 stdio MCP 客户端**：在客户端的 MCP 配置里用同样的入口即可 —— `command` 填 `awesome-bilibili-bot`、`args` 填 `["mcp-stdio"]`；未全局安装时 `command` 填 `node`、`args` 填 `["/绝对路径/to/awesome-bilibili-bot/bin/awesome-bilibili-bot.mjs", "mcp-stdio"]`（各客户端的字段名/配置文件位置不同，以各自文档为准）。
- 如果 daemon 使用自定义 app home，在客户端条目里加环境变量 `BILI_DUTY_HOME=/absolute/path/to/app-home`（只放路径，不放密钥）。

更完整的客户端配置、Windows 路径、超时与差异说明见 [docs/mcp-clients.md](docs/mcp-clients.md)。

> 旧版 DSH 插件的安装方式已不再适用；旧 DSH 插件用户请先看下面的「[从旧 DSH 插件迁移](#migrate)」。

<a id="install-login"></a>
#### 7. B 站登录

登录通过 MCP 工具完成（先启动 daemon，再把客户端接到 `awesome-bilibili-bot mcp-stdio`）：

1. 调用 `bili_login_start`：返回二维码 `key` 与登录 `url`（若登录服务支持还会附带 `qr` 图片）。
2. 用手机 B 站 App 扫码/打开链接并确认 —— **确认时选「记住我 / 长期」**（选 24 小时明天就得重扫）。
3. 调用 `bili_login_poll({ "key": "<上一步的 key>" })`，状态会依次返回 `waiting` / `scanned` / `ok` /
   `expired`；成功后返回 `state: "ok"`、`saved: true`。
4. 可用 `bili_whoami` 确认当前登录身份（`loggedIn`、`uid`、`username`）。

凭证只写入本机 app home：`<appHome>/bili_credential.json`（登录时自动尽力收紧为仅当前用户可读），
**绝不在工具结果、日志或诊断中返回**，也不会上传到任何地方。若二维码图片没渲染出来，直接打开返回的
`url` 用 B 站 App 扫码即可。

<a id="install-check"></a>
#### 8. 自检

daemon 运行后调用 MCP 工具：

- `bili_setup`：只读就绪探针（`mode: "probe"`, `probeOnly: true`, `started: false`）—— 检查
  `mcp_server.py` 是否已铺好、`pythonPath` 是否可执行、`import mcp, bilibili_api` 是否通过；
  **不会安装或启动安装**。依赖缺失时请回到「[手动安装 Python 依赖](#install-python)」。
- `bili_check`：逐项检查配置、Python、运行时脚本、B 站登录、Provider；`bili_selfcheck`：在 check 基础上
  附带 daemon 状态与任务存储可读性。
- `bili_diagnose` / CLI `awesome-bilibili-bot diagnose`：输出脱敏诊断信息。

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
