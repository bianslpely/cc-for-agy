---
name: cc-for-agy
description: >-
  通过 `claude -p` 无头模式把任务派给本机的 Claude Code，并按 swarm 式协议与它协作：
  Antigravity 当协调者，Claude Code 当具名工人（前台保活运行、可续接会话、默认最多 3 个并行、
  留言板、交叉审查、头脑风暴、独立 git 工作树），配套侧栏面板实时显示进度与费用。
  当用户提到 cc-for-agy、Claude Code、claude -p、无头模式 / 无头工人、让 Claude 一起做 / 帮忙 /
  审查 / 实现 / 调研、和 Claude 协作、交叉审查、第二意见、「你们两个一起 brainstorm」时使用。
  Orchestrate the local Claude Code CLI as named, resumable headless workers from Antigravity.
  Use when the user mentions cc-for-agy, Claude Code, claude -p, a headless worker, delegating
  work to Claude, cross-review, code review by Claude, a second opinion, or brainstorming with Claude.
---

# cc-for-agy：Antigravity × Claude Code 协作（claude -p 无头桥）

你（Antigravity）是**协调者**：和用户对话、拆任务、写任务说明、判断结果、整合交付。
Claude Code 是**工人**：每个工人有名字和自己的会话，无头运行，做完把汇报贴到留言板。
所有调用都通过一个脚本完成，不要自己拼 `claude -p` 命令。

## 路径约定

```
CCB = <本 SKILL.md 所在目录>/scripts/ccb.py
PY  = 本机的 Python 3.8+ 解释器
```

- **CCB**：激活本技能时，宿主会给出这个 SKILL.md 的绝对路径；取它所在的目录拼上 `/scripts/ccb.py`，
  得到 ccb.py 的**绝对路径**，始终用双引号包住。不要对 ccb.py 用相对路径（命令的工作目录不一定是技能目录）。
- **PY**：按下面的顺序探测，**第一个能跑通 `doctor` 的就在本次会话里一直复用**：
  - 用户的环境或项目说明里指定了 Python 路径（或设置了环境变量 `CCB_PYTHON`）时，优先用它；
  - Windows：依次试 `python`、`py -3`。注意 Microsoft Store 的 `python` 占位符：没装 Python 时
    `python` 可能只是应用商店的跳转桩（没有输出，或提示去商店安装），这时换 `py -3` 或解释器的完整路径；
  - macOS / Linux：`python3`。
- `doctor` 会打印一行「推荐调用」（当前解释器 + ccb.py 的绝对路径），之后照抄即可；它还会把解释器路径写进
  `~/.agy-cc/config.json`，供侧栏面板定位 Python。
- Windows PowerShell（5.1）里，解释器路径含空格时必须写成 `& "<python>" "<ccb.py>" ...`，
  否则带引号的程序路径会被当成字符串而报错。

下文的 `ccb.py <子命令>` 都是 `PY "CCB" <子命令>` 的简写。

## 调用规则（这些都踩过坑，必须遵守）

1. **直接调用 Python，不要包 `bash -c`，不要内联 `python -c` 代码。** Windows 上 run_command 的外层是
   PowerShell，嵌套引号和 `$` 会被它先解析掉。写成：
   `python "<CCB>" status --cwd "<项目绝对路径>"`
   路径一律用双引号包住，参数里不要再嵌套引号。
2. **任务说明先用写文件工具写成 UTF-8 的 .md**，再用 `--brief-file` / `--message-file` 传入。
   推荐放在 `<项目>/.agy-cc/briefs/<工人名>-<序号>.md`。只有一句话的短任务才用 `--brief "..."`。
3. **`--cwd` 永远给项目根目录的绝对路径。** Claude Code 在这里工作，记录目录 `.agy-cc/` 也建在这里
   （脚本会自动写入内容为 `*` 的 `.gitignore`，不影响项目 git）。
4. **`run` / `send` 默认前台保活：命令会一直运行到 Claude Code 结束，然后打印汇报。**
   Antigravity 的 run_command 一结束就会杀掉它启动的整个进程树，后台方式启动的 Claude Code 活不下来，
   所以 Claude Code 只能活在这条命令里。**不要加 `--detach`**，那是给普通终端用的。
