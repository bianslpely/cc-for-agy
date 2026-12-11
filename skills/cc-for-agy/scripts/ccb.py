#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ccb.py — Antigravity ⇄ Claude Code 无头协作桥（基于 `claude -p`）

Antigravity 担任协调者（coordinator），Claude Code 以「具名工人」身份无头运行。
run / send 默认前台保活：命令一直运行到 Claude Code 结束再打印结果（Antigravity 的 run_command
结束时会杀掉它启动的整个进程树，后台进程活不下来）；--detach 只用于普通终端。
每个工人保留自己的会话，可用 send 继续追问；派活与汇报都记在留言板 board.jsonl。

记录目录：<项目根>/.agy-cc/（自动写入内容为 * 的 .gitignore，不影响项目 git）
  teams/<team>/board.jsonl     留言板（seq 递增，可用 #seq 引用）
  teams/<team>/roster.json     工人名册（会话 ID、状态、累计费用）
  teams/<team>/runs/<run-id>/  每次调用：prompt.md、cmd.json、events.jsonl、
                               progress.log、result.md、meta.json、stderr.log

只依赖 Python 标准库。子命令一览：ccb.py -h；单个子命令：ccb.py <cmd> -h
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

VERSION = "1.3.0"
IS_WIN = os.name == "nt"
NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
TEAM_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
RESERVED = {"coordinator", "all"}
RUNNING_STATES = {"starting", "running"}
DEFAULT_TEAM = "main"
DEFAULT_MAX_PARALLEL = 3
# 没有超时保护：工人一直运行到自己结束；要中途结束用 stop（或面板上的停止按钮）。
EFFORTS = ["low", "medium", "high", "xhigh", "max"]
# 用户级默认值（可视化面板和 `ccb.py config` 都改这个文件）；命令行参数优先于它
BUILTIN_DEFAULTS = {"effort": "high", "model": None}
USER_CONFIG = Path(os.environ.get("CCB_CONFIG") or (Path.home() / ".agy-cc" / "config.json"))
PROJECTS_FILE = Path(os.environ.get("CCB_PROJECTS") or (Path.home() / ".agy-cc" / "projects.json"))

# 权限档位 → claude 参数
MODES = {
    "auto": {"perm": ["--permission-mode", "auto"]},
    "edit": {"perm": ["--permission-mode", "acceptEdits"]},
    "read": {
        "perm": ["--permission-mode", "dontAsk"],
        "tools": ["Read", "Grep", "Glob", "WebSearch", "WebFetch"],
        "allow": ["WebSearch", "WebFetch"],
    },
    "full": {"perm": ["--dangerously-skip-permissions"]},
}
ROLE_DEFAULT_MODE = {"author": "auto", "reviewer": "read", "researcher": "read", "advisor": "read"}
ROLE_DESC = {
    "author": "实现者：在自己的负责范围内完成修改并自测",
    "reviewer": "审查者：不修改任何文件；按 严重/一般/建议 分级列出问题，每条给出 文件:行号、理由和修复建议；"
                "摘要第一句写 verdict: pass 或 verdict: fail",
    "researcher": "调研者：检索和阅读资料，给出出处与证据，区分事实与推测（推测标注「（可能）」）",
    "advisor": "顾问：给出独立判断和备选方案，主动指出风险与反对意见，不要简单附和协调者",
}
ALWAYS_DENY = ["AskUserQuestion", "EnterPlanMode"]

PROTOCOL = """\
# 协作模式：你是 Antigravity 调度的无头 Claude Code 工人

- 你的名字：{name}；团队：{team}；角色：{role}（{role_desc}）；权限档位：{mode}。
- 你由 Antigravity（协调者，coordinator）通过 `claude -p` 无头调用，运行期间没有人能实时回答你：不要提问，不要等待确认，不要进入计划模式。
- 需要用户拍板的高风险或不确定操作（需求不清、安装依赖、删除或覆盖文件、超出任务范围的改动、git commit / push / 改写历史），一律不要自行决定：停在安全的位置，在汇报里写 `STATUS: blocked`，列出需要决定的问题和你建议的做法。
- 严格遵守任务说明里的「负责范围 / 禁止触碰」，不改范围外的文件。
- 除非任务说明明确要求，不要修改项目的日志文件或记忆文件（例如 memory 目录、工作日志），它们由协调者维护。
- 说「完成 / 通过」之前必须实际运行验证并引用关键输出；无法验证就如实写明原因。
- 任务说明里形如 #12 的编号指留言板帖子，被引用的帖子已附在任务说明末尾。
- 最后一条回复必须以下面的汇报收尾（`STATUS:` 这一行保留英文关键字，脚本靠它解析）：

## 汇报
STATUS: done | checkpoint | blocked | failed
摘要：一两句话说明结果
改动文件：逐条列出路径（没有写「无」）
验证：运行的命令与关键结果（没有写「未验证」及原因）
未决问题：需要协调者决定的事项（没有写「无」）
"""

REVIEW_SCHEMA = {
    "type": "object",
    "properties": {
        "verdict": {"type": "string", "enum": ["pass", "fail"]},
        "summary": {"type": "string"},
        "issues": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "severity": {"type": "string", "enum": ["critical", "major", "minor"]},
                    "file": {"type": "string"},
                    "line": {"type": "string"},
                    "problem": {"type": "string"},
                    "fix": {"type": "string"},
                },
                "required": ["severity", "problem"],
            },
        },
    },
    "required": ["verdict", "summary", "issues"],
}

# 从另一个 Claude Code 会话里启动时，要去掉宿主注入的会话变量，否则子进程会被当成嵌套会话
HOST_ENV_KEEP = {
    "CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "CLAUDE_CODE_OAUTH_TOKEN",
}


# ───────────────────────────── 通用工具 ─────────────────────────────

def setup_stdio() -> None:
    enc = os.environ.get("CCB_STDOUT_ENCODING", "utf-8")
    for s in (sys.stdout, sys.stderr):
        try:
            if s is not None:
                s.reconfigure(encoding=enc, errors="replace")
        except Exception:
            pass


def die(msg: str, code: int = 1) -> None:
    print(f"[ccb] 错误：{msg}", file=sys.stderr)
    sys.exit(code)


def now_iso() -> str:
    return dt.datetime.now().isoformat(timespec="seconds")


def hms(ts: float | None = None) -> str:
    return dt.datetime.fromtimestamp(ts or time.time()).strftime("%H:%M:%S")


def fmt_dur(sec: float | None) -> str:
    if sec is None:
        return "-"
    sec = int(sec)
    if sec < 60:
        return f"{sec}s"
    if sec < 3600:
        return f"{sec // 60}m{sec % 60:02d}s"
    return f"{sec // 3600}h{sec % 3600 // 60:02d}m"


def one_line(text: str, n: int = 160) -> str:
    t = re.sub(r"\s+", " ", str(text or "")).strip()
    return t if len(t) <= n else t[: n - 1] + "…"


def read_json(path: Path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return default


def load_defaults() -> dict:
    """内置默认值 + 用户配置文件（~/.agy-cc/config.json）里合法的项。"""
    d = dict(BUILTIN_DEFAULTS)
    cfg = read_json(USER_CONFIG, {}) or {}
    if not isinstance(cfg, dict):
        return d
    if cfg.get("effort") in EFFORTS:
        d["effort"] = cfg["effort"]
    if "model" in cfg and (cfg["model"] is None or isinstance(cfg["model"], str)):
        d["model"] = cfg["model"] or None
    return d


def write_json(path: Path, obj) -> None:
    path = Path(path)
    tmp = path.with_name(path.name + f".tmp{os.getpid()}")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
    for i in range(20):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:  # Windows 上目标文件正被读取时偶尔失败
            time.sleep(0.05 * (i + 1))
    os.replace(tmp, path)


def register_project(root: Path) -> None:
    """把项目记进 ~/.agy-cc/projects.json（最近使用在前），供可视化面板列出项目；失败不影响派活。"""
    try:
        PROJECTS_FILE.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(PROJECTS_FILE.with_name(PROJECTS_FILE.name + ".lock"), timeout=5):
            data = read_json(PROJECTS_FILE, {}) or {}
            items = [p for p in (data.get("projects") or [])
                     if isinstance(p, dict) and p.get("path") and os.path.normcase(p["path"]) != os.path.normcase(str(root))]
            items.insert(0, {"path": str(root), "last_used": now_iso()})
            write_json(PROJECTS_FILE, {"projects": items[:30]})
    except Exception:
        pass


class FileLock:
    def __init__(self, path: Path, timeout: float = 20.0):
        self.path = str(path)
        self.timeout = timeout

    def __enter__(self):
        deadline = time.time() + self.timeout
        while True:
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(fd, str(os.getpid()).encode())
                os.close(fd)
                return self
            except FileExistsError:
                try:
                    if time.time() - os.path.getmtime(self.path) > 60:
                        os.remove(self.path)
                        continue
                except FileNotFoundError:
                    continue
                if time.time() > deadline:
                    raise TimeoutError(f"锁被占用：{self.path}")
                time.sleep(0.05)

    def __exit__(self, *exc):
        try:
            os.remove(self.path)
        except FileNotFoundError:
            pass


def pid_alive(pid) -> bool:
    if not pid:
        return False
    if IS_WIN:
        import ctypes
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        ok = k32.GetExitCodeProcess(h, ctypes.byref(code))
        k32.CloseHandle(h)
        return bool(ok) and code.value == 259  # STILL_ACTIVE
    try:
        os.kill(int(pid), 0)
        return True
    except OSError:
        return False


def kill_tree(pid) -> None:
    if not pid:
        return
    if IS_WIN:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    else:
        import signal
        try:
            os.killpg(int(pid), signal.SIGTERM)
        except OSError:
            try:
                os.kill(int(pid), signal.SIGTERM)
            except OSError:
                pass


def find_claude() -> str | None:
    cands: list[Path] = []
    if os.environ.get("CCB_CLAUDE_EXE"):
        cands.append(Path(os.environ["CCB_CLAUDE_EXE"]))
    if IS_WIN:
        if os.environ.get("APPDATA"):
            cands.append(Path(os.environ["APPDATA"]) / "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe")
        cands.append(Path.home() / ".local/bin/claude.exe")
    w = shutil.which("claude")
    if w:
        p = Path(w)
        if IS_WIN and p.suffix.lower() != ".exe":
            # npm 的 claude.cmd 会经过 cmd.exe 解析参数，中文/引号/特殊字符容易出错，改用它指向的 exe
            cands.append(p.parent / "node_modules/@anthropic-ai/claude-code/bin/claude.exe")
        else:
            cands.append(p)
    if not IS_WIN:
        # 从图形界面启动的宿主（例如 macOS 上的 Antigravity）继承的 PATH 往往不含这些常见安装位置
        home = Path.home()
        cands += [home / ".local/bin/claude", Path("/opt/homebrew/bin/claude"),
                  Path("/usr/local/bin/claude"), home / ".npm-global/bin/claude"]
    for c in cands:
        if c.is_file() and (IS_WIN or os.access(c, os.X_OK)):
            return str(c)
    return None


def child_env() -> dict:
    env = dict(os.environ)
    if env.get("CLAUDECODE"):
        for k in list(env):
            if k in ("CLAUDECODE", "CLAUDE_PID", "CLAUDE_PREVIEW_CLASSIFIER_FLOOR") or (
                k.startswith(("CLAUDE_CODE_", "CLAUDE_AGENT_SDK_")) and k not in HOST_ENV_KEEP
            ):
                env.pop(k, None)
    return env


def git(cwd, *args, check=True) -> str:
    p = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, encoding="utf-8", errors="replace")
    if check and p.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} 失败：{p.stderr.strip() or p.stdout.strip()}")
    return p.stdout.strip()


