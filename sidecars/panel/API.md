# Claude Code 协作面板 — 接口约定

后端：`main.mjs`（Antigravity sidecar，`sidecar_sdk`）。前端：`index.html` + `md.js` + `i18n.js`（界面文案词典，zh-CN / en）+ `app.js` + `styles.css`。
数据来自 `cc-for-agy` 技能的 `ccb.py`（`skills/cc-for-agy/scripts/ccb.py`）在项目根目录下写的 `.agy-cc/`。

- GET 请求不需要令牌；POST 必须带 `X-Sidecar-Token`。在宿主里用 `window.sidecar.fetch`，它会自动带上令牌；单独运行时 `preload.js` 从 URL 的 `?token=` 读取令牌。
- 所有路径参数都用绝对路径（Windows 形如 `D:\x\y`），workspace URI（`file:///d%3A/...`）也可以。
- 时间：`*Ts` / `ts` 是 Unix 秒（浮点）；`*At` 是本地时间 ISO 字符串（无时区）；`elapsedS` 是秒。

## GET /api/info
`{build:{css,js}, version, skillDir, ccbExists, configFile, projectsFile, conversationId, efforts:[...], langs:['auto','zh-CN','en'], builtin:{effort,model,lang}, maxParallel}`

## GET /api/follow?conversation=C&workspaces=<JSON 数组字符串>
面板「跟随当前对话」用。`conversation` 取 `window.sidecar.conversationId`。
在当前工作区和 ccb 用过的最近 12 个项目里找 `meta.agy_conversation == C` 的最新一次运行；找不到时退回当前工作区里最近活动的团队，再退回所有项目里最近活动的团队。
`{project|null, team|null, runId|null, by:'conversation'|'workspace'|'recent'|'none'}`

## GET /api/models[?refresh=1]
Claude Code 账号可选的模型，来自 `ccb.py models --json`（向 Claude Code 发 initialize 控制请求，不调用模型；缓存在 `~/.agy-cc/models.json`，24 小时）。
`{models:[{value, resolvedModel, displayName, description, supportsEffort, supportedEffortLevels, supportsFastMode}], fetchedAt, stale?, error?}`。
`value` 就是可以写进 `--model` / 默认模型的值；`value:'default'` 一项表示「跟随 Claude Code」，它的 `resolvedModel` 是账号当前的默认模型。

## GET /api/projects?workspaces=<JSON 数组字符串>
`workspaces` 取自 `await window.sidecar.getWorkspaceUris()`。返回结果里，当前工作区排在前面，之后是 ccb.py 记录的最近项目（`~/.agy-cc/projects.json`，只列出有数据的）。
`{projects:[{path, name, source:'workspace'|'recent', hasData, teams, running, lastActivity(ISO|null)}]}`

## GET /api/state?project=P[&etag=E]
- 目录下没有 `.agy-cc`：`{project, empty:true, teams:[], config, quota, build}`
- 没有变化，且没有工人在运行：`{unchanged:true, etag}`
- 否则：
```
{project, projectName, maxParallel, etag, now,
 running:[{team, name, runId}],
 config:{effort, model|null, lang:'auto'|'zh-CN'|'en'},   // 当前生效的用户级默认值
 rateLimit:null | {status, type, resetsAt, windows:[{window:'five_hour', utilization:0..1, resetsAt, status}], ts},
 quota:{session:null|{pct, resetsTs, resetsText, ts, source:'usage'|'run'},   // 5 小时窗口，取两个来源里较新的
        weeks:[{label, pct, resetsTs, resetsText}], fetchedTs, status, refreshing, error},
 build:{css, js},                              // 前端文件版本号，变了就热替换样式 / 提示刷新
 teams:[{
   name, boardHead, boardCount, lastPostTime,
   workers:[{name, state, role, mode, model, effort, totalCostUsd, runCount, lastRun, sessionId,
             lastReport, worktree, landed, createdAt, updatedAt, posts, lastPostSeq,
             current:null | {runId, state, elapsedS, activity:{time:'HH:MM:SS', kind, text}|null, thinkingTokens, liveCostUsd}}],
   runs:[RunSummary...]                        // 新的在前
 }]}
```
`totalCostUsd` 是这个工人各次运行的单次费用之和，运行中的那次按 `liveCostUsd` 计入。

