# 常见问题与原因

前几条是 Antigravity 直接手动调用 `claude -p` 时容易遇到的失败，ccb.py 已针对它们做了处理。

| 现象 | 原因 | 处理 |
|---|---|---|
| 输出文件 2 分钟都是 0 字节，以为卡死后取消 | `--output-format json` 只在结束时一次性输出；一次正常任务要 1～10 分钟 | ccb 用 stream-json，实时写 progress.log；用 `progress` 看进展，不要取消重来 |
| `Warning: no stdin data received in 3s` | 没给 stdin，claude 等了 3 秒才继续 | ccb 总是把任务说明从 stdin 喂进去 |
| `python -c "..."`、`pwsh -Command "... $_ ..."` 报语法错误 | Windows 上 run_command 的外层是 PowerShell，嵌套的引号和 `$` 被它先解析掉 | 只用 ccb.py 的子命令；直接调用 Python 解释器（`doctor` 打印的「推荐调用」），不包 `bash -c`；长文本写文件 |
| PowerShell 报 `Unexpected token`，命令开头是带引号的 Python 路径 | PowerShell 把带引号的程序路径当成字符串表达式 | 写成 `& "<python>" "<ccb.py>" ...`；路径不含空格时也可以不加引号 |
| `python` 没有任何输出，或提示去 Microsoft Store 安装 | Windows 的 `python` 是应用商店占位符，本机并没有装这个 Python | 换 `py -3`，或用解释器的完整路径 |
| 回复里出现 `<invoke name="Glob">` 之类的 XML | 用 `--tools ''` 禁掉了所有工具，但系统提示仍描述工具，模型把工具调用写成了文字 | 不要用无工具调用；需要只读就用 `--mode read` |
| 任务刚开始就提示权限被拒（dontAsk） | read 档位只能读项目目录（`--cwd`）内的文件 | 项目外的资料加 `--add-dir "<目录>"` 后 `send` 重试 |
| 汇报里「被拒绝的工具调用」很多 | 档位不够（read 不能跑命令；edit 只允许 `--allow` 的命令；auto 会拦截高风险命令） | 换档位或加 `--allow "Bash(npm test:*)"`；被 auto 拦下的高风险操作先问用户 |
| `并发上限 3 已满` | 同一项目已有 3 个工人在跑（默认上限） | 等其中一条 run 命令结束，或 `stop`；确有需要可用 `--max-parallel` 调整 |
| `工人 X 正在运行` | 同名工人还没结束 | 等那条命令结束；真要并行就换个名字 |
| `run` 一启动就结束，随后状态 `crashed`、会话为 `-` | 用了 `--detach`：Antigravity 的 run_command 结束时会杀掉它启动的整个进程树，脱离出去的后台进程也活不下来 | 在 Antigravity 里不要加 `--detach`，用默认的前台保活 |
| 状态 `crashed`（有会话 ID） | 命令被取消、Antigravity 提示「服务器重启，后台任务已停止」、或电脑重启 | 会话一建立就登记进名册，直接 `send` 让它接着做 |
| 状态 `timeout`（只会出现在早期版本的记录里） | 早期版本有超时保护，超时就会被终止；现在已取消 | 会话都已保存：`send` 让它从断点继续 |
| `--worktree 要求 --cwd 是仓库根目录` | 工作树按整个仓库创建，子目录项目无法 land | 换成在仓库根运行，或不用工作树、改为文件严格不重叠 |
| `land` 报补丁无法干净应用 | 主目录的同一处已有其它改动 | 先处理主目录的冲突改动，或让工人基于最新代码重做 |
| 屏幕输出中文乱码 | 终端编码不是 UTF-8 | 结果以文件为准：直接读 `result.md`；或设置环境变量 `CCB_STDOUT_ENCODING`（例如 `gbk`） |
| `找不到 claude 可执行文件` | Claude Code 未安装，或装在宿主进程的 PATH 之外（从图形界面启动的应用常见） | 设置 `CCB_CLAUDE_EXE` 为 claude 可执行文件的完整路径。Windows 的 npm 版在 `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`；macOS / Linux 会自动再找 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、`~/.npm-global/bin` |
| 点 `sidecar://cc-for-agy/panel/` 没反应，或插件里看不到 cc-for-agy 面板 | Antigravity 还没重新扫描插件，或 cc-for-agy 插件被停用（正常情况下会自动发现并启动） | 在 Customizations → Installed 里确认 cc-for-agy 已启用，必要时重启应用；日志看 `~/.gemini/antigravity/sidecar_data/cc-for-agy/panel/logs/sidecar.log` |
| 面板显示「该目录下没有 .agy-cc 协作记录」 | 当前对话还没派过工人，工作区也不是派活时 `--cwd` 指定的目录 | 点顶部的「项目 / 团队」菜单选别的项目（每次派活都会登记到 `~/.agy-cc/projects.json`）。派过工人之后面板会自动跟到那个项目 |
| 面板没有跟着当前对话切换 | 手动选过项目或团队（本次打开期间不再跟随），或者那次运行的 meta 里没有 `agy_conversation`（早期版本的记录） | 在顶部菜单里点「跟随当前对话」；旧记录只能按工作区跟随 |
| 面板的「停止」报找不到 Python | 面板进程的 PATH 里没有 Python 3.8+（从图形界面启动的应用常见） | 先用你的 Python 运行一次 `ccb.py doctor`，它会把解释器路径写进 `~/.agy-cc/config.json`，面板下次调用时自动使用，无需重启；或者设置环境变量 `CCB_PYTHON` 指向解释器 |
| 面板时间线没有时间 | 那次运行是早期版本派出的，事件里没有时间戳 | 之后派出的运行会有 |
| 面板的额度显示「—」，或提示查询失败 | 额度来自 `ccb.py usage`（内部跑 `claude -p /usage`）和工人运行时的额度事件，两者都还没有数据，或 Claude Code 没登录 | 点一下额度重新查询（约 30 秒）；命令行运行 `ccb.py usage` 看具体报错 |
| 设置里的模型列表是空的 | `ccb.py models` 读取失败（claude 找不到、没登录，或 Claude Code 版本太旧不支持 initialize 控制请求） | 点「重新读取」；命令行运行 `ccb.py models --refresh` 看报错。读不到时仍可用「自定义模型名」 |
| 运行中的费用带「≈」，结束后数字变了 | 运行中按会话记录和公开单价估算；结束后换成 Claude Code 自己结算的值 | 正常现象。估算读的是 `~/.claude/projects/<目录>/<会话>.jsonl`，找不到会话记录时不显示 |