# ───────────────────────────── 目录、名册、留言板 ─────────────────────────────

def project_root(a) -> Path:
    root = Path(a.cwd or os.getcwd()).expanduser().resolve()
    if not root.is_dir():
        die(f"项目目录不存在：{root}")
    return root


def agy_dir(root: Path, create: bool = True) -> Path:
    d = root / ".agy-cc"
    if create:
        d.mkdir(parents=True, exist_ok=True)
        gi = d / ".gitignore"
        if not gi.exists():
            gi.write_text("*\n", encoding="utf-8")
    return d


def team_dir(root: Path, team: str, create: bool = True) -> Path:
    if not TEAM_RE.match(team or ""):
        die(f"团队名不合法：{team!r}（小写字母/数字/-/_，最长 48 位）")
    d = agy_dir(root, create) / "teams" / team
    if create:
        (d / "runs").mkdir(parents=True, exist_ok=True)
    return d


def check_name(name: str) -> None:
    if not NAME_RE.match(name or "") or name in RESERVED:
        die(f"工人名不合法：{name!r}（小写字母开头，可含数字/-/_，最长 32 位；coordinator、all 为保留名）")


def roster_load(tdir: Path) -> dict:
    r = read_json(tdir / "roster.json", None) or {}
    r.setdefault("team", tdir.name)
    r.setdefault("workers", {})
    return r


def roster_update(tdir: Path, name: str, **fields) -> dict:
    with FileLock(tdir / ".lock"):
        r = roster_load(tdir)
        w = r["workers"].setdefault(name, {"created_at": now_iso(), "runs": [], "total_cost_usd": 0.0})
        add_cost = fields.pop("add_cost", None)
        add_run = fields.pop("add_run", None)
        if add_cost:
            w["total_cost_usd"] = round(float(w.get("total_cost_usd", 0)) + float(add_cost), 6)
        if add_run and add_run not in w["runs"]:
            w["runs"].append(add_run)
        w.update({k: v for k, v in fields.items() if v is not None})
        w["updated_at"] = now_iso()
        write_json(tdir / "roster.json", r)
        return w