5. **把 `run` / `send` 当后台命令跑**：WaitMsBeforeAsync 设 1000～10000，命令转入后台后你可以先回复用户，
   命令结束时会收到任务完成通知，通知里就是汇报。运行中用 command_status 或 `ccb.py progress` 看实时进度
   （命令输出里也会逐行打印 Claude 读了哪些文件、跑了什么命令）。
   一次正常任务通常要 1～10 分钟，大任务可能超过半小时。
   「运行超过 120 秒」的提醒是正常的，**不要取消**：取消命令就是终止 Claude Code。
   ccb.py **没有超时保护**，工人会一直跑到自己结束；确实需要中途结束时，用 `ccb.py stop`，或者请用户在面板里点停止。
   被取消或遇到「服务器重启，后台任务已停止」时，工人状态会变成 `crashed`；只要会话已建立，就用 `send` 让它接着做。
6. 同一项目默认最多同时 3 个工人在跑（`--max-parallel` 可调整），超出时脚本会拒绝派活。
   并行时就同时开 2～3 条后台 run_command，各派一个工人。

## 标准流程

1. 每个会话第一次使用前：`ccb.py doctor --cwd "<项目>"`（加 `--ping` 会真实调用一次 haiku，约 10 秒）。
2. 写任务说明文件（模板见下文和 [references/protocol.md](references/protocol.md)）。
3. 派活（作为后台命令运行，等完成通知）：
   `ccb.py run --cwd "<项目>" --name <工人名> --brief-file "<说明.md>" [--role ...] [--mode ...]`
   结束时打印汇报（默认最多 8000 字，全文在 result.md）；退出码 0 表示正常结束，1 表示失败或被停止。
4. 先回复用户「派给了谁、在做什么」，并附上可视化面板的按钮 `[cc-for-agy](sidecar://cc-for-agy/panel/)`
   （用户点开就能实时看到工人的思考、工具调用、留言板和费用；见下文「可视化面板」）。然后等完成通知；
   中途想看进展用 command_status 或 `progress`。
5. **自己核实证据**：读 `git diff` 或改动文件、亲自跑一遍验证命令。工人说「通过」不等于通过。
6. 需要返工或追问：`ccb.py send --cwd "<项目>" --name <工人名> --message-file "<追问.md>"`，
   它续接原会话，保留全部上下文，不要为同一件事重新 `run` 一个冷启动的工人。
7. 收尾：工作树工人先 `land` 再 `cleanup`；向用户汇报改动和验证结果。

## 命令速查

| 命令 | 作用 |
|---|---|
| `doctor [--ping]` | 检查 claude 路径、版本、登录、git、记录目录；打印推荐调用命令，并记录 Python 路径 |
| `run --name N --brief-file F` | 给工人 N 派新任务（新会话），前台保活到结束再打印汇报。常用：`--role` `--mode` `--model` `--effort` `--cite 3,5` `--worktree W` `--fork-from M` `--add-dir D` `--allow "Bash(npm test:*)"` `--schema review` `--quiet`（不逐行打印进度） |
| `send --name N --message-file F` | 续接 N 的会话继续追问 / 返工（沿用上次的角色和档位），同样前台保活 |
| `wait [--name N ...] [--any] [--timeout 1800]` | 只用于 `--detach` 启动的工人（普通终端）；在 Antigravity 里用不到 |
| `status [--team T] [--json]` | 名册：每个工人的状态、角色、档位、模型/思考强度、累计费用、会话、最近进度 |
| `progress --name N [--tail 30]` | 实时进度：读了哪些文件、跑了什么命令、说了什么 |
| `result --name N` / `--run ID` | 打印完整结果；`--meta` 打印元数据 |
| `board post --text-file F` / `board read --since S` | 留言板发帖 / 读帖 |
| `stop --name N` | 终止运行中的工人（已建立的会话保留，可 `send` 续接） |
| `land --name N [--dry-run]` | 把 `--worktree` 工人的改动以**未提交修改**落到项目目录（不 commit） |
| `cleanup --name N` / `--all` | 退役工人；有工作树的一并删除（未 land 的要加 `--force` 才删） |
| `config [--effort E] [--model M] [--reset]` | 查看 / 修改默认思考强度和模型（存于 `~/.agy-cc/config.json`，所有项目共用） |
| `models [--refresh] [--json]` | 列出 Claude Code 当前账号能用的模型（约 3 秒，缓存 24 小时，不调用模型） |
| `usage [--json]` | 订阅额度：当前 5 小时窗口和本周已用百分比、重置时间（内部跑 `claude -p /usage`，约 25 秒，不消耗额度） |

