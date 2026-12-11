<p>
  <img src="logo.svg" alt="cc-for-agy 图标" width="64" />
</p>

# cc-for-agy

[English](README.md) | 简体中文

让 [Antigravity](https://antigravity.google/) 直接调度你本机的 Claude Code CLI 干活。

如果你平时同时在用 Antigravity 和 Claude Code，想让一边负责拆任务和验收、另一边负责改代码或审 diff，在两个窗口之间来回复制提示词会很折腾。`cc-for-agy` 就是把两边接起来的插件。Antigravity 写好任务说明，通过一个 Python 脚本以无头模式 `claude -p` 派出工人；每个工人有自己的名字和可续接的会话，干完把汇报发到团队留言板，Antigravity 侧栏里的面板会实时显示它们的进度。

不用装任何 npm 或 pip 依赖。桥接脚本只用 Python 标准库，侧栏面板直接跑在 Antigravity 自带的 sidecar SDK 上。

## 怎么协作

Antigravity 负责跟你沟通、看 diff、跑最终验证，Claude Code 则按团队名和工人名在无头模式下干活。每个工人的会话会保留在本机，需要追问或按审查意见返工时，用 `send` 续接原来的会话就行，不用每次冷启动重讲一遍上下文。

派活说明和汇报都落在团队留言板上，后面的任务可以用 `#编号` 和 `--cite` 直接引用前面的帖子。工人支持四种角色：`author` 实现、`reviewer` 审查、`researcher` 调研、`advisor` 顾问，搭配 `auto`、`edit`、`read`、`full` 四档权限。只读角色默认走 `read`，而 `full` 必须你在对话里明确同意才会用。每次运行最后都会带一行 `STATUS`，值为 `done`、`checkpoint`、`blocked` 或 `failed`，遇到需求不清、要装依赖或高风险操作时会停在 `blocked` 交给你拍板。要在 git 仓库里隔离改动，可以加 `--worktree` 给工人开独立工作树，干完后用 `land` 以未提交修改的形式落回项目目录，从不擅自 commit，最后用 `cleanup` 删掉临时工作树。

侧栏面板默认跟着当前对话切换。里面能看到正在跑的工人、它在调用哪个工具、思考 token 数、完整的时间线、任务说明和最终结果，还有带 `≈` 标记的实时费用估算以及 5 小时额度和重置时间。你也可以直接在面板里停止工人，切换默认思考强度、模型和界面语言，模型列表直接从 Claude Code 读取。

## 面板截图

下面四张图使用虚构示例项目在亮色主题下渲染。面板会跟着 Antigravity 自动切换亮色和暗色。

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/panel-members.png" alt="成员列表视图" />
      <br />
      成员状态、思考 token、实时费用估算与 5 小时额度
    </td>
    <td align="center" width="50%">
      <img src="assets/panel-timeline.png" alt="运行时间线视图" />
      <br />
      单次运行的工具调用时间线与用量统计
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/panel-board.png" alt="团队留言板视图" />
      <br />
      团队留言板与 #编号 引用
    </td>
    <td align="center" width="50%">
      <img src="assets/panel-settings.png" alt="设置视图" />
      <br />
      默认思考强度、模型选择与界面语言
    </td>
  </tr>
</table>

## 环境要求

需要桌面版 [Antigravity](https://antigravity.google/)、本机已安装并登录好的 [Claude Code](https://code.claude.com/docs) CLI、Python 3.8 及以上版本，以及跑面板用的 Node.js。只有用到 `--worktree` 和 `land` 时才需要 Git。

## 安装

直接把仓库 clone 到 Antigravity 的插件目录就行。

Windows PowerShell：

```powershell
git clone https://github.com/bianslpely/cc-for-agy.git "$env:USERPROFILE\.gemini\config\plugins\cc-for-agy"
```

macOS 或 Linux：

```bash
git clone https://github.com/bianslpely/cc-for-agy.git ~/.gemini/config/plugins/cc-for-agy
```

接着在 Antigravity 打开 Customizations 里的 Installed 列表，确认 `cc-for-agy` 已开启；如果没刷出来，重启一次 Antigravity。

装完之后建议顺手跑一次 `doctor`。它会检查 `claude` 路径和登录状态，打印一条本机可直接复用的命令前缀，并把当前 Python 解释器路径记进 `~/.agy-cc/config.json`，省得桌面应用找不到你装在自定义目录里的 Python。

```bash
# macOS / Linux
python3 ~/.gemini/config/plugins/cc-for-agy/skills/cc-for-agy/scripts/ccb.py doctor
```

```powershell
# Windows：如果 python 弹微软商店，换成 py -3 或解释器完整路径
python "$env:USERPROFILE\.gemini\config\plugins\cc-for-agy\skills\cc-for-agy\scripts\ccb.py" doctor
```

以后更新只要在插件目录里跑 `git pull`。如果你之前装过把技能单独放在 `user-custom` 里的早期版本，清理旧副本的步骤见 [CHANGELOG.md](CHANGELOG.md)。

## 怎么用

直接在对话里提 `cc-for-agy` 或 Claude Code 就行。比如让 Antigravity 派一个 Claude Code 工人去修某个解析器 bug 并自己核对 diff 和测试，或者只读交叉审查你未提交的改动，或者拉个顾问就架构方案来回讨论两三轮。

Antigravity 会把任务说明写到 `<项目>/.agy-cc/briefs/`，再在前台保活运行 `ccb.py run` 直到工人结束：

```bash
python3 ".../skills/cc-for-agy/scripts/ccb.py" run --cwd "/path/to/project" --name parser --brief-file "/path/to/project/.agy-cc/briefs/parser-01.md"
```

派活之后对话里会给一个 `[cc-for-agy](sidecar://cc-for-agy/panel/)` 按钮，点开就是侧栏面板。

平时最常用的几种配合方式：

| 玩法 | 过程 |
|---|---|
| 委派实现 | 派 1 个 `author` 改代码，Antigravity 自己审 diff、跑测试。 |
| 交叉审查 | 一边写、另一边只读审，审查意见通过 `send` 发回原作者修。 |
| 第二意见 | 派 `advisor` 唱反调、提备选，在同一会话里来回聊两三轮再汇总。 |
| 并行分片 | 经你确认分工后，2 到 3 个工人改互不重叠的文件或各自开 worktree；单项目默认最多同时跑 3 个，可用 `--max-parallel` 改。 |
| 配合原生 `/swarm` | 让 swarm 里的某个成员通过 `ccb.py` 把切片转交给 Claude Code，再把核实后的结果发回 swarm。 |

## 命令速查

所有子命令都在 `skills/cc-for-agy/scripts/ccb.py` 里，完整参数看 `ccb.py -h` 和 `ccb.py <子命令> -h`。

| 命令 | 作用 |
|---|---|
| `doctor [--ping]` | 检查 `claude`、登录和 git，打印推荐调用并记录 Python 路径 |
| `run --name N --brief-file F` | 给工人 N 开新会话，前台运行到结束再打印汇报 |
| `send --name N --message-file F` | 续接工人 N 的原会话继续追问或返工 |
| `status` / `progress --name N` / `result --name N` | 看名册、实时工具调用进度或完整结果 |
| `board post` / `board read` | 往团队留言板发帖或读帖 |
| `stop --name N` | 停止运行中的工人，原会话仍保留 |
| `land --name N` / `cleanup --name N` | 把工作树改动以未提交修改落到项目，再退役工人 |
| `config` / `models` / `usage` | 改默认模型与思考强度、查可用模型或订阅额度 |

自动探测不够用时可以配这些环境变量：

| 变量 | 用途 |
|---|---|
| `CCB_CLAUDE_EXE` | 指定 `claude` 可执行文件的完整路径 |
| `CCB_PYTHON` | 面板使用的 Python 路径，优先级高于 `doctor` 记录和 `PATH` |
| `CCB_CONFIG` | 自定义配置文件路径，默认是 `~/.agy-cc/config.json` |
| `CCB_SKILL_DIR` | 指定面板查找技能的目录 |
| `CCB_STDOUT_ENCODING` | 修改 `ccb.py` 输出编码，默认 `utf-8` |

## 脱离 Antigravity 单独看面板

调试前端或者想在普通浏览器里打开面板时，可以直接跑 `standalone.mjs`。它仍需要本机存在 Antigravity 的 sidecar SDK，找不到时设置 `SIDECAR_SDK_DIR`。

```bash
# macOS / Linux
cd ~/.gemini/config/plugins/cc-for-agy
node sidecars/panel/standalone.mjs 47800
```

```powershell
# Windows PowerShell
cd "$env:USERPROFILE\.gemini\config\plugins\cc-for-agy"
node .\sidecars\panel\standalone.mjs 47800
```

浏览器打开终端打印的地址就行。调试时可以在网址后拼接 `&theme=dark`、`&tab=board`、`&run=<run-id>`、`&project=<绝对路径>`、`&conversationId=<对话 id>`，或用 `&lang=en`、`&lang=zh-CN` 临时指定界面语言。`lang` 参数只影响当前打开的页面，不会改动已保存的语言设置。离开宿主后，给协调者发消息和在 Antigravity 中打开文件这两项不可用。后端接口见 [sidecars/panel/API.md](sidecars/panel/API.md)。

## 平台与语言现状

目前只在 Windows 11 上完整实测过。macOS 和 Linux 属于实验性支持，代码里已经写了 POSIX 进程组清理、信号转发和常见 `claude` 安装路径查找，但还没在这两个系统上做过端到端实测。

侧栏面板支持简体中文和英文，默认跟随系统语言，也可以随时在设置页切换，切换后立即生效，不用刷新页面。语言设置保存在 `~/.agy-cc/config.json` 里。`ccb.py` 的终端提示目前仍是中文。技能本身支持中英文触发，汇报摘要也能同时识别 `摘要:` 和 `Summary:`。因为附给工人的协作规则是中文写的，如果任务说明或你本机的 Claude Code 设置没有另作要求，工人通常会用中文回复。

## 本地数据与隐私

`cc-for-agy` 自己不连任何外部服务器，所有网络请求都来自本机 `claude` CLI 正常访问 Anthropic。其它文件全部留在本机：

- `<项目>/.agy-cc/` 存放任务说明、留言板、名册和每次运行的日志。脚本会自动往里面写 `.gitignore`，不会混进项目 git，也不会自动删掉历史记录，想清时自己删目录就行。
- `~/.agy-cc/` 存放 `config.json`、`projects.json`，以及 `models.json` 和 `usage.json` 两个缓存。
- `<仓库>/.claude/worktrees/` 仅在使用 `--worktree` 时由 Claude Code 创建，已被 git 忽略。
- 工人运行中，面板会以只读方式读 `~/.claude/projects/*/*.jsonl`，按公开单价估算当前花费并标上 `≈`；运行结束后自动换成 Claude Code 结算的最终数字。
- 查额度时会在本机跑一次 `claude -p /usage`。

## 相关项目

- [yuting0624/antigravity-for-claude-code](https://github.com/yuting0624/antigravity-for-claude-code)：方向正好相反，在 Claude Code 里把 Antigravity CLI 当子代理调用。
- [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server)：MCP 服务器，里面的 `clink` 可以让不同 AI CLI 互相派活。
- [steipete/claude-code-mcp](https://github.com/steipete/claude-code-mcp)：把 Claude Code 包成 MCP 服务，现已归档。
- [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad)：基于 tmux 和 git worktree 的多代理终端管理器。
- [yuhuan-dev/antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor)：Antigravity 侧栏的 token、上下文与额度监控面板。

## 声明

这是个人维护的社区项目，跟 Anthropic 和 Google 都没有官方关系。Claude、Claude Code 和 Antigravity 分别是各自公司的商标。使用订阅账号跑无头模式 `claude -p` 前，请自行确认符合对应的服务条款。

## 本地开发

如果你不在插件目录里直接改，而是另有一份源码目录，可以用 `dev/sync.py` 同步：

```bash
python dev/sync.py diff    # 只对比差异
python dev/sync.py push    # 源码同步到安装目录
python dev/sync.py pull    # 安装目录拉回源码
```

`push` 和 `pull` 默认不删目标里多出来的文件，需要删时加 `--delete`，想先看清单就加 `--dry-run`。插件目录不在默认位置时，用 `AGY_PLUGINS_DIR` 指定。面板前端改完刷新页面即生效，改了 `main.mjs` 后 Antigravity 会自动重启面板。版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE)