工人 `state`：`starting` | `running` | `waiting`（上次已完成，空闲）| `failed` | `stopped` | `timeout` | `crashed`（进程已不在）| `retired`。
`activity.kind` 取 progress.log 的类型：`start init tool say toolerr retry limit result stop error raw`。

RunSummary：
```
{runId, name, kind:'run'|'send', role, mode, model, modelRequested, effort, state, reportStatus:'done'|'checkpoint'|'blocked'|'failed'|null,
 summary, error, createdAt, createdTs, endedAt, elapsedS, turns, costUsd, sessionCostUsd, liveCostUsd, agyConversation,
 sessionId, resumedSession, forked, worktree, boardSeqBrief, boardSeqResult, permissionDenials(次数), timeoutMin, rateLimit}
```
- `costUsd`：这一次运行花的钱。Claude Code 续接同一会话时报告的是会话累计值；ccb 现在已在记录时减掉，早期版本没有 `session_cost_usd` 的记录由后端按时间顺序换算。`sessionCostUsd` 是会话累计值。
- `liveCostUsd`：只在运行中有值。读 Claude Code 的会话记录（`~/.claude/projects/<目录>/<会话>.jsonl`，含 `subagents/`），把本次运行开始以后每条回复的 token 用量按公开单价折算；运行结束后以 `costUsd` 为准。
运行的 `state`：`starting` | `running` | `finished` | `failed` | `stopped` | `timeout` | `crashed`。

## GET /api/board?project=P&team=T[&since=S]
`{head, total, posts:[{seq, agent, text, time:'YYYY-MM-DDTHH:MM:SS', mentions:['advisor','coordinator','all',...]}]}`。只返回 `seq > since` 的帖子。
帖子正文是 Markdown，可能用 `#12` 引用其他帖子，用 `@name` 提及工人。协调者（Antigravity）的 agent 名是 `coordinator`。

## GET /api/run?project=P&team=T&run=R
```
{summary:RunSummary, meta:{...原始 meta.json}, prompt:{text,truncated,length}|null, result:{...}|null,
 structured:obj|null, progress:[{time,kind,text}], stderr:'...', argv:[...]|null, cwd, protocol:'附加的协作协议全文'|null,
 files:{'prompt.md':{path,uri,size}, 'result.md':..., 'events.jsonl':..., ...}, dir, dirUri}
```
在宿主里打开文件：`window.sidecar.ui.toggleAuxPane({tabType:'fileView', uri})`。

## GET /api/events?project=P&team=T&run=R&offset=N
增量读取 `events.jsonl`。从 `offset=0` 开始，以后每次传上次返回的 `offset`。`more:true` 表示还有内容，应立即再取一次。
`{offset, size, more, state, items:[Item...]}`。每个 Item 都有 `k` 和 `ts`（秒或 null；早期版本的旧记录没有时间）：

| k | 字段 | 含义 |
|---|---|---|
| `init` | model, permissionMode, tools(数量), mcp[], sessionId, cwd, version | 会话启动 |
| `thinking` | tokens, tsEnd | 思考中（连续的已合并，tokens 是估算值；跨批次的要在前端合并：前一条也是 thinking 就更新它）。思考内容本身已加密，看不到 |
| `thought` | text | 可读的思考文本（少见） |
| `text` | text | Claude 说的话（Markdown） |
| `tool` | id, name, input(对象) | 工具调用 |
| `result_of` | id, error(bool), text | 工具结果，用 `id` 对应 `tool.id` |
| `denied` | tool, toolUseId, reason, message | 权限拒绝 |
| `retry` | attempt, maxRetries, error, status, delayMs | API 重试 |
| `limit` | status, type, resetsAt | 触发额度限制 |
| `note` | text, code? | 其他提示；`code:'compacted'` 表示上下文已压缩，前端按界面语言显示 |
| `final` | subtype, isError, turns, costUsd, durationMs, apiMs, stopReason, usage, denials[] | 本次调用结束 |
| `raw` | text, code?, mb? | 无法解析的行；`code:'big_event'` 表示跳过了一条约 `mb` MB 的超大事件 |

常见工具 `input` 的字段：Read/Edit/Write 用 `file_path`（Edit 另有 `old_string`/`new_string`，Write 另有 `content`）；Bash 用 `command`、`description`；Grep 用 `pattern`、`path`；Glob 用 `pattern`；WebSearch 用 `query`；WebFetch 用 `url`、`prompt`；TodoWrite 用 `todos[]`；Agent/Task 用 `description`、`prompt`。