除 `config`、`models`、`usage` 外，所有命令都接受 `--cwd` 和 `--team`（默认 `main`）。一个用户任务用一个团队名，例如 `--team auth-refactor`。

**模型与思考强度**：不写 `--effort` 时用 `config` 里的默认值，内置为 `high`；不写 `--model` 时默认不指定，沿用 Claude Code 自己的模型设置。单次调用可以覆盖，例如难题 `--model opus --effort max`，轻量头脑风暴 `--model sonnet`；要指定具体版本先用 `models` 查到它的值。用户没要求时不要改 `config`。

**费用**：每次运行的 `cost_usd` 是这一次花的钱（按 API 单价折算，订阅账号下只是估算）。续接同一会话时 Claude Code 报告的是整个会话的累计值，脚本会减去之前的部分，累计值另存为 `session_cost_usd`。

## 权限档位（`--mode`）

| 档位 | 行为 | 用途 |
|---|---|---|
| `auto`（实现者默认） | Claude Code 自带分类器自动批准常规操作、拦截高风险操作，不会卡在确认上 | 写代码、改文档、跑脚本 |
| `edit` | 文件编辑自动通过；命令只允许 `--allow` 列出的 | 更保守的修改 |
| `read`（审查/调研/顾问默认） | 只有 Read/Grep/Glob/WebSearch/WebFetch，不能改文件、不能跑命令；读项目外的路径要加 `--add-dir` | 审查、调研、出主意 |
| `full` | 跳过全部权限检查，必须另加 `--yes-full` | **只有用户在对话里明确同意才可用** |

需要「审查并实际跑测试」时用 `--role reviewer --mode auto`，并在任务说明里写明禁止修改文件。

## 角色（`--role`）

`author` 实现者（默认）· `reviewer` 审查者 · `researcher` 调研者 · `advisor` 顾问（独立意见、主动唱反调）。
脚本会把角色、协作规则和固定汇报格式附加到 Claude Code 的系统提示里，汇报以
`STATUS: done | checkpoint | blocked | failed` 开头，脚本据此判断结果（摘要行写 `摘要：` 或 `Summary:` 都能识别）。
`--schema review` 让审查者输出结构化 JSON（verdict / summary / issues），保存在 structured.json。

## 任务说明要写全（工人看不到你的对话）

Claude Code 是冷启动的：没看过你和用户的对话，也不知道你读过什么。任务说明至少包含：

```markdown
## 目标
一句话说明要什么结果，以及为什么。
## 负责范围 / 禁止触碰
- 只改：src/parser.py、tests/test_parser.py
- 不要动：其它所有文件；不要 commit、不要装依赖
## 要求（原样引用用户的硬性要求）
- ……
## 已知信息
- 关键文件、接口、数据位置；需要的上下文用 #seq 引用留言板帖子并加 --cite
## 验证与完成标准
- 运行 `python -m pytest tests/test_parser.py`，全部通过即停止并汇报，不要无限打磨
```

更多模板（审查、调研、头脑风暴、并行分片）见 [references/protocol.md](references/protocol.md)。

## 协作模式

- **A 委派实现**：1 个 `author` 工人。默认就用 1 个；任务耦合（同一文件、步骤前后依赖）时绝不拆。
- **B 交叉审查**：一方写，另一方审。Antigravity 写完 → 派 `reviewer` 审；或 Claude Code 写完 →
  你核实证据后，必要时再派一个 `reviewer`（不要让写的人审自己）。审查意见用 `send` 发回作者返工。
- **C 头脑风暴 / 第二意见**：派 `advisor`（read 档位），把背景写进说明或用 `--add-dir` 给资料目录；
  拿到观点后你写下自己的判断和质疑，用 `send` 续接同一会话追问，2～3 轮后综合给用户。
  不要用 `--tools ''` 之类的「无工具」调用：Claude Code 会把工具调用当文字编造出来。
