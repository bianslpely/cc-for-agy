# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.3.0] - 2026-12-11

### Added

- The sidebar panel is now available in English and Simplified Chinese. It follows the system language by default: Chinese when `navigator.language` starts with `zh`, English otherwise.
- Settings has a new Language option with three choices: Follow system, 简体中文 and English. A change applies at once without reloading the panel and is saved as `lang` in `~/.agy-cc/config.json`, so it survives panel restarts even though the panel port changes each time.
- `POST /api/config` accepts `lang` (`auto`, `zh-CN`, `zh` or `en`); `auto` or an empty value removes the field. `GET /api/info` and `GET /api/config` also return `langs`.
- `?lang=en` / `?lang=zh-CN` overrides the language for one page without touching the saved setting, which is handy for debugging and screenshots.
- English screenshots under `assets/en/` for the English README.

### Changed

- All components move to version 1.3.0.
- The panel's "reset to defaults" and `ccb.py config --reset` still reset only `effort` and `model`; `lang` and `python` are kept.
- `ccb.py` terminal output is still in Chinese.

## [1.2.0] - 2026-12-11

First public release. All components (plugin, skill script `ccb.py`, sidebar panel) now share one version number, 1.2.0.

### Changed

- **Single-plugin repository.** The repository root is now a complete Antigravity plugin (`plugin.json`, `skills/cc-for-agy/`, `sidecars/panel/`). Installing is a single `git clone` into `~/.gemini/config/plugins/cc-for-agy`; updating is `git pull`.
- **Skill renamed** from `claude-code-collab` to `cc-for-agy`. The panel still finds the skill under the old name and at the old `user-custom` location, so earlier installs keep working until you remove them.
  - *Migration:* pre-release versions installed the skill separately in `~/.gemini/config/plugins/user-custom/skills/claude-code-collab`. Once the new plugin works, delete that folder by hand so Antigravity does not load two copies of the skill (`dev/sync.py` reminds you but never deletes it).
- The internal skill script version (`ccb.py` 1.4.0 during pre-release development) was reset to 1.2.0 to match the plugin.
- The collaboration protocol appended to each worker's system prompt is now generic: anything that needs the user's decision (unclear requirements, installing dependencies, deleting or overwriting files, out-of-scope changes, git commit / push) ends the run with `STATUS: blocked`, and workers leave project log / memory files alone unless the brief asks otherwise.
- Documentation no longer contains machine-specific paths. `SKILL.md` explains how to derive the absolute path of `ccb.py` from the skill directory and how to pick a Python interpreter on each platform.
- All text files use UTF-8 and LF line endings (`.gitattributes`: `* text=auto eol=lf`).
- `dev/sync.py` (formerly `scripts/sync.py`) syncs the repository root with one installed plugin directory, and only warns (never deletes) when the old `user-custom/skills/claude-code-collab` copy is still present.

### Added

- `ccb.py doctor` prints a ready-to-copy invocation (current interpreter + absolute path of `ccb.py`) and records the interpreter in `~/.agy-cc/config.json` (`python` field). The panel uses it to locate Python without a restart.
- macOS / Linux: `ccb.py` also looks for `claude` in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.npm-global/bin`, which are often missing from the PATH of GUI apps.
- macOS / Linux: on SIGTERM / SIGHUP / SIGINT, the foreground `run` / `send` command kills the Claude Code process group and records the run as stopped, so no orphaned workers are left behind.
- Worker reports may use either `摘要:` or `Summary:` for the summary line.
- The panel reads its version from `plugin.json`.
- English `README.md`, Simplified Chinese `README.zh-CN.md`, MIT `LICENSE` and this changelog.

### Fixed

- `ccb.py config --reset` and the panel's "reset to defaults" only reset `effort` and `model`; other fields such as `python` are kept.

## Pre-release history

Before the public release, the skill (`claude-code-collab`, `ccb.py` 1.0.0 – 1.4.0) and the panel (1.0.0 – 1.2.0) were developed and versioned separately. Highlights:

- Headless bridge `ccb.py` (Python standard library only): named workers with resumable sessions, a team message board with `#seq` citations, author / reviewer / researcher / advisor roles, permission modes (`auto`, `edit`, `read`, `full`), git worktree isolation with `land` as uncommitted changes, structured review output.
- `run` / `send` stay in the foreground until Claude Code finishes, because Antigravity kills the whole process tree when a command ends.
- Default reasoning effort and model are configurable (`ccb.py config`) and shared with the panel.
- No timeout: workers run until they finish; use `ccb.py stop` or the panel's stop button to end one early.
- Sidebar panel: members, message board, run timeline (thinking, tool calls and results), briefs and results, settings; follows the current Antigravity conversation; model list read from Claude Code (`ccb.py models`); 5-hour quota and reset time (`ccb.py usage`); live cost estimate while a run is in progress (marked with `≈`); front-end updates applied without reopening the panel.
- Cost accounting: each run records its own cost (`cost_usd`) separately from the session total (`session_cost_usd`); older records are converted in chronological order.
- Robustness fixes in the panel: HTML escaping, UNC paths, very large event lines, re-entrant refresh loops.