## GET /api/config
`{defaults:{effort,model,lang}, builtin, efforts, langs, file}`

`file` 即用户级配置 `~/.agy-cc/config.json`（可用环境变量 `CCB_CONFIG` 覆盖），与 `ccb.py config` 共用。

`lang` 是面板的界面语言：`'auto'`（默认，跟随系统语言；配置文件里不写 `lang` 字段）、`'zh-CN'` 或 `'en'`。配置文件里写 `'zh'` 也按 `'zh-CN'` 处理，非法值按 `'auto'` 处理。面板每次启动端口都会变，`localStorage` 不能跨次保留，所以语言设置存在这个文件里。

除 `effort`、`model`、`lang` 外，它还可能有可选的 `python` 字段：由 `ccb.py doctor` 自动写入当前解释器的绝对路径，面板调用 `ccb.py`（如停止工人、查询模型和额度）时据此定位 Python。查找顺序：环境变量 `CCB_PYTHON` → `config.json` 的 `python` → `python` → `python3` → `py -3`；在找到可用解释器之前，每次调用都会重新读取配置，运行 `doctor` 后无需重启面板。

## POST /api/config
请求体：`{effort?:'low'|'medium'|'high'|'xhigh'|'max', model?:string|null|'default', lang?:'auto'|'zh-CN'|'zh'|'en'|null}` 或 `{reset:true}`。model 传空、null 或 `default` 都表示「不指定，沿用 Claude Code 自己的设置」。
`lang` 传空、null 或 `auto` 时删除配置里的 `lang`（回到跟随系统语言）；`zh` / `zh-CN` 存为 `zh-CN`，`en` 存为 `en`；其它值返回 HTTP 400。
`reset` 只清除 `effort` 和 `model`，保留 `python`、`lang` 等其它字段。返回 `{ok:true, defaults}`，出错时 HTTP 400 `{error}`。

## POST /api/usage
请求体：`{force?:bool}`。在后台运行 `ccb.py usage`（约 25 秒，不消耗额度），立即返回 `{ok:true, refreshing:true}`；结果出现在之后 `/api/state` 的 `quota` 里。
面板开着时（90 秒内有过 `/api/state` 请求）后端每 5 分钟自动查一次；5 小时窗口过了重置时间也会立即重查。

## POST /api/stop
请求体：`{project, team, name}`。后端调用 `ccb.py stop`（它会等约 10 秒确认停止；接口整体超时 40 秒）。没有宿主令牌时所有 POST 都返回 403。返回 `{ok, message}`。

## 宿主能力（`window.sidecar`，单独运行时不存在或为空）
- `conversationId`：面板所在的 Antigravity 对话（协调者）
- `getWorkspaceUris()` / `onWorkspaceChange(fn)`
- `agent.sendMessage(text)`：给当前对话发消息（发给协调者）
- `ui.toggleAuxPane({tabType:'fileView', uri})`、`ui.setTabTitle(title|null)`、`ui.toggleConversation(id)`
- 主题：宿主把 CSS 变量（`--background --foreground --card --primary --primary-foreground --muted --muted-foreground --border --secondary --error --placeholder` 等）写到 `:root`，页面只用这些变量，加上本地的后备值。

## 前端深链参数
`/?tab=members|board|runs|settings`、`&team=<团队>`、`&run=<runId>`（直接打开某次运行的详情）、`&sub=timeline|prompt|result|meta`、`&project=<绝对路径>`（固定项目）、`&theme=dark`（单独打开页面时强制暗色）、`&conversationId=<对话>`（单独打开时模拟所在对话）、`&lang=en|zh-CN|auto`（临时指定界面语言，只影响当前页面，不写入配置；`auto` 等于不传）。
界面语言的优先级：URL 参数 `lang` > 配置里的 `lang` > 系统语言（`navigator.languages` / `navigator.language` 以 `zh` 开头时用简体中文，否则用英文）。在设置页切换语言会立即重绘并写入配置。
带 `project` 或 `team` 时不跟随对话；否则默认跟随，手动切换只在本次打开期间有效，宿主推送新的工作区后恢复跟随。
在宿主里，查询串优先从 `window.__ANTIGRAVITY_SIDECAR_SEARCH__` 读取。
