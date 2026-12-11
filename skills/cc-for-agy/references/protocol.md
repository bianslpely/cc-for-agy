# 协作协议（参照 Antigravity 原生 swarm）

本协议把 Antigravity 内置 swarm 技能（`native_swarm_coordination`）的做法搬到「Antigravity + 无头 Claude Code」上。
对应关系：

| 原生 swarm | 本技能 |
|---|---|
| coordinator（协调者） | Antigravity 自己 |
| worker（各自独立会话的工人） | 具名的 Claude Code 会话（`--name`），会话 ID 记在 roster.json |
| `swarm add` + 公开 brief | `ccb.py run`，任务说明自动以 `@名字 …` 贴到留言板 |
| `post_message` / `read_board` | `ccb.py board post` / `board read` |
| `swarm_wait`（睡着不花钱） | `run` / `send` 作为后台 run_command 前台保活，结束时 Antigravity 发完成通知（等待期间不耗 token） |
| `waiting` 状态的热工人，按 `@名字` 复用 | `ccb.py send --name`，续接原会话 |
| `[checkpoint]` / `[done]` | 汇报里的 `STATUS: checkpoint` / `STATUS: done` |
| 引用 `#seq`，不复制粘贴 | 任务说明里写 `#seq`，加 `--cite 3,5` 让脚本附上原帖 |
| `fork:"member"` | `run --fork-from <工人>`（继承该会话的上下文，开新会话） |
| `workspace:"share"/"branch"` | `run --worktree <名称>`，完成后 `land` |
| 先落地再 `kill` | 先 `land` 再 `cleanup` |
| verifier 只报告、作者修 | `reviewer` 只读审查，意见用 `send` 交给作者 |

## 一、协调者的职责

- **不要把活干两遍。** 已派给 Claude Code 的事，你不要同时自己也做一遍；你负责的是拆分、写说明、
  等待、核实、整合、向用户汇报。快速的只读查看（看目录、读一两个文件）可以自己做。
- **保持响应。** run / send 转入后台后就回复用户「已派给谁、在做什么、大概多久」，再等完成通知；不要让用户干等你，也不要取消命令（取消 = 终止 Claude Code）。
- **核实证据而不是相信结论。** 读 diff、亲自跑验证命令、对照用户的原始要求逐条检查。
- **对工人说清楚何时停止。** 完成标准写成可检查的条件（测试通过、产出文件存在、字数达标），
  满足即停，不要开放式打磨。

## 二、规模：先想清楚要几个工人

- **默认 1 个。** 单个 bug、1～3 个紧密相关的文件、步骤前后依赖、两个人都得读同一段核心代码——都只派 1 个。
- **2～3 个**：只有存在真正独立、互不编辑同一文件的切片时才并行（默认同一项目最多 3 个同时运行，可用 `--max-parallel` 调整）。
  每个切片只有一个负责人；共享的入口文件、配置、公共类型由协调者或指定的一个工人负责。
- **审查者**：重要改动在作者完成后派 1 个 `reviewer`；并行 3 个作者时，审查放到它们全部 land 之后统一做。
- **2 个以上工人属于「团队模式」**：先把下面的团队计划给用户看并得到确认，再派出。

### 团队计划模板（给用户确认用，也写进 implementation_plan.md）

```markdown
## Claude Code 协作计划：<团队名>
| 工人 | 角色/档位 | 负责（只改这些） | 产出 | 完成标准 |
|---|---|---|---|---|
| parser | author / auto | src/parser.py, tests/test_parser.py | 修复 3 个失败用例 | pytest tests/test_parser.py 全绿 |
| docs | author / auto | docs/parser.md | 更新用法说明 | 与新接口一致 |
| review | reviewer / read | 只读 | 审查报告 | 在前两者 land 后执行 |
协作顺序：parser、docs 并行 → 协调者整合并跑全量测试 → review 审查 → 作者按意见返工
隔离方式：同目录、文件不重叠（或 --worktree）
```

## 三、任务说明模板

### 实现者（author）

```markdown
## 目标
<一句话结果 + 原因>
## 负责范围 / 禁止触碰
- 只改：<路径列表>
- 不要动：其它文件；不 commit / push；不安装依赖（缺依赖就 STATUS: blocked 并写出安装命令）
## 要求（逐条原样引用用户的要求，格式、命名、精度等不要改写）
- ...
## 已知信息
- 入口 / 关键函数：<文件:行号>
- 共享接口见 #<seq>
## 验证与完成标准
- 运行：<具体命令>
- 满足：<可检查的条件>。满足即停止并汇报。
```

### 审查者（reviewer）

```markdown
## 审查对象
- 改动文件：<列表>（或：运行 `git diff` 查看未提交改动——这需要 --mode auto，并写明禁止修改任何文件）
- 原始需求：<原样引用>
## 重点
- 是否满足每条需求；边界情况；错误处理；与 <接口/约定> 是否一致
## 输出
- 按 严重 / 一般 / 建议 分级，每条给 文件:行号、问题、理由、修复建议
- 摘要第一句写 verdict: pass 或 verdict: fail
- 不要给风格类的吹毛求疵；没有问题就直说 pass
```