def board_load(tdir: Path) -> list[dict]:
    out = []
    try:
        with open(tdir / "board.jsonl", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except json.JSONDecodeError:
                        pass
    except FileNotFoundError:
        pass
    return out


def board_post(tdir: Path, agent: str, text: str) -> int:
    with FileLock(tdir / ".lock"):
        posts = board_load(tdir)
        seq = (posts[-1]["seq"] + 1) if posts else 1
        with open(tdir / "board.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps({"seq": seq, "agent": agent, "text": text, "time": now_iso()}, ensure_ascii=False) + "\n")
    return seq


def fmt_post(p: dict, max_chars: int | None = None) -> str:
    text = p.get("text", "")
    if max_chars and len(text) > max_chars:
        text = text[:max_chars] + f"…（截断，共 {len(p.get('text', ''))} 字）"
    return f"#{p['seq']} [{p.get('agent')}] {p.get('time', '')}\n{text}"


# ───────────────────────────── 运行状态 ─────────────────────────────

def run_state(rdir: Path, meta: dict | None = None) -> str:
    meta = meta if meta is not None else read_json(rdir / "meta.json", {}) or {}
    st = meta.get("state", "unknown")
    if st not in RUNNING_STATES:
        return st
    pid = meta.get("worker_pid")
    age = time.time() - float(meta.get("created_ts", time.time()))
    dead = (pid and not pid_alive(pid)) or (not pid and age > 90)
    if not dead:
        return st
    time.sleep(1.0)  # 让刚结束的后台进程写完 meta
    meta = read_json(rdir / "meta.json", {}) or {}
    st = meta.get("state", "unknown")
    if st in RUNNING_STATES:
        resumable = "会话已建立，可用 send 续接" if meta.get("session_id") else "会话尚未建立，需要重新 run"
        meta.update(state="crashed", ended_at=now_iso(),
                    error=meta.get("error") or f"进程被终止（命令被取消、Antigravity 重启或用了 --detach）；{resumable}")
        write_json(rdir / "meta.json", meta)
        tdir = rdir.parent.parent
        try:
            roster_update(tdir, meta.get("name", "?"), state="failed", last_report="crashed")
            board_post(tdir, meta.get("name", "?"), f"@coordinator [crashed] {meta['error']}（run {meta.get('run_id')}）")
        except Exception:
            pass
        st = "crashed"
    return st


def find_run(root: Path, run_id: str) -> Path:
    base = agy_dir(root, create=False) / "teams"
    for t in base.glob("*"):
        rd = t / "runs" / run_id
        if rd.is_dir():
            return rd
    die(f"找不到运行记录：{run_id}")


def last_run_dir(root: Path, team: str, name: str) -> Path:
    tdir = team_dir(root, team, create=False)
    w = roster_load(tdir)["workers"].get(name)
    if not w or not w.get("last_run"):
        die(f"团队 {team} 中没有工人 {name} 的运行记录（ccb.py status --team {team} 查看名册）")
    return tdir / "runs" / w["last_run"]


def count_running(root: Path) -> list[str]:
    out = []
    base = agy_dir(root, create=False) / "teams"
    for t in base.glob("*"):
        r = roster_load(t)
        for name, w in r["workers"].items():
            if w.get("state") in RUNNING_STATES and w.get("last_run"):
                if run_state(t / "runs" / w["last_run"]) in RUNNING_STATES:
                    out.append(f"{t.name}/{name}")
    return out


def progress_tail(rdir: Path, n: int = 5) -> list[str]:
    try:
        lines = (rdir / "progress.log").read_text(encoding="utf-8", errors="replace").splitlines()
    except FileNotFoundError:
        return []
    return lines[-n:]


# ───────────────────────────── 启动一次调用 ─────────────────────────────

def build_argv(exe: str, o: dict, protocol_text: str) -> list[str]:
    m = MODES[o["mode"]]
    argv = [exe, "-p", "--output-format", "stream-json", "--verbose", "--permission-prompts", "none"]
    argv += m["perm"]
    if m.get("tools"):
        argv += ["--tools", ",".join(m["tools"])]
    allow = list(m.get("allow", [])) + list(o.get("allow") or [])
    if allow:
        argv += ["--allowedTools", ",".join(allow)]
    argv += ["--disallowedTools", ",".join(ALWAYS_DENY + list(o.get("deny") or []))]
    if not o.get("mcp"):
        argv += ["--strict-mcp-config"]
    if o.get("model"):
        argv += ["--model", o["model"]]
    if o.get("fallback_model"):
        argv += ["--fallback-model", o["fallback_model"]]
    if o.get("effort"):
        argv += ["--effort", o["effort"]]
    if o.get("budget"):
        argv += ["--max-budget-usd", str(o["budget"])]
    if o.get("schema_json"):
        argv += ["--json-schema", o["schema_json"]]
    if o.get("resume_sid"):
        argv += ["--resume", o["resume_sid"]]
        if o.get("fork"):
            argv += ["--fork-session"]
    if o.get("worktree"):
        argv += ["--worktree", o["worktree"]]
    argv += ["--name", f"agy-{o['team']}-{o['name']}"]
    argv += ["--append-system-prompt", protocol_text]
    if o.get("add_dirs"):  # 可变参数放最后，避免吞掉后面的选项
        argv += ["--add-dir", *o["add_dirs"]]
    return argv


def load_schema(spec: str | None) -> str | None:
    if not spec:
        return None
    if spec == "review":
        return json.dumps(REVIEW_SCHEMA, ensure_ascii=False)
    p = Path(spec)
    if p.is_file():
        return json.dumps(json.loads(p.read_text(encoding="utf-8")), ensure_ascii=False)
    try:
        return json.dumps(json.loads(spec), ensure_ascii=False)
    except json.JSONDecodeError:
        die("--schema 需要是 review、JSON Schema 文件路径或 JSON 字符串")


def read_text_arg(text: str | None, file: str | None, what: str) -> str:
    if file:
        p = Path(file).expanduser()
        if not p.is_file():
            die(f"{what}文件不存在：{p}")
        body = p.read_text(encoding="utf-8-sig")
    else:
        body = text or ""
    if not body.strip():
        die(f"{what}为空：请用 --{what_flag(what)}-file 指定文件（推荐）或直接给文本")
    return body.strip()


def what_flag(what: str) -> str:
    return {"任务说明": "brief", "追问内容": "message", "帖子内容": "text"}.get(what, "text")


def spawn_detached(argv: list[str], log_path: Path) -> subprocess.Popen:
    logf = open(log_path, "ab")
    kw = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=logf, close_fds=True)
    if IS_WIN:
        base = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        try:
            return subprocess.Popen(argv, creationflags=base | 0x01000000, **kw)  # + CREATE_BREAKAWAY_FROM_JOB
        except OSError:
            return subprocess.Popen(argv, creationflags=base, **kw)
    return subprocess.Popen(argv, start_new_session=True, **kw)


def launch(root: Path, a, *, name: str, body: str, kind: str, resume_sid: str | None = None,
           fork: bool = False, session_cwd: str | None = None, prev: dict | None = None) -> Path:
    team = a.team
    tdir = team_dir(root, team)
    prev = prev or {}
    exe = find_claude()
    if not exe:
        die("找不到 claude 可执行文件；请确认已安装 Claude Code，或设置环境变量 CCB_CLAUDE_EXE")

    running = count_running(root)
    if len(running) >= a.max_parallel:
        die(f"并发上限 {a.max_parallel} 已满（运行中：{', '.join(running)}）；先 wait 或 stop，再派新活")
    w = roster_load(tdir)["workers"].get(name)
    if w and w.get("state") in RUNNING_STATES and w.get("last_run"):
        if run_state(tdir / "runs" / w["last_run"]) in RUNNING_STATES:
            die(f"工人 {name} 正在运行（{w['last_run']}）；用 wait 等它结束，或换个名字")

    role = a.role or prev.get("role") or "author"
    mode = a.mode or prev.get("mode") or ROLE_DEFAULT_MODE.get(role, "auto")
    if mode == "full" and not getattr(a, "yes_full", False):
        die("full 档位会跳过全部权限检查；只有用户在对话里明确同意后，才可加 --yes-full 使用")
    worktree = getattr(a, "worktree", None)
    if worktree:
        if resume_sid:
            die("--worktree 只能用于全新会话（run），不能和 --resume / --fork-from 同用")
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$", worktree):
            die("--worktree 名称只能含字母数字 . _ -")
        try:
            top = Path(git(root, "rev-parse", "--show-toplevel")).resolve()
        except Exception as e:
            die(f"--worktree 需要项目目录是 git 仓库：{e}")
        if top != root:
            die(f"--worktree 要求 --cwd 是仓库根目录（当前仓库根：{top}）")
        wtdir = root / ".claude" / "worktrees"
        wtdir.mkdir(parents=True, exist_ok=True)
        gi = wtdir / ".gitignore"
        if not gi.exists():
            gi.write_text("*\n", encoding="utf-8")

    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    run_id = f"{stamp}-{name}"
    i = 2
    while (tdir / "runs" / run_id).exists():
        run_id = f"{stamp}-{name}-{i}"
        i += 1
    rdir = tdir / "runs" / run_id
    rdir.mkdir(parents=True)
    register_project(root)

    seq = None
    if not a.no_board:
        # 任务说明以 Markdown 块（标题、列表、表格、代码块）开头时换行，避免 "@x ## 标题" 渲染不出标题
        block_start = body.lstrip().startswith(("#", "- ", "* ", "|", "```", ">", "1. "))
        seq = board_post(tdir, "coordinator", f"@{name}{chr(10) if block_start else ' '}{body}")
    cited = []
    if a.cite:
        want = {int(x) for x in re.findall(r"\d+", a.cite)}
        cited = [p for p in board_load(tdir) if p["seq"] in want]
    head = "追问" if kind == "send" else "任务说明"
    prompt = f"# {head}（coordinator → {name}" + (f"，留言板 #{seq}" if seq else "") + "）\n\n" + body + "\n"
    if cited:
        prompt += "\n# 附：被引用的留言板帖子\n\n" + "\n\n".join(fmt_post(p) for p in cited) + "\n"
    (rdir / "prompt.md").write_text(prompt, encoding="utf-8")

    dflt = load_defaults()
    model = a.model or dflt["model"]
    if model and model.lower() == "default":  # --model default：不传，沿用 Claude Code 自己的设置
        model = None
    o = dict(
        team=team, name=name, mode=mode, model=model, effort=a.effort or dflt["effort"],
        fallback_model=a.fallback_model or None, budget=a.budget, mcp=a.mcp,
        allow=a.allow, deny=a.deny, add_dirs=a.add_dir, schema_json=load_schema(a.schema),
        resume_sid=resume_sid, fork=fork, worktree=worktree,
    )
    protocol_text = PROTOCOL.format(name=name, team=team, role=role, mode=mode,
                                    role_desc=ROLE_DESC.get(role, "按任务说明执行"))
    argv = build_argv(exe, o, protocol_text)
    run_cwd = session_cwd or str(root)
    write_json(rdir / "cmd.json", {"argv": argv, "cwd": run_cwd})
    meta = {
        "run_id": run_id, "team": team, "name": name, "kind": kind, "role": role, "mode": mode,
        "model": o["model"], "effort": o["effort"], "project_root": str(root), "cwd": run_cwd,
        "resumed_session": resume_sid, "forked": bool(fork), "worktree": worktree,
        "board_seq_brief": seq, "state": "starting", "created_at": now_iso(), "created_ts": time.time(),
        "schema": bool(o["schema_json"]),
        "agy_conversation": os.environ.get("ANTIGRAVITY_CONVERSATION_ID") or None,
    }
    write_json(rdir / "meta.json", meta)
    upd = dict(state="starting", last_run=run_id, role=role, mode=mode, add_run=run_id, effort=o["effort"])
    if o["model"]:
        upd["model"] = o["model"]
    if worktree:
        upd.update(worktree=worktree, landed=False)
    if kind == "run" and not fork and not resume_sid:
        upd["cwd"] = run_cwd
    roster_update(tdir, name, **upd)

    rel = os.path.relpath(rdir, root)
    print(f"[ccb] 已派出：{team}/{name}  run={run_id}  mode={mode}  role={role}"
          f"  model={o['model'] or '默认'}  effort={o['effort']}"
          + (f"  续接会话={resume_sid[:8]}" if resume_sid else "")
          + (f"  fork" if fork else "") + (f"  worktree={worktree}" if worktree else ""), flush=True)
    if seq:
        print(f"[ccb] 留言板 #{seq}；记录目录：{rel}", flush=True)

    if not getattr(a, "detach", False):
        # 默认前台保活：Antigravity 的 run_command 结束时会杀掉它启动的整个进程树，
        # 所以 Claude Code 必须活在这条命令里，命令结束 = Claude Code 结束。
        print("[ccb] 前台保活：本命令会一直运行到 Claude Code 结束，再打印结果；中途取消命令就是终止 Claude Code。",
              flush=True)
        run_worker(rdir, attached=True, echo=not getattr(a, "quiet", False))
        print(flush=True)
        print_run(rdir, a.max_chars)
        return rdir

    # --detach：只适合普通终端（关掉终端后台进程也还活着的环境）
    # 后台进程启动后自己写入 worker_pid；在那之前 run_state 按「创建不足 90 秒」视为运行中
    spawn_detached([sys.executable, os.path.abspath(__file__), "_worker", "--run-dir", str(rdir)],
                   rdir / "worker.log")
    print("[ccb] 已在后台启动（--detach）。注意：Antigravity 会在命令结束时杀掉整个进程树，在 Antigravity 里不要用 --detach。")
    print(f"[ccb] 下一步：ccb.py wait --cwd \"{root}\" --team {team} --name {name}")
    return rdir


# ───────────────────────────── 后台工作进程 ─────────────────────────────

def summarize_tool(name: str, inp: dict) -> str:
    if not isinstance(inp, dict):
        return one_line(inp, 120)
    for key in ("file_path", "notebook_path", "path", "command", "pattern", "url", "query", "description", "prompt"):
        if inp.get(key):
            v = inp[key]
            if key == "pattern" and inp.get("path"):
                v = f"{v}  @ {inp['path']}"
            return one_line(v, 140)
    return one_line(json.dumps(inp, ensure_ascii=False), 120)


def cmd_worker(a) -> None:
    run_worker(Path(a.run_dir), attached=False, echo=False)


def install_stop_signals(proc, reason: dict, log):
    """POSIX：claude 运行在独立的会话（进程组）里，宿主结束本命令时不会跟着退出。
    这里接管 SIGTERM / SIGHUP / SIGINT：收到后结束 claude 的整个进程组并记为停止，避免留下孤儿进程。
    返回恢复原信号处理器的函数。Windows 或非主线程时什么也不做。"""
    if IS_WIN or threading.current_thread() is not threading.main_thread():
        return lambda: None
    import signal

    def handler(signum, _frame):
        try:
            sname = signal.Signals(signum).name
        except ValueError:
            sname = str(signum)
        if not reason.get("r"):
            reason["r"] = "stopped"
            reason["error"] = (f"ccb 收到 {sname}（宿主结束了命令，或按了 Ctrl+C），已终止 Claude Code；"
                               "会话已建立时可用 send 续接")
        try:
            log("stop", f"收到 {sname}，终止 claude")
        except Exception:  # 信号处理器里不能因为日志写入失败而中断
            pass
        kill_tree(proc.pid)

    old: dict = {}
    for sname in ("SIGTERM", "SIGHUP", "SIGINT"):
        sig = getattr(signal, sname, None)
        if sig is None:
            continue
        try:
            old[sig] = signal.signal(sig, handler)
        except (ValueError, OSError):
            pass

    def restore() -> None:
        for sig, h in old.items():
            try:
                signal.signal(sig, h if h is not None else signal.SIG_DFL)
            except (ValueError, OSError):
                pass

    return restore


def run_worker(rdir: Path, attached: bool, echo: bool) -> None:
    """运行一次 claude -p 并记录。attached=True 时在当前命令里前台运行（默认）；False 为 --detach 的后台进程。"""
    meta = read_json(rdir / "meta.json", {}) or {}
    cmd = read_json(rdir / "cmd.json", {}) or {}
    prompt = (rdir / "prompt.md").read_text(encoding="utf-8")
    tdir = rdir.parent.parent
    name = meta.get("name", "?")
    start = time.time()
    meta.update(state="running", worker_pid=os.getpid(), started_at=now_iso())
    write_json(rdir / "meta.json", meta)
    roster_update(tdir, name, state="running")

    prog = open(rdir / "progress.log", "a", encoding="utf-8")
    events = open(rdir / "events.jsonl", "a", encoding="utf-8")
    errf = open(rdir / "stderr.log", "ab")

    def log(kind: str, text: str) -> None:
        line = f"{hms()} {kind:<6} {text}"
        prog.write(line + "\n")
        prog.flush()
        if echo:
            try:
                print("  " + line, flush=True)
            except Exception:
                pass

    try:
        # 前台：继承当前控制台；后台：CREATE_NO_WINDOW 避免弹出控制台窗口。
        # POSIX 上 claude 放进独立会话，方便 kill_tree 按进程组结束；宿主的终止信号由 install_stop_signals 转发。
        flags = 0x08000000 if (IS_WIN and not attached) else 0
        proc = subprocess.Popen(cmd["argv"], cwd=cmd["cwd"], env=child_env(), stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=errf, creationflags=flags,
                                start_new_session=not IS_WIN)
    except Exception as e:
        log("error", f"无法启动 claude：{e}")
        finalize(rdir, meta, None, {"r": "failed", "error": f"无法启动 claude：{e}"}, None, start)
        prog.close()
        events.close()
        errf.close()
        return
    reason: dict = {}
    restore_signals = install_stop_signals(proc, reason, log)
    try:
        meta["claude_pid"] = proc.pid
        write_json(rdir / "meta.json", meta)
        log("start", f"claude pid={proc.pid} cwd={cmd['cwd']}")

        def feed():
            try:
                proc.stdin.write(prompt.encode("utf-8"))
                proc.stdin.close()
            except Exception:
                pass

        threading.Thread(target=feed, daemon=True).start()
        stop_evt = threading.Event()

        def watchdog():
            # 只响应 stop 请求；没有时间上限
            while not stop_evt.wait(2):
                if (rdir / "stop.flag").exists():
                    reason["r"] = "stopped"
                    log("stop", "收到 stop 请求，终止 claude")
                    kill_tree(proc.pid)
                    return

        threading.Thread(target=watchdog, daemon=True).start()
        result_evt = None
        init_info: dict = {}
        try:
            result_evt = _consume(proc, rdir, meta, events, log, init_info)
        except KeyboardInterrupt:  # Windows 上的 Ctrl+C（POSIX 由 install_stop_signals 处理）
            reason["r"] = "stopped"
            log("stop", "收到中断（Ctrl+C），终止 claude")
            kill_tree(proc.pid)
        rc = proc.wait()
        stop_evt.set()
        if init_info.get("session_id"):
            meta["session_id"] = init_info["session_id"]
        finalize(rdir, meta, result_evt, reason, rc, start)
    finally:
        restore_signals()
        prog.close()
        events.close()
        errf.close()


def _consume(proc, rdir: Path, meta: dict, events, log, init_info: dict):
    """逐行读取 stream-json，写 events.jsonl / progress.log，返回最终 result 事件。"""
    result_evt = None
    for raw in proc.stdout:
        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
        if not line.strip():
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            events.write(line + "\n")
            events.flush()
            log("raw", one_line(line, 200))
            continue
        if isinstance(ev, dict):  # 加上接收时间，供可视化面板的时间线使用
            ev["_ts"] = round(time.time(), 3)
            events.write(json.dumps(ev, ensure_ascii=False) + "\n")
        else:
            events.write(line + "\n")
            ev = {}
        events.flush()
        ty, st = ev.get("type"), ev.get("subtype")
        if ty == "system" and st == "init":
            init_info.update(session_id=ev.get("session_id"), cwd=ev.get("cwd"), model=ev.get("model"))
            meta.update(session_id=ev.get("session_id"), session_cwd=ev.get("cwd"), model_used=ev.get("model"))
            write_json(rdir / "meta.json", meta)
            # 会话一建立就登记到名册：即使这次被取消或服务器重启杀掉，也能用 send 续接
            reg = {"session_id": ev.get("session_id"), "cwd": ev.get("cwd")}
            if meta.get("worktree") and ev.get("cwd"):
                reg["worktree_path"] = ev.get("cwd")
            try:
                roster_update(rdir.parent.parent, meta.get("name", "?"), **reg)
            except Exception:
                pass
            log("init", f"model={ev.get('model')} perm={ev.get('permissionMode')} tools={len(ev.get('tools') or [])} "
                        f"session={str(ev.get('session_id'))[:8]} cwd={ev.get('cwd')}")
        elif ty == "system" and st == "api_retry":
            log("retry", one_line(json.dumps({k: ev.get(k) for k in ("attempt", "error", "retry_delay_ms")}, ensure_ascii=False)))
        elif ty == "assistant":
            for c in (ev.get("message") or {}).get("content") or []:
                if c.get("type") == "tool_use":
                    log("tool", f"{c.get('name')}  {summarize_tool(c.get('name'), c.get('input'))}")
                elif c.get("type") == "text" and c.get("text", "").strip():
                    log("say", one_line(c["text"], 160))
        elif ty == "user":
            content = (ev.get("message") or {}).get("content")
            if isinstance(content, list):
                for c in content:
                    if c.get("type") == "tool_result" and c.get("is_error"):
                        txt = c.get("content")
                        if isinstance(txt, list):
                            txt = " ".join(x.get("text", "") for x in txt if isinstance(x, dict))
                        log("toolerr", one_line(txt, 160))
        elif ty == "rate_limit_event":
            info = ev.get("rate_limit_info") or {}
            meta["rate_limit"] = dict(info, _ts=ev.get("_ts"))
            write_json(rdir / "meta.json", meta)
            if info.get("status") not in (None, "allowed"):
                log("limit", one_line(json.dumps(info, ensure_ascii=False)))
        elif ty == "result":
            result_evt = ev
            log("result", f"{ev.get('subtype')} turns={ev.get('num_turns')} cost=${ev.get('total_cost_usd')}")
    return result_evt


STATUS_RE = re.compile(r"^\s*\**\s*STATUS\s*\**\s*[:：]\s*\**\s*(done|checkpoint|blocked|failed)\b", re.I | re.M)
SUMMARY_RE = re.compile(r"^\s*\**\s*(?:摘要|Summary)\s*\**\s*[:：]\s*(.+)$", re.I | re.M)


def prev_session_cost(tdir: Path, session_id: str | None, exclude_run: str | None) -> float:
    """同一会话之前各次运行里最大的累计费用（旧记录没有 session_cost_usd，它们的 cost_usd 就是累计值）。"""
    best = 0.0
    if not session_id:
        return best
    for mp in (tdir / "runs").glob("*/meta.json"):
        if mp.parent.name == exclude_run:
            continue
        m = read_json(mp, {}) or {}
        if m.get("session_id") != session_id:
            continue
        v = m.get("session_cost_usd", m.get("cost_usd"))
        try:
            best = max(best, float(v or 0))
        except (TypeError, ValueError):
            pass
    return best


def worker_costs(tdir: Path) -> dict:
    """按每次运行的单次费用重新加总每个工人的费用。
    早期版本续聊（send）记录的 cost_usd 是会话累计值（没有 session_cost_usd），名册上的合计会偏大；
    这里按时间顺序把这些旧记录换算成单次。"""
    runs = []
    for mp in (tdir / "runs").glob("*/meta.json"):
        m = read_json(mp, None)
        if isinstance(m, dict) and m.get("cost_usd") is not None:
            runs.append(m)
    runs.sort(key=lambda m: float(m.get("created_ts") or 0))
    seen: dict = {}
    out: dict = {}
    for m in runs:
        sid = m.get("session_id")
        try:
            total = float(m.get("cost_usd") or 0)
            if m.get("session_cost_usd") is not None:
                cost = total
                if sid:
                    seen[sid] = max(seen.get(sid, 0.0), float(m["session_cost_usd"]))
            else:
                same = bool(m.get("resumed_session")) and sid == m.get("resumed_session") and not m.get("forked")
                before = seen.get(sid, 0.0) if same else 0.0
                cost = max(0.0, total - before)
                if sid:
                    seen[sid] = max(before, total)
        except (TypeError, ValueError):
            continue
        out[m.get("name")] = out.get(m.get("name"), 0.0) + cost
    return out


def finalize(rdir: Path, meta: dict, res: dict | None, reason: dict, rc, start: float) -> None:
    tdir = rdir.parent.parent
    name = meta.get("name", "?")
    text = (res or {}).get("result") or ""
    structured = (res or {}).get("structured_output")
    if reason.get("r"):
        state = reason["r"]
    elif (rdir / "stop.flag").exists():  # stop 命令直接结束了 claude，看门狗可能还没来得及标记
        state = "stopped"
    elif res and not res.get("is_error") and res.get("subtype") == "success":
        state = "finished"
    else:
        state = "failed"
    report = None
    summary = ""
    if structured is not None:
        report = "done" if state == "finished" else None
        if isinstance(structured, dict):
            summary = structured.get("summary") or ""
            if structured.get("verdict") and not summary.lower().startswith("verdict"):
                summary = f"verdict: {structured['verdict']}；{summary}"
        (rdir / "structured.json").write_text(json.dumps(structured, ensure_ascii=False, indent=2), encoding="utf-8")
    else:
        found = STATUS_RE.findall(text)
        report = found[-1].lower() if found else None
        sm = SUMMARY_RE.findall(text)
        summary = sm[-1].strip().strip("*").strip() if sm else ""  # 兼容「**摘要：** xxx」这类加粗写法
    if not summary:
        resumable = "会话已保存，可用 send 续接" if meta.get("session_id") else "会话尚未建立，需要重新 run"
        fallback = {
            "stopped": f"已被协调者停止（{resumable}）",
            "timeout": f"被超时保护终止（早期版本的记录；{resumable}）",
        }.get(state)
        summary = one_line(text, 200) if text else (reason.get("error") or fallback
                                                    or "Claude Code 没有返回最终结果，详见 stderr.log / progress.log")
    if not text and state != "finished":
        err_tail = ""
        try:
            err_tail = (rdir / "stderr.log").read_text(encoding="utf-8", errors="replace")[-1500:]
        except FileNotFoundError:
            pass
        text = f"（没有拿到 Claude Code 的最终回复，状态 {state}）\n\nstderr 末尾：\n{err_tail}"
    (rdir / "result.md").write_text(text + "\n", encoding="utf-8")

    denials = (res or {}).get("permission_denials") or []
    # Claude Code 的 total_cost_usd 是整个会话的累计值：续接（send）时要减去之前的累计，才是这一次的花费
    session_total = float((res or {}).get("total_cost_usd") or 0)
    sid_now = (res or {}).get("session_id") or meta.get("session_id")
    resumed_same = bool(meta.get("resumed_session")) and sid_now == meta.get("resumed_session")  # fork 会得到新会话，不减
    before = prev_session_cost(tdir, sid_now, meta.get("run_id")) if resumed_same else 0.0
    cost = round(max(0.0, session_total - before), 6)
    meta.update(
        state=state, report_status=report, summary=one_line(summary, 300), ended_at=now_iso(),
        elapsed_s=round(time.time() - start, 1), exit_code=rc, is_error=(res or {}).get("is_error"),
        result_subtype=(res or {}).get("subtype"), num_turns=(res or {}).get("num_turns"),
        duration_ms=(res or {}).get("duration_ms"), cost_usd=cost, session_cost_usd=session_total,
        permission_denials=[d.get("tool_name") for d in denials if isinstance(d, dict)],
        session_id=(res or {}).get("session_id") or meta.get("session_id"),
    )
    if reason.get("error"):
        meta["error"] = reason["error"]
    write_json(rdir / "meta.json", meta)

    root = Path(meta.get("project_root", "."))
    rel = os.path.relpath(rdir / "result.md", root)
    tag = report or state
    seq = board_post(tdir, name, f"@coordinator [{tag}] {one_line(summary, 240)}\n"
                                 f"（run {meta['run_id']} · {state} · {fmt_dur(meta['elapsed_s'])} · ${cost:.3f} · 全文：{rel}）")
    meta["board_seq_result"] = seq
    write_json(rdir / "meta.json", meta)
    roster_state = {"finished": "waiting"}.get(state, state)
    upd = dict(state=roster_state, last_report=tag, add_cost=cost)
    if meta.get("session_id"):
        upd["session_id"] = meta["session_id"]
    if meta.get("session_cwd"):
        upd["cwd"] = meta["session_cwd"]
        if meta.get("worktree"):
            upd["worktree_path"] = meta["session_cwd"]
    roster_update(tdir, name, **upd)


# ───────────────────────────── 展示 ─────────────────────────────

def print_run(rdir: Path, max_chars: int | None, show_text: bool = True) -> None:
    meta = read_json(rdir / "meta.json", {}) or {}
    st = run_state(rdir, meta)
    meta = read_json(rdir / "meta.json", {}) or meta
    root = Path(meta.get("project_root", "."))
    bits = [f"{meta.get('team')}/{meta.get('name')}", st]
    if meta.get("report_status"):
        bits.append(f"STATUS {meta['report_status']}")
    if meta.get("elapsed_s") is not None:
        bits.append(fmt_dur(meta["elapsed_s"]))
    if meta.get("num_turns") is not None:
        bits.append(f"{meta['num_turns']} turns")
    if meta.get("cost_usd") is not None:
        bits.append(f"${meta['cost_usd']:.3f}")
    print(f"== {' · '.join(bits)}")
    print(f"run：{meta.get('run_id')}    会话：{meta.get('session_id') or '-'}    "
          f"模型：{meta.get('model_used') or meta.get('model') or '默认'}    思考强度：{meta.get('effort') or '默认'}")
    if st in RUNNING_STATES:
        print(f"已运行 {fmt_dur(time.time() - float(meta.get('created_ts', time.time())))}，最近进度：")
        for line in progress_tail(rdir, 8):
            print("  " + line)
        return
    if meta.get("permission_denials"):
        print(f"被拒绝的工具调用：{len(meta['permission_denials'])} 次（{', '.join(sorted(set(map(str, meta['permission_denials']))))}）")
    if meta.get("error"):
        print(f"错误：{meta['error']}")
    print(f"结果文件：{rdir / 'result.md'}")
    if meta.get("board_seq_result"):
        print(f"留言板：#{meta['board_seq_result']}")
    if (rdir / "structured.json").exists():
        print(f"结构化输出：{rdir / 'structured.json'}")
    if show_text:
        try:
            text = (rdir / "result.md").read_text(encoding="utf-8", errors="replace").strip()
        except FileNotFoundError:
            text = ""
        print("--- 结果 ---")
        if max_chars and len(text) > max_chars:
            print(text[:max_chars])
            print(f"\n…（已截断，共 {len(text)} 字；完整内容请读取上面的结果文件）")
        else:
            print(text)
    print()


# ───────────────────────────── 子命令 ─────────────────────────────

def cmd_run(a) -> None:
    root = project_root(a)
    check_name(a.name)
    body = read_text_arg(a.brief, a.brief_file, "任务说明")
    resume_sid, fork, session_cwd, prev = None, False, None, {}
    tdir = team_dir(root, a.team)
    if a.fork_from:
        src = roster_load(tdir)["workers"].get(a.fork_from)
        if not src or not src.get("session_id"):
            die(f"--fork-from：团队 {a.team} 中没有带会话的工人 {a.fork_from}")
        resume_sid, fork, session_cwd = src["session_id"], True, src.get("cwd")
        prev = {"role": src.get("role"), "mode": src.get("mode")}
    else:
        old = roster_load(tdir)["workers"].get(a.name)
        if old and old.get("session_id"):
            print(f"[ccb] 提示：工人 {a.name} 已有会话 {old['session_id'][:8]}，run 会开新会话；要保留上下文请用 send")
    rdir = launch(root, a, name=a.name, body=body, kind="run", resume_sid=resume_sid, fork=fork,
                  session_cwd=session_cwd, prev=prev)
    sys.exit(launch_exit_code(a, rdir))


def cmd_send(a) -> None:
    root = project_root(a)
    check_name(a.name)
    tdir = team_dir(root, a.team)
    w = roster_load(tdir)["workers"].get(a.name)
    if not w or not w.get("session_id"):
        die(f"团队 {a.team} 中没有带会话的工人 {a.name}；先用 run 派活")
    if w.get("state") == "retired":
        die(f"工人 {a.name} 已 cleanup，不能再续接；请用 run 新建")
    body = read_text_arg(a.message, a.message_file, "追问内容")
    a.worktree = None
    rdir = launch(root, a, name=a.name, body=body, kind="send", resume_sid=w["session_id"],
                  session_cwd=w.get("cwd"), prev={"role": w.get("role"), "mode": w.get("mode")})
    sys.exit(launch_exit_code(a, rdir))


def launch_exit_code(a, rdir: Path) -> int:
    if getattr(a, "detach", False):
        return 0
    return 0 if (read_json(rdir / "meta.json", {}) or {}).get("state") == "finished" else 1


def do_wait(rdirs: list[Path], timeout_s: float, any_mode: bool, max_chars: int | None) -> int:
    deadline = time.time() + timeout_s
    while True:
        states = {rd: run_state(rd) for rd in rdirs}
        done = [rd for rd, s in states.items() if s not in RUNNING_STATES]
        if len(done) == len(rdirs) or (any_mode and done):
            break
        if time.time() > deadline:
            print(f"[ccb] 等待超时（{fmt_dur(timeout_s)}），以下仍在运行（后台不受影响，可再次 wait）：\n")
            for rd in rdirs:
                if states[rd] in RUNNING_STATES:
                    print_run(rd, max_chars)
            for rd in done:
                print_run(rd, max_chars)
            return 2
        time.sleep(3)
    for rd in rdirs:
        print_run(rd, max_chars)
    bad = [rd for rd in done if run_state(rd) != "finished"]
    return 1 if bad else 0


def cmd_wait(a) -> None:
    root = project_root(a)
    if a.run:
        rdirs = [find_run(root, r) for r in a.run]
    else:
        tdir = team_dir(root, a.team, create=False)
        workers = roster_load(tdir)["workers"]
        names = a.name or [n for n, w in workers.items() if w.get("state") in RUNNING_STATES]
        if not names:
            print(f"[ccb] 团队 {a.team} 没有运行中的工人")
            return
        rdirs = [last_run_dir(root, a.team, n) for n in names]
    sys.exit(do_wait(rdirs, a.timeout, a.any, a.max_chars))


def cmd_status(a) -> None:
    root = project_root(a)
    base = agy_dir(root, create=False) / "teams"
    teams = [a.team] if a.team else sorted(p.name for p in base.glob("*") if p.is_dir())
    if not teams:
        print(f"[ccb] {root} 下还没有协作记录（.agy-cc 不存在或为空）")
        return
    out = {"project": str(root), "running": count_running(root), "teams": {}}
    for t in teams:
        tdir = base / t
        if not tdir.is_dir():
            die(f"团队不存在：{t}")
        r = roster_load(tdir)
        posts = board_load(tdir)
        tinfo = {"board_head": posts[-1]["seq"] if posts else 0, "workers": {}}
        costs = worker_costs(tdir)
        for name, w in r["workers"].items():
            if name in costs:
                w = {**w, "total_cost_usd": round(costs[name], 6)}
            st = w.get("state")
            last = None
            if w.get("last_run"):
                rd = tdir / "runs" / w["last_run"]
                if st in RUNNING_STATES:
                    st = {"finished": "waiting"}.get(run_state(rd), run_state(rd))
                tail = progress_tail(rd, 1)
                last = tail[0] if tail else None
            tinfo["workers"][name] = {**w, "state": st, "last_progress": last}
        out["teams"][t] = tinfo
    if a.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return
    print(f"项目：{root}    运行中：{len(out['running'])}/{a.max_parallel}")
    for t, tinfo in out["teams"].items():
        print(f"\n团队 {t}（留言板到 #{tinfo['board_head']}）")
        if not tinfo["workers"]:
            print("  （还没有工人）")
        for name, w in tinfo["workers"].items():
            line = (f"  {name:<14} {str(w.get('state')):<9} {str(w.get('role')):<10} {str(w.get('mode')):<5} "
                    f"{str(w.get('model') or '默认')}/{str(w.get('effort') or '-')} "
                    f"runs={len(w.get('runs', []))} ${float(w.get('total_cost_usd', 0)):.3f} "
                    f"session={str(w.get('session_id') or '-')[:8]} last=[{w.get('last_report') or '-'}]")
            if w.get("worktree"):
                line += f" worktree={w['worktree']}{'(已land)' if w.get('landed') else ''}"
            print(line)
            if w.get("state") in RUNNING_STATES and w.get("last_progress"):
                print(f"  {'':<14} └ {w['last_progress']}")


AGY_HOME = Path.home() / ".agy-cc"
MODELS_FILE = Path(os.environ.get("CCB_MODELS") or (AGY_HOME / "models.json"))
USAGE_FILE = Path(os.environ.get("CCB_USAGE") or (AGY_HOME / "usage.json"))


def _cache_fresh(path: Path, max_age_s: float):
    data = read_json(path, None)
    if isinstance(data, dict) and time.time() - float(data.get("fetched_ts") or 0) < max_age_s:
        return data
    return None


def query_models(exe: str, timeout: float = 60) -> list[dict]:
    """向 Claude Code 发送 initialize 控制请求，读取账号当前可用的模型（不调用模型，不产生费用）。"""
    flags = 0x08000000 if IS_WIN else 0
    proc = subprocess.Popen([exe, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env=child_env(), creationflags=flags)
    timer = threading.Timer(timeout, lambda: kill_tree(proc.pid))
    timer.start()
    try:
        req = {"type": "control_request", "request_id": "ccb_models", "request": {"subtype": "initialize"}}
        proc.stdin.write((json.dumps(req) + "\n").encode("utf-8"))
        proc.stdin.flush()
        for raw in proc.stdout:
            try:
                ev = json.loads(raw.decode("utf-8", errors="replace"))
            except json.JSONDecodeError:
                continue
            if ev.get("type") == "control_response":
                resp = ev.get("response") or {}
                inner = resp.get("response", resp) if isinstance(resp, dict) else {}
                keep = ("value", "resolvedModel", "displayName", "description", "supportsEffort",
                        "supportedEffortLevels", "supportsFastMode")
                return [{k: m.get(k) for k in keep if k in m} for m in (inner.get("models") or []) if isinstance(m, dict)]
        return []
    finally:
        timer.cancel()
        kill_tree(proc.pid)


def cmd_models(a) -> None:
    data = None if a.refresh else _cache_fresh(MODELS_FILE, 24 * 3600)
    if data is None:
        exe = find_claude() or die("找不到 claude 可执行文件")
        models = query_models(exe)
        if not models:
            die("没有从 Claude Code 拿到模型列表")
        data = {"fetched_at": now_iso(), "fetched_ts": time.time(), "models": models}
        AGY_HOME.mkdir(parents=True, exist_ok=True)
        write_json(MODELS_FILE, data)
    if a.json:
        print(json.dumps(data, ensure_ascii=False))
        return
    print(f"Claude Code 可用模型（{data['fetched_at']} 获取；--refresh 重新获取）：")
    for m in data["models"]:
        print(f"  {str(m.get('value')):<28} {str(m.get('displayName')):<22} {m.get('description') or ''}")


_USAGE_RE = re.compile(r"^\s*Current (session|week)(?:\s*\(([^)]*)\))?:\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·\s*resets\s+(.+?))?\s*$",
                       re.M | re.I)
_RESET_RE = re.compile(r"(?:(?P<mon>[A-Z][a-z]{2})[a-z]*\.?\s+(?P<day>\d{1,2}),?\s*)?(?P<h>\d{1,2})(?::(?P<m>\d{2}))?\s*(?P<ap>am|pm)",
                       re.I)
_MONTHS = {m: i for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}


def parse_reset(text: str | None) -> float | None:
    """把「Dec 11, 3:30pm (Asia/Shanghai)」这类重置时间转成时间戳（按本机时区；括号里一般就是本机时区）。"""
    if not text:
        return None
    m = _RESET_RE.search(text)
    if not m:
        return None
    now = dt.datetime.now()
    h = int(m.group("h")) % 12 + (12 if m.group("ap").lower() == "pm" else 0)
    mi = int(m.group("m") or 0)
    if m.group("mon"):
        mon = _MONTHS.get(m.group("mon")[:3].lower())
        if not mon:
            return None
        cand = dt.datetime(now.year, mon, int(m.group("day")), h, mi)
        if cand < now - dt.timedelta(days=2):
            cand = cand.replace(year=now.year + 1)
    else:
        cand = now.replace(hour=h, minute=mi, second=0, microsecond=0)
        if cand < now:
            cand += dt.timedelta(days=1)
    return cand.timestamp()


def cmd_usage(a) -> None:
    data = _cache_fresh(USAGE_FILE, a.max_age) if a.max_age > 0 else None
    if data is None:
        exe = find_claude() or die("找不到 claude 可执行文件")
        p = subprocess.run([exe, "-p", "/usage", "--output-format", "json"], stdin=subprocess.DEVNULL,
                           capture_output=True, env=child_env(), timeout=180,
                           creationflags=0x08000000 if IS_WIN else 0)
        out = p.stdout.decode("utf-8", errors="replace")
        try:
            text = str(json.loads(out).get("result") or "")
        except json.JSONDecodeError:
            text = out
        windows = []
        for kind, label, pct, resets in _USAGE_RE.findall(text):
            windows.append({"kind": kind.lower(), "label": label or None, "pct": float(pct),
                            "resets_text": resets or None, "resets_ts": parse_reset(resets)})
        if not windows:
            die("没能从 /usage 的输出里解析出额度：" + one_line(text, 200))
        data = {"fetched_at": now_iso(), "fetched_ts": time.time(), "windows": windows}
        AGY_HOME.mkdir(parents=True, exist_ok=True)
        write_json(USAGE_FILE, data)
    if a.json:
        print(json.dumps(data, ensure_ascii=False))
        return
    print(f"订阅额度（{data['fetched_at']} 获取）：")
    for w in data["windows"]:
        name = "当前 5 小时窗口" if w["kind"] == "session" else f"本周{('（' + w['label'] + '）') if w.get('label') else ''}"
        print(f"  {name:<16} 已用 {w['pct']:.0f}%    重置：{w.get('resets_text') or '—'}")


def cmd_config(a) -> None:
    if a.reset and (a.effort or a.model):
        die("--reset 不能与 --effort 或 --model 同时使用")
    cfg = read_json(USER_CONFIG, {}) or {}
    if not isinstance(cfg, dict):
        cfg = {}
    changed = False
    if a.effort:
        cfg["effort"] = a.effort
        changed = True
    if a.model:
        cfg["model"] = None if a.model.lower() == "default" else a.model
        changed = True
    if a.reset:
        # 只重置思考强度和模型；doctor 记录的 python、面板的界面语言 lang 等其它字段保留
        for k in BUILTIN_DEFAULTS:
            cfg.pop(k, None)
        changed = True
    if changed:
        USER_CONFIG.parent.mkdir(parents=True, exist_ok=True)
        write_json(USER_CONFIG, cfg)
    d = load_defaults()
    py = cfg.get("python") if isinstance(cfg.get("python"), str) and cfg.get("python") else None
    if a.json:
        print(json.dumps({"config_file": str(USER_CONFIG), "defaults": d, "builtin": BUILTIN_DEFAULTS, "python": py},
                         ensure_ascii=False, indent=2))
        return
    print(("[ccb] 已保存。" if changed else "") + f"配置文件：{USER_CONFIG}")
    print(f"  默认思考强度 effort = {d['effort']}（内置 {BUILTIN_DEFAULTS['effort']}；可选 {' / '.join(EFFORTS)}）")
    print(f"  默认模型 model = {d['model'] or '不指定（沿用 Claude Code 自己的设置）'}")
    if py:
        print(f"  面板使用的 Python = {py}（由 doctor 自动记录）")
    print("  单次调用仍可用 --effort / --model 覆盖。")


def cmd_result(a) -> None:
    root = project_root(a)
    rdir = find_run(root, a.run) if a.run else last_run_dir(root, a.team, a.name or die("需要 --name 或 --run"))
    if a.meta:
        print(json.dumps(read_json(rdir / "meta.json", {}), ensure_ascii=False, indent=2))
        return
    print_run(rdir, a.max_chars)


def cmd_progress(a) -> None:
    root = project_root(a)
    rdir = find_run(root, a.run) if a.run else last_run_dir(root, a.team, a.name or die("需要 --name 或 --run"))
    meta = read_json(rdir / "meta.json", {}) or {}
    print(f"== {meta.get('team')}/{meta.get('name')} · {run_state(rdir)} · run {meta.get('run_id')}")
    for line in progress_tail(rdir, a.tail):
        print(line)


def cmd_board(a) -> None:
    root = project_root(a)
    if a.action == "post":
        tdir = team_dir(root, a.team)
        body = read_text_arg(a.text, a.text_file, "帖子内容")
        seq = board_post(tdir, a.agent, body)
        print(f"[ccb] 已发帖 #{seq}（{a.agent}）")
    else:
        tdir = team_dir(root, a.team, create=False)
        posts = [p for p in board_load(tdir) if p["seq"] > a.since]
        if a.limit:
            posts = posts[-a.limit:]
        if not posts:
            print(f"[ccb] 团队 {a.team} 留言板在 #{a.since} 之后没有新帖")
        for p in posts:
            print(fmt_post(p, a.max_chars))
            print()


def cmd_stop(a) -> None:
    root = project_root(a)
    rdir = find_run(root, a.run) if a.run else last_run_dir(root, a.team, a.name or die("需要 --name 或 --run"))
    meta = read_json(rdir / "meta.json", {}) or {}
    if run_state(rdir, meta) not in RUNNING_STATES:
        print(f"[ccb] {meta.get('name')} 当前不在运行（{meta.get('state')}）")
        return
    (rdir / "stop.flag").write_text(now_iso(), encoding="utf-8")
    kill_tree(meta.get("claude_pid"))
    for _ in range(20):
        time.sleep(0.5)
        if run_state(rdir) not in RUNNING_STATES:
            break
    meta = read_json(rdir / "meta.json", {}) or meta
    tail = "会话已保存，可用 send 续接" if meta.get("session_id") else "停止时会话还没建立，需要重新 run"
    print(f"[ccb] 已停止 {meta.get('team')}/{meta.get('name')}（run {meta.get('run_id')}）；{tail}")


def cmd_land(a) -> None:
    root = project_root(a)
    tdir = team_dir(root, a.team, create=False)
    w = roster_load(tdir)["workers"].get(a.name)
    if not w:
        die(f"团队 {a.team} 中没有工人 {a.name}")
    wt = w.get("worktree_path")
    if not w.get("worktree") or not wt:
        die("该工人没有用 --worktree，改动本来就在项目目录里，不需要 land")
    if w.get("state") in RUNNING_STATES:
        die("工人仍在运行，先 wait")
    if not Path(wt).is_dir():
        die(f"工作树目录不存在：{wt}")
    root_head = git(root, "rev-parse", "HEAD")
    git(wt, "add", "-A")
    base = git(wt, "merge-base", "HEAD", root_head)
    p = subprocess.run(["git", "-C", wt, "diff", "--cached", "--binary", base], capture_output=True)
    patch = p.stdout
    if not patch.strip():
        print("[ccb] 工作树相对主目录没有改动，无需 land")
        return
    pfile = tdir / "runs" / w["last_run"] / "land.patch"
    pfile.write_bytes(patch)
    stat = git(root, "apply", "--numstat", str(pfile))
    print("[ccb] 将落到项目目录的改动（增 删 文件）：")
    print(stat)
    chk = subprocess.run(["git", "-C", str(root), "apply", "--check", "--whitespace=nowarn", str(pfile)],
                         capture_output=True, encoding="utf-8", errors="replace")
    if chk.returncode != 0:
        die(f"补丁无法干净应用（主目录可能有冲突改动）：\n{chk.stderr.strip()}\n补丁文件：{pfile}")
    if a.dry_run:
        print(f"[ccb] dry-run：未应用。补丁文件：{pfile}")
        return
    git(root, "apply", "--whitespace=nowarn", str(pfile))
    git(wt, "reset", "-q", check=False)
    roster_update(tdir, a.name, landed=True, landed_at=now_iso())
    board_post(tdir, "coordinator", f"[land] {a.name} 的工作树改动已作为未提交修改落到项目目录（补丁：{os.path.relpath(pfile, root)}）")
    print("[ccb] 已应用为未提交修改（没有 commit）。请先 git diff 检查并跑验证，确认后再 cleanup 删除工作树。")


def cmd_cleanup(a) -> None:
    root = project_root(a)
    tdir = team_dir(root, a.team, create=False)
    workers = roster_load(tdir)["workers"]
    names = list(workers) if a.all else (a.name or die("需要 --name 或 --all"))
    for n in names:
        w = workers.get(n)
        if not w:
            print(f"[ccb] 跳过 {n}：不存在")
            continue
        if w.get("state") in RUNNING_STATES and w.get("last_run") and \
                run_state(tdir / "runs" / w["last_run"]) in RUNNING_STATES:
            print(f"[ccb] 跳过 {n}：仍在运行")
            continue
        if w.get("state") == "retired":
            continue
        wt = w.get("worktree_path")
        if w.get("worktree") and wt and Path(wt).is_dir():
            if not w.get("landed") and not a.force:
                print(f"[ccb] 跳过 {n}：工作树改动还没 land（先 land；确定放弃改动才加 --force）")
                continue
            git(root, "worktree", "unlock", wt, check=False)
            git(root, "worktree", "remove", "--force", wt, check=False)
            git(root, "branch", "-D", f"worktree-{w['worktree']}", check=False)
            print(f"[ccb] 已删除 {n} 的工作树 {wt}")
        roster_update(tdir, n, state="retired")
        print(f"[ccb] 已退役 {n}（运行记录保留在 .agy-cc，不删除）")


def suggested_invocation() -> str:
    """本机可直接复用的调用前缀：当前解释器 + 本脚本的绝对路径。"""
    py = sys.executable or ("python" if IS_WIN else "python3")
    script = Path(__file__).resolve()
    if IS_WIN:  # 正斜杠在 PowerShell、cmd 和 Git Bash 里都能用
        py, script = py.replace("\\", "/"), script.as_posix()
    if " " in py:
        # PowerShell 里用引号包住的程序路径必须加调用运算符 &，否则会被当成字符串表达式
        py = f'& "{py}"' if IS_WIN else f'"{py}"'
    return f'{py} "{script}"'


def remember_python() -> str:
    """把当前解释器写进用户配置的 python 字段（保留其它字段），供面板定位 Python。返回说明文字。"""
    py = sys.executable
    if not py:
        return "未记录 Python 路径（sys.executable 为空）"
    if USER_CONFIG.exists():
        cfg = read_json(USER_CONFIG, None)
        if not isinstance(cfg, dict):
            return f"未记录 Python 路径：{USER_CONFIG} 不是合法的 JSON 对象，请检查后重试"
    else:
        cfg = {}
    if cfg.get("python") == py:
        return f"Python 路径已记录在 {USER_CONFIG}"
    try:
        USER_CONFIG.parent.mkdir(parents=True, exist_ok=True)
        cfg["python"] = py
        write_json(USER_CONFIG, cfg)
    except OSError as e:
        return f"未能写入 {USER_CONFIG}：{e}"
    return f"已把 Python 路径写入 {USER_CONFIG}（面板据此找到 Python）"


def cmd_doctor(a) -> None:
    root = project_root(a)
    print(f"ccb {VERSION} · Python {sys.version.split()[0]} · {sys.executable}")
    print(f"推荐调用：{suggested_invocation()} <子命令> ...")
    print(remember_python())
    exe = find_claude()
    print(f"claude 可执行文件：{exe or '未找到'}")
    if not exe:
        sys.exit(1)
    env = child_env()
    v = subprocess.run([exe, "--version"], capture_output=True, encoding="utf-8", errors="replace", env=env)
    print(f"claude 版本：{v.stdout.strip() or v.stderr.strip()}")
    au = subprocess.run([exe, "auth", "status"], capture_output=True, encoding="utf-8", errors="replace", env=env)
    try:
        info = json.loads(au.stdout)
        print(f"登录：loggedIn={info.get('loggedIn')} authMethod={info.get('authMethod')} "
              f"provider={info.get('apiProvider')} subscription={info.get('subscriptionType')}")
    except json.JSONDecodeError:
        print(f"登录状态：{(au.stdout or au.stderr).strip()[:300]}")
    print(f"git：{shutil.which('git') or '未找到（--worktree / land 不可用）'}")
    print(f"项目目录：{root}    记录目录：{root / '.agy-cc'}{'（已存在）' if (root / '.agy-cc').exists() else '（首次 run 时创建）'}")
    if (root / ".agy-cc").exists():
        print(f"运行中的工人：{count_running(root) or '无'}")
    if a.ping:
        t = time.time()
        p = subprocess.run([exe, "-p", "--output-format", "json", "--model", "haiku", "--strict-mcp-config",
                            "--permission-prompts", "none", "--tools", "Read", "--no-session-persistence"],
                           input="只回复两个字母：OK", capture_output=True, encoding="utf-8", errors="replace",
                           env=env, cwd=str(root), timeout=180)
        try:
            d = json.loads(p.stdout)
            print(f"ping：{one_line(d.get('result'), 60)!r} · {time.time() - t:.1f}s · is_error={d.get('is_error')}")
        except json.JSONDecodeError:
            print(f"ping 失败 rc={p.returncode}：{(p.stderr or p.stdout).strip()[:500]}")
            sys.exit(1)


# ───────────────────────────── 参数 ─────────────────────────────

def main() -> None:
    setup_stdio()
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--cwd", help="项目根目录（Claude Code 的工作目录，.agy-cc 也建在这里）；默认当前目录")
    common.add_argument("--team", default=None, help=f"团队名，默认 {DEFAULT_TEAM}（status 不写则列出全部团队）")
    common.add_argument("--max-parallel", type=int, default=DEFAULT_MAX_PARALLEL, help=f"同一项目同时运行的工人上限，默认 {DEFAULT_MAX_PARALLEL}")

    launch_p = argparse.ArgumentParser(add_help=False)
    launch_p.add_argument("--role", help="author（默认）/ reviewer / researcher / advisor，或自定义")
    launch_p.add_argument("--mode", choices=list(MODES), help="权限档位：auto（默认）/ edit / read / full；reviewer 等只读角色默认 read")
    launch_p.add_argument("--yes-full", action="store_true", help="确认使用 full 档位（仅在用户明确同意后）")
    launch_p.add_argument("--model", help="模型别名或全名，如 opus / sonnet / haiku；default = 沿用 Claude Code 自己的设置；"
                                          "不写则用 ccb.py config 里的默认值")
    launch_p.add_argument("--fallback-model", help="主模型过载时的备用模型")
    launch_p.add_argument("--effort", choices=EFFORTS,
                          help="思考强度；不写则用 ccb.py config 里的默认值（内置 high）")
    launch_p.add_argument("--allow", action="append", default=[], help='额外放行的工具规则，如 "Bash(npm test:*)"，可重复')
    launch_p.add_argument("--deny", action="append", default=[], help='额外禁止的工具规则，可重复')
    launch_p.add_argument("--add-dir", action="append", default=[], help="额外允许访问的目录，可重复")
    launch_p.add_argument("--mcp", action="store_true", help="加载用户配置的 MCP 服务器（默认不加载，启动更快）")
    launch_p.add_argument("--schema", help="结构化输出：review（内置审查格式）、JSON Schema 文件路径或 JSON 字符串")
    launch_p.add_argument("--budget", type=float, help="单次调用费用上限（美元）")
    # 已取消超时保护：保留这个参数只是为了兼容旧写法，传了也不起作用
    launch_p.add_argument("--timeout-min", type=float, default=None, help=argparse.SUPPRESS)
    launch_p.add_argument("--cite", help="把这些留言板帖子附到任务后面，如 3,5")
    launch_p.add_argument("--no-board", action="store_true", help="不把任务说明贴到留言板")
    launch_p.add_argument("--detach", action="store_true",
                          help="立即返回，让 Claude Code 在后台跑（仅限普通终端；Antigravity 会在命令结束时杀掉整个进程树，不要用）")
    launch_p.add_argument("--quiet", action="store_true", help="前台运行时不实时打印进度（进度仍写入 progress.log）")
    # 旧参数：前台等待现在是默认行为，保留以免旧写法报错
    launch_p.add_argument("--wait", action="store_true", help=argparse.SUPPRESS)
    launch_p.add_argument("--wait-timeout", type=float, default=None, help=argparse.SUPPRESS)
    launch_p.add_argument("--max-chars", type=int, default=8000, help="打印结果的最大字数，默认 8000")

    ap = argparse.ArgumentParser(prog="ccb.py", description="Antigravity ⇄ Claude Code 无头协作桥（claude -p）")
    ap.add_argument("--version", action="version", version=VERSION)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("doctor", parents=[common],
                       help="检查 claude、登录、git 与记录目录；打印推荐调用命令，并把 Python 路径记入 ~/.agy-cc/config.json")
    p.add_argument("--ping", action="store_true", help="再用 haiku 实际调用一次（约 10 秒）")
    p.set_defaults(func=cmd_doctor)

    p = sub.add_parser("run", parents=[common, launch_p], help="给具名工人派一个新任务（新会话；默认前台保活直到结束）")
    p.add_argument("--name", required=True, help="工人名，按职责命名，如 parser、review")
    p.add_argument("--brief-file", help="任务说明文件（推荐，UTF-8 Markdown）")
    p.add_argument("--brief", help="任务说明文本（短文本才用；长文本请写文件）")
    p.add_argument("--fork-from", help="从另一个工人的会话分叉出新工人（继承其上下文）")
    p.add_argument("--worktree", help="让 Claude Code 在独立 git 工作树中改代码（需 --cwd 为仓库根）")
    p.set_defaults(func=cmd_run)

    p = sub.add_parser("send", parents=[common, launch_p], help="向已有工人追问 / 派后续任务（续接原会话；默认前台保活）")
    p.add_argument("--name", required=True)
    p.add_argument("--message-file", help="追问内容文件（推荐）")
    p.add_argument("--message", help="追问内容文本")
    p.set_defaults(func=cmd_send)

    p = sub.add_parser("wait", parents=[common], help="等待 --detach 启动的工人结束并打印结果（不耗 token）")
    p.add_argument("--name", action="append", help="只等这些工人；默认等团队里所有运行中的工人")
    p.add_argument("--run", action="append", help="按 run id 等待，可重复")
    p.add_argument("--any", action="store_true", help="任意一个结束就返回")
    p.add_argument("--timeout", type=float, default=1800, help="最多等待秒数，默认 1800；超时退出码 2")
    p.add_argument("--max-chars", type=int, default=8000)
    p.set_defaults(func=cmd_wait)

    p = sub.add_parser("status", parents=[common], help="查看团队名册与运行状态")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("result", parents=[common], help="打印某次运行的完整结果")
    p.add_argument("--name")
    p.add_argument("--run")
    p.add_argument("--meta", action="store_true", help="只打印 meta.json")
    p.add_argument("--max-chars", type=int, default=None)
    p.set_defaults(func=cmd_result)

    p = sub.add_parser("progress", parents=[common], help="查看运行进度（工具调用、发言）")
    p.add_argument("--name")
    p.add_argument("--run")
    p.add_argument("--tail", type=int, default=30)
    p.set_defaults(func=cmd_progress)

    p = sub.add_parser("board", parents=[common], help="留言板：post 发帖 / read 读帖")
    p.add_argument("action", choices=["post", "read"])
    p.add_argument("--agent", default="coordinator", help="发帖人，默认 coordinator")
    p.add_argument("--text")
    p.add_argument("--text-file")
    p.add_argument("--since", type=int, default=0, help="只读 seq 大于此值的帖子")
    p.add_argument("--limit", type=int, help="只显示最后 N 条")
    p.add_argument("--max-chars", type=int, default=1500, help="每帖最多显示字数")
    p.set_defaults(func=cmd_board)

    p = sub.add_parser("stop", parents=[common], help="停止运行中的工人（会话保留）")
    p.add_argument("--name")
    p.add_argument("--run")
    p.set_defaults(func=cmd_stop)

    p = sub.add_parser("land", parents=[common], help="把 --worktree 工人的改动以未提交修改落到项目目录")
    p.add_argument("--name", required=True)
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(func=cmd_land)

    p = sub.add_parser("cleanup", parents=[common], help="退役工人；有工作树的同时删除工作树")
    p.add_argument("--name", action="append")
    p.add_argument("--all", action="store_true")
    p.add_argument("--force", action="store_true", help="工作树未 land 也删除（放弃其改动）")
    p.set_defaults(func=cmd_cleanup)

    p = sub.add_parser("config", help="查看 / 修改用户级默认值（思考强度、模型），存于 ~/.agy-cc/config.json")
    p.add_argument("--effort", choices=EFFORTS, help="设置默认思考强度")
    p.add_argument("--model", help="设置默认模型；default = 不指定，沿用 Claude Code 自己的设置")
    p.add_argument("--reset", action="store_true",
                   help="思考强度和模型恢复内置默认（effort=high，不指定模型）；doctor 记录的 python 路径保留")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_config)

    p = sub.add_parser("models", help="列出 Claude Code 当前账号可用的模型（缓存 24 小时）")
    p.add_argument("--refresh", action="store_true", help="忽略缓存，重新向 Claude Code 查询")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_models)

    p = sub.add_parser("usage", help="查询订阅额度与重置时间（调用 claude -p /usage，约 25 秒，不消耗额度）")
    p.add_argument("--max-age", type=float, default=0, help="缓存在这么多秒内就直接用缓存，默认 0（总是重新查询）")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_usage)

    p = sub.add_parser("_worker", help=argparse.SUPPRESS)
    p.add_argument("--run-dir", required=True)
    p.set_defaults(func=cmd_worker)

    a = ap.parse_args()
    if a.cmd != "status" and not getattr(a, "team", None):
        a.team = DEFAULT_TEAM  # 父解析器的参数对象被各子命令共享，默认值在这里统一补
    a.func(a)


if __name__ == "__main__":
    main()