## 设计上的几点说明

- **为什么不用 npm 的 `claude.cmd`**：.cmd 会经过 cmd.exe 重新解析参数，中文、引号、`%`、`&` 都可能出错。
  ccb.py 直接启动它指向的 `claude.exe`。
- **为什么默认不加载 MCP**：加了 `--strict-mcp-config`，启动更快，也避免工人误用邮件、云盘等外部工具。
  确实需要时加 `--mcp`。
- **嵌套调用**：如果从另一个 Claude Code 会话里运行 ccb.py（例如测试），脚本会去掉宿主注入的
  `CLAUDECODE`、`CLAUDE_CODE_*` 会话变量，子进程按独立会话启动。从 Antigravity 调用时没有这些变量，不受影响。
- **工人会读取用户自己的 Claude Code 配置**（例如 `~/.claude/CLAUDE.md`），所以回复语言和沟通习惯跟随用户的设置。
  ccb 附加的协作规则把「需要问用户」的情况统一改成 `STATUS: blocked` 交回协调者，并约定工人不改项目的日志和记忆文件。
- **macOS / Linux 的进程清理**：claude 在独立的进程组里运行；ccb 收到 SIGTERM / SIGHUP / SIGINT 时会先结束整个进程组，
  避免宿主结束命令后留下孤儿进程。
- **会话位置**：Claude Code 的会话保存在 `~/.claude/projects/<目录名>/`，只能在同一个工作目录下续接；
  ccb 在 roster.json 里记了每个工人的会话目录，`send` 会自动切过去。用户也可以在终端里
  `claude --resume` 找到名为 `agy-<团队>-<工人>` 的会话接手。