需要机器可读的结论时加 `--schema review`，结果在 `structured.json`。

### 调研者 / 顾问（researcher / advisor）

```markdown
## 问题
<要回答的问题，以及答案会用来做什么决定>
## 背景与材料
- <资料路径；项目外的目录要用 --add-dir 给权限>
## 要求
- 给出 2～4 个备选方案，各自的依据、代价、风险
- 指出你不同意或有疑问的地方，不要附和
- 区分事实（给出处）与推测（标注「（可能）」）
## 输出
- 推荐方案 + 理由；需要用户拍板的问题清单
```

### 头脑风暴的多轮做法

1. `run --role advisor`：给背景和约束，请它提出方案。
2. 你读结果，写下自己的补充、质疑和倾向，存成文件。
3. `send --message-file`：把你的看法发回同一个会话，请它反驳或完善。
4. 2～3 轮后收敛，向用户呈现「双方共识 + 分歧 + 需要用户决定的点」，而不是只转述一方。

## 四、交叉审查循环

```
作者 run（等完成通知）→ 协调者核实（diff + 跑验证）
   → reviewer run（--cite 作者汇报的 #seq，等完成通知）
   → 有问题：send 给作者（附 reviewer 汇报的 #seq）→ 协调者复核
   → 无问题：整合、汇报用户
```

- 审查意见交给原作者修，审查者不动手（避免两个人改同一文件）。
- 每轮修复后至少重跑一次完整验证，不只看被修的那一条。
- 同一问题来回超过 2 轮仍没解决，停下来向用户说明分歧。

## 五、并行与隔离

- **同目录并行**：各工人负责的文件严格不重叠，共享文件只由一人负责；适用于非 git 目录或互不影响的切片。
- **工作树并行**（git 仓库、且 `--cwd` 是仓库根）：`run --worktree <名称>`。Claude Code 会在
  `<仓库>/.claude/worktrees/<名称>` 建独立工作树（分支 `worktree-<名称>`），脚本自动给该目录写 `.gitignore`。
  完成后：
  1. `land --name <工人> --dry-run` 查看将要落地的文件；
  2. `land --name <工人>`：以**未提交修改**应用到项目目录（不做任何 commit）；
  3. 在项目目录核实（`git diff`、跑测试）；多个工人依次 land，每次 land 后都跑一次验证；
  4. `cleanup --name <工人>` 删除工作树和临时分支。
  land 报冲突说明主目录里同一处已被改过：先处理冲突来源，或让该工人基于最新代码重做。
- `--fork-from` 会让新工人在源工人的同一目录（包括它的工作树）里继续工作，只适合只读的分支调查或接力，
  不要让两个写文件的工人共用一个工作树。

## 六、配合原生 /swarm

原生 swarm 只能由用户用 `/swarm` 启动，且很耗额度。若用户已经开了 swarm，又希望 Claude Code 参与：

- 协调者给某个切片添加一个薄的 swarm 工人，名字带 `cc-` 前缀，brief 写：
  「加载 cc-for-agy 技能，用 ccb.py 把本切片派给 Claude Code
  （`--team <swarm 标题的英文短名> --name <你的成员名>`，命令会保活到 Claude Code 结束），核实证据后，
  再在 swarm 留言板发 `@coordinator [done] <摘要> + result.md 路径`。不要自己重做 Claude Code 做过的部分。」
- 这个 swarm 工人负责把 Claude Code 的 `STATUS` 翻译成 swarm 的 `[checkpoint]` / `[done]`，并在需要返工时用 `send`。
- ccb 的并发上限按项目目录统计，swarm 里多个 `cc-` 工人共享这些名额（默认 3 个）。

## 七、记录目录

```
<项目>/.agy-cc/
├── .gitignore                    内容为 *，整个目录不进 git
├── briefs/                       （建议）协调者写的任务说明
└── teams/<团队>/
    ├── board.jsonl               留言板
    ├── roster.json               名册：session_id、cwd、state、runs、total_cost_usd
    └── runs/<yyyymmdd-HHMMSS-工人>/
        ├── prompt.md             实际发给 Claude Code 的内容
        ├── cmd.json              完整命令行（含附加的系统提示）
        ├── events.jsonl          stream-json 原始事件
        ├── progress.log          人能读的进度
        ├── result.md             最终回复
        ├── structured.json       （--schema 时）结构化输出
        ├── meta.json             状态、STATUS、费用、轮数、被拒绝的工具
        ├── land.patch            （land 后）落地的补丁
        └── stderr.log / worker.log
```

费用字段来自 Claude Code 的 `total_cost_usd`，订阅账号下只是估算值。任务结束、用户确认后，
`.agy-cc` 整个目录可以由用户自行删除；脚本本身从不删除运行记录。