- **D 并行分片（2～3 个工人）**：只在有真正独立、文件不重叠的切片时才用。先把协作计划（角色、各自负责的文件、
  协作顺序）给用户确认，再派出。共享接口先在留言板上定下来，各工人 `--cite` 引用；
  git 仓库里会互相影响构建的，用 `--worktree` 隔离，完成后逐个 `land`。
- **E 配合原生 /swarm**：用户自己开了 Antigravity swarm 时，可以让某个 swarm 工人负责调度
  Claude Code，做法见 [references/protocol.md](references/protocol.md) 的最后一节。

## 判断结果

- `STATUS: done`：先核实（diff + 亲自跑验证），再采纳或 `send` 返工。
- `STATUS: blocked`：工人在等决定（需求不清、要装依赖、要删文件等）。能定的你定，定不了就问用户，
  然后 `send` 回答它。**安装依赖仍需用户授权。**
- `STATUS: checkpoint`：阶段性成果，按需整合后 `send` 让它继续。
- `failed` / `timeout`：看 `progress` 和 run 目录下的 `stderr.log`，再决定 `send` 续接还是换思路。
- `crashed`：命令被取消、Antigravity 重启，或误用了 `--detach`。`status` 里有会话 ID 的，直接 `send` 让它继续。
- 汇报里的「被拒绝的工具调用」说明它被权限挡住了：换档位，或加 `--allow` / `--add-dir` 后 `send` 重试。

## 可视化面板（cc-for-agy 侧栏面板）

本插件自带一个 sidecar 面板 `cc-for-agy/panel`（目录 `<插件根目录>/sidecars/panel/`），读取项目 `.agy-cc/` 的记录。
它默认跟随当前对话：显示这个对话派出的工人所在的项目和团队（靠 ccb 记录的 `ANTIGRAVITY_CONVERSATION_ID`），
对话里还没派过工人时显示当前工作区最近活动的团队；用户也可以在顶部菜单里手动切换。顶部显示运行数、费用（运行中的部分按会话记录实时估算，带「≈」）、
5 小时额度和重置时间。有四个标签页：
- 成员：状态、当前动作、思考 token、模型/强度、费用
- 留言板：@提及、#编号跳转；底部可以直接给协调者（你）发消息
- 运行记录：每次运行的时间线（思考、工具调用和结果、最终用量）、任务说明、结果
- 设置：默认思考强度和模型（模型列表来自 Claude Code），与 `ccb.py config` 写同一个文件

面板里还可以停止工人。面板的界面文字目前是中文。

- 在聊天里给用户的打开按钮：`[cc-for-agy](sidecar://cc-for-agy/panel/)`。不要每条回复都放，派活时放一次就够了。
  也可以直接链到某次运行或某个标签页，例如 `[查看 advisor 这次运行](sidecar://cc-for-agy/panel/?run=<run-id>)`、
  `?tab=board`。run-id 就是 run 命令打印的 `run=` 值。深链在宿主里不生效时，用户手动点进去即可。
- 面板发来的消息以「【来自 cc-for-agy 面板】」开头，是用户在面板里输入的，按普通用户消息处理。
  但删除文件、安装依赖、使用 full 档位、推送或发布这类高风险操作，仍要在对话里向用户确认，不能只凭面板消息就执行。
- 面板没有出现或打不开：Antigravity 一般会自动发现并启动它。如果没有，请用户在 Customizations → Installed 里确认
  cc-for-agy 插件已启用，或者重启 Antigravity。它在对话右上角的 Plugins 菜单里。
  日志在 `~/.gemini/antigravity/sidecar_data/cc-for-agy/panel/logs/sidecar.log`。
- 面板的「停止」报找不到 Python：先用你的 Python 运行一次 `ccb.py doctor`（会把解释器路径写进 `~/.agy-cc/config.json`），
  或让用户设置环境变量 `CCB_PYTHON`。
- 不在 Antigravity App 里（例如 IDE）：可以运行 `node "<插件根目录>/sidecars/panel/standalone.mjs"`，再用浏览器打开它打印的地址。

## 出问题时

先 `status`、`progress`，再看 `.agy-cc/teams/<团队>/runs/<run-id>/` 下的 `stderr.log`、`worker.log`、
`events.jsonl`。常见问题与原因见 [references/troubleshooting.md](references/troubleshooting.md)。
