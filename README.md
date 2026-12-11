<p>
  <img src="logo.svg" alt="cc-for-agy logo" width="64" />
</p>

# cc-for-agy

English | [简体中文](README.zh-CN.md)

Use your local Claude Code CLI as a set of workers managed by [Antigravity](https://antigravity.google/).

If you already run both Antigravity and Claude Code on the same machine, you end up copy-pasting prompts back and forth whenever you want one tool to plan and verify while the other writes code or reviews a diff. This plugin wires the two together. Antigravity breaks down the work, writes a task brief, and invokes `claude -p` through a small Python bridge. Each worker keeps its own name and resumable Claude Code session, posts reports to a shared team board, and shows up live in an Antigravity sidebar panel.

There are no external npm or pip packages to install. The bridge script uses only the Python standard library, and the panel runs on Antigravity's built-in sidecar SDK.

## How it works

Antigravity stays in charge of talking to you, inspecting diffs, and running final checks. Claude Code runs headless as named workers grouped under a team name. Because each worker keeps its Claude Code session on disk, follow-up questions or review fixes go back to the same session with `send` instead of starting from scratch.

Briefs and reports land on a per-team message board where earlier entries can be cited as `#seq` and attached with `--cite`. Workers take one of four roles, `author`, `reviewer`, `researcher`, or `advisor`, paired with four permission modes: `auto`, `edit`, `read`, and `full`. Read-only roles default to `read`, while `full` requires your explicit approval in chat. Every run finishes with a `STATUS` line set to `done`, `checkpoint`, `blocked`, or `failed`, so anything ambiguous or risky stops and comes back to you as `blocked`. When you want isolation inside a git repo, `--worktree` puts a worker in its own worktree, `land` brings its changes back as uncommitted edits without creating a commit, and `cleanup` removes the temporary worktree.

Inside Antigravity, the sidebar panel follows whichever conversation you have open. It displays active workers, the tool each one is calling right now, thinking token counts, full run timelines, briefs and final reports, live cost estimates marked with `≈`, and your 5-hour quota window with its reset time. From the same panel you can stop a running worker, change the default model and reasoning effort, or switch the interface language.

## Screenshots

Sample views rendered with synthetic project data in the light theme. The panel switches between light and dark along with Antigravity.

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/en/panel-members.png" alt="Sidebar panel members view" />
      <br />
      Members, live thinking tokens, cost estimate, and quota
    </td>
    <td align="center" width="50%">
      <img src="assets/en/panel-timeline.png" alt="Sidebar panel run timeline view" />
      <br />
      Per-run tool timeline and token breakdown
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="assets/en/panel-board.png" alt="Sidebar panel message board view" />
      <br />
      Team message board with #seq citations
    </td>
    <td align="center" width="50%">
      <img src="assets/en/panel-settings.png" alt="Sidebar panel settings view" />
      <br />
      Default effort, model picker, and interface language
    </td>
  </tr>
</table>

## Requirements

You need the [Antigravity](https://antigravity.google/) desktop app, a logged-in [Claude Code](https://code.claude.com/docs) CLI that responds to `claude` in a terminal, Python 3.8 or newer, and Node.js for the sidebar panel. Git is only required if you use `--worktree` and `land`.

## Install

Clone this repository straight into Antigravity's plugins folder.

On Windows PowerShell:

```powershell
git clone https://github.com/bianslpely/cc-for-agy.git "$env:USERPROFILE\.gemini\config\plugins\cc-for-agy"
```

On macOS or Linux:

```bash
git clone https://github.com/bianslpely/cc-for-agy.git ~/.gemini/config/plugins/cc-for-agy
```

Open Customizations in Antigravity, go to Installed, and make sure `cc-for-agy` is enabled. Restart Antigravity if it does not show up right away.

Running `doctor` once after cloning is optional, though it prevents path headaches later. It checks your `claude` binary, prints the exact command prefix for your machine, and writes your Python interpreter path into `~/.agy-cc/config.json` so the panel can locate Python even when GUI apps do not inherit your shell `PATH`.

```bash
# macOS / Linux
python3 ~/.gemini/config/plugins/cc-for-agy/skills/cc-for-agy/scripts/ccb.py doctor
```

```powershell
# Windows: use py -3 or a full interpreter path if python hits the Microsoft Store stub
python "$env:USERPROFILE\.gemini\config\plugins\cc-for-agy\skills\cc-for-agy\scripts\ccb.py" doctor
```

To update later, run `git pull` inside the plugin directory. If you installed an earlier pre-release that placed the skill under `user-custom`, see [CHANGELOG.md](CHANGELOG.md) for the cleanup step.

## Using it

Mention `cc-for-agy` or Claude Code in chat. For instance, tell Antigravity to hand a bug fix to a Claude Code worker and verify the diff itself, ask for a read-only cross-review of your uncommitted edits, or pull in a Claude Code advisor to debate an architecture choice over a couple of rounds.

Antigravity writes a brief under `<project>/.agy-cc/briefs/` and keeps `ccb.py run` in the foreground until Claude Code exits:

```bash
python3 ".../skills/cc-for-agy/scripts/ccb.py" run --cwd "/path/to/project" --name parser --brief-file "/path/to/project/.agy-cc/briefs/parser-01.md"
```

While the worker runs, Antigravity gives you a `[cc-for-agy](sidecar://cc-for-agy/panel/)` link to open the sidebar panel.

Common ways to pair the two:

| Workflow | How it runs |
|---|---|
| Delegate | One `author` worker makes the edit; Antigravity inspects the diff and runs verification itself. |
| Cross-review | One side writes, the other reviews read-only; issues go back to the original author via `send`. |
| Second opinion | An `advisor` proposes alternatives and pushes back over two or three rounds in the same session. |
| Parallel slices | Two or three workers edit non-overlapping files or separate git worktrees after you confirm the split. The default cap is 3 concurrent workers per project and can be adjusted with `--max-parallel`. |
| Native `/swarm` | A swarm worker delegates its slice through `ccb.py` and posts the verified summary back to the swarm. |

## CLI reference

All subcommands live in `skills/cc-for-agy/scripts/ccb.py`. Run `ccb.py -h` or `ccb.py <command> -h` for every option.

| Command | What it does |
|---|---|
| `doctor [--ping]` | Check `claude`, login status, and git; print a reusable command prefix and save the Python path |
| `run --name N --brief-file F` | Start a new worker session in the foreground and print its report on exit |
| `send --name N --message-file F` | Continue worker N in its existing session |
| `status` / `progress --name N` / `result --name N` | Check team roster, live tool calls, or full result text |
| `board post` / `board read` | Write to or read from the team message board |
| `stop --name N` | Stop a running worker while keeping its session resumable |
| `land --name N` / `cleanup --name N` | Apply worktree changes as uncommitted edits, then retire the worker |
| `config` / `models` / `usage` | Set default model or effort, list available models, or check subscription quota |

Environment variables when auto-detection is not enough:

| Variable | Purpose |
|---|---|
| `CCB_CLAUDE_EXE` | Full path to the `claude` binary |
| `CCB_PYTHON` | Python interpreter for the panel; overrides the path saved by `doctor` and `PATH` lookup |
| `CCB_CONFIG` | Custom config file path instead of `~/.agy-cc/config.json` |
| `CCB_SKILL_DIR` | Custom skill directory for the panel |
| `CCB_STDOUT_ENCODING` | Console encoding for `ccb.py` output instead of `utf-8` |

## Standalone panel

If you want to debug the UI or view the panel in a regular browser outside Antigravity, start `standalone.mjs`. It still needs Antigravity's sidecar SDK on disk; set `SIDECAR_SDK_DIR` if it cannot find it.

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

Open the URL printed in the terminal. You can append `&theme=dark`, `&tab=board`, `&run=<run-id>`, `&project=<absolute path>`, `&conversationId=<id>`, or `&lang=en` and `&lang=zh-CN` while testing. The `lang` parameter only affects the page you open and leaves the saved language setting alone. Host-only actions like sending a message to the coordinator or opening a file in Antigravity are unavailable outside the app. The HTTP endpoints are documented in [sidecars/panel/API.md](sidecars/panel/API.md).

## Platforms and language

This plugin has been tested on Windows 11. macOS and Linux support is experimental: the code includes POSIX handling for process groups, signals, and common `claude` install locations, though it has not been tested end to end on either system yet.

The sidebar panel speaks English and Simplified Chinese. It follows your system language by default, and you can switch it at any time under Settings, where the change applies right away without a reload. The choice is saved in `~/.agy-cc/config.json`. `ccb.py` terminal output is still in Chinese. The skill activates on both English and Chinese prompts, and worker reports recognize both `Summary:` and `摘要:`. Because the appended collaboration rules are written in Chinese, workers may answer in Chinese unless your brief or local Claude Code settings ask for English.

## Local files and privacy

`cc-for-agy` sends nothing over the network on its own. All API traffic comes directly from your local `claude` CLI talking to Anthropic as usual. Everything else stays on your machine:

- `<project>/.agy-cc/` stores briefs, the message board, roster state, and per-run logs. It writes its own `.gitignore` so none of it enters your repo, and `cc-for-agy` never deletes run records automatically.
- `~/.agy-cc/` stores `config.json`, `projects.json`, and caches for `models.json` and `usage.json`.
- `<repo>/.claude/worktrees/` is created by Claude Code when you use `--worktree` and ignored by git.
- To show live cost estimates during an active run, the panel reads `~/.claude/projects/*/*.jsonl` in read-only mode and prices tokens against public list rates. Those estimates are marked `≈` and replaced with Claude Code's reported cost once the run ends.
- Quota checks run `claude -p /usage` locally.

## Related projects

- [yuting0624/antigravity-for-claude-code](https://github.com/yuting0624/antigravity-for-claude-code): goes the opposite way, letting Claude Code call the Antigravity CLI as a sub-agent.
- [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server): an MCP server whose `clink` tool bridges different AI CLIs.
- [steipete/claude-code-mcp](https://github.com/steipete/claude-code-mcp): wraps Claude Code as an MCP server, now archived.
- [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad): terminal UI for managing multiple coding agents with tmux and git worktrees.
- [yuhuan-dev/antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor): Antigravity sidebar monitor for token usage, context windows, and quotas.

## Affiliation and terms

This is an independent community project with no affiliation to Anthropic or Google. Claude, Claude Code, and Antigravity are trademarks of their respective owners. If you automate `claude -p` under a subscription account, check that your usage fits the applicable terms of service.

## Developing outside the plugin folder

If you edit a separate checkout instead of working inside `~/.gemini/config/plugins/cc-for-agy`, `dev/sync.py` syncs the plugin files across:

```bash
python dev/sync.py diff    # compare only
python dev/sync.py push    # checkout to installed plugin
python dev/sync.py pull    # installed plugin to checkout
```

Neither `push` nor `pull` deletes files unless you pass `--delete`, and `--dry-run` previews changes first. Set `AGY_PLUGINS_DIR` if your plugins live elsewhere. Front-end edits take effect when you reload the panel; edits to `main.mjs` trigger an automatic sidecar restart. Release history is in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
