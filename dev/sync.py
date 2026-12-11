#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
sync.py — 开发辅助：在本仓库和 Antigravity 的插件安装目录之间同步（只用 Python 标准库）。

仓库根目录本身就是一个完整的 Antigravity 插件（plugin.json + skills/ + sidecars/）。
最简单的安装方式是直接把仓库 clone 到插件目录，那样不需要本脚本。
如果你在别处开发、另有一份安装副本，用本脚本同步两边：
  <仓库根目录>  ⇄  ~/.gemini/config/plugins/cc-for-agy

用法：
  python dev/sync.py diff              比较两边，只列出差异，不改任何文件（默认）
  python dev/sync.py push [--dry-run]  仓库 → 安装目录（改完代码后运行）
  python dev/sync.py pull [--dry-run]  安装目录 → 仓库（把在安装目录里直接改过的内容拿回来）
  加 --delete：同时删除目标里有、源里没有的文件（默认不删，只列出来）

只同步插件发布白名单（plugin.json、logo.svg、LICENSE、README*.md、CHANGELOG.md、assets/、skills/、sidecars/），
并跳过其中的缓存与临时文件；.git、.claude、.agy-cc、memory/、docs/、dev/ 等绝不会被同步或删除。
插件目录的根可用环境变量 AGY_PLUGINS_DIR 覆盖（默认 ~/.gemini/config/plugins）。
"""
from __future__ import annotations

import argparse
import filecmp
import fnmatch
import os
import shutil
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent
PLUGINS = Path(os.environ.get("AGY_PLUGINS_DIR") or (Path.home() / ".gemini" / "config" / "plugins"))
INSTALLED = PLUGINS / "cc-for-agy"
# 旧版本把技能单独装在 user-custom 插件里；新插件自带技能，两份同时存在会出现重复的技能
LEGACY_SKILL = PLUGINS / "user-custom" / "skills" / "claude-code-collab"
# 白名单：只同步属于插件本体的顶层文件与目录，避免误同步或误删 .claude/worktrees、.env、memory/、docs/、dev/ 等
INCLUDE_FILES = {"plugin.json", "logo.svg", "LICENSE", "README.md", "README.zh-CN.md", "CHANGELOG.md"}
INCLUDE_DIRS = {"assets", "skills", "sidecars"}
SKIP_PATTERNS = ["__pycache__", "*.pyc", "*.tmp*", ".DS_Store", "Thumbs.db", "node_modules", ".agy-cc"]


def skipped(rel: Path) -> bool:
    return any(fnmatch.fnmatch(part, pat) for part in rel.parts for pat in SKIP_PATTERNS)


def in_whitelist(rel: Path) -> bool:
    if not rel.parts:
        return False
    top = rel.parts[0]
    if len(rel.parts) == 1:
        return top in INCLUDE_FILES
    return top in INCLUDE_DIRS


def list_files(root: Path) -> dict[str, Path]:
    out: dict[str, Path] = {}
    if not root.is_dir():
        return out
    for name in sorted(INCLUDE_FILES):
        p = root / name
        if p.is_file():
            out[name] = p
    for dname in sorted(INCLUDE_DIRS):
        d = root / dname
        if not d.is_dir():
            continue
        for p in d.rglob("*"):
            if p.is_file():
                rel = p.relative_to(root)
                if not skipped(rel):
                    out[rel.as_posix()] = p
    return out


def compare(src: Path, dst: Path):
    a, b = list_files(src), list_files(dst)
    new = sorted(k for k in a if k not in b)
    changed = sorted(k for k in a if k in b and not filecmp.cmp(a[k], b[k], shallow=False))
    extra = sorted(k for k in b if k not in a)
    return new, changed, extra


def setup_stdout() -> None:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def warn_legacy() -> None:
    """只提醒，绝不自动删除旧副本。"""
    if LEGACY_SKILL.is_dir():
        print(f"[提醒] 发现旧版技能副本：{LEGACY_SKILL}")
        print("       新插件已自带 skills/cc-for-agy，两份同时启用会出现重复的技能。")
        print("       请在确认新插件工作正常后，手动删除这个旧目录（本脚本不会自动删除）。")


def main() -> int:
    setup_stdout()
    ap = argparse.ArgumentParser(description="在本仓库和 Antigravity 插件安装目录之间同步")
    ap.add_argument("action", nargs="?", default="diff", choices=["diff", "push", "pull"])
    ap.add_argument("--dry-run", action="store_true", help="只显示将要做的改动，不实际执行")
    ap.add_argument("--delete", action="store_true", help="同时删除目标里多出来的文件")
    a = ap.parse_args()

    if PROJECT.resolve() == INSTALLED.resolve():
        print(f"仓库就在安装目录里（{INSTALLED}），不需要同步；更新请在该目录运行 git pull。")
        warn_legacy()
        return 0

    src, dst = (PROJECT, INSTALLED) if a.action in ("diff", "push") else (INSTALLED, PROJECT)
    direction = "仓库 → 安装目录" if a.action != "pull" else "安装目录 → 仓库"
    print(f"== {PROJECT}  ⇄  {INSTALLED}")
    if not src.is_dir():
        print(f"[跳过] 源目录不存在：{src}")
        warn_legacy()
        return 0
    new, changed, extra = compare(src, dst)
    n = len(new) + len(changed) + (len(extra) if a.delete else 0)
    if not (new or changed or extra):
        print("   两边一致")
    else:
        for k in new:
            print(f"   + 新增   {k}")
        for k in changed:
            print(f"   ~ 修改   {k}")
        for k in extra:
            print(f"   - {'删除' if a.delete else '多出'}   {k}" + ("" if a.delete else "（目标里有、源里没有；加 --delete 才会删）"))
        if a.action == "diff" or a.dry_run:
            print(f"   （{'diff 只比较' if a.action == 'diff' else 'dry-run'}，未改动；方向：{direction}）")
        else:
            for k in new + changed:
                target = dst / k
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src / k, target)
            if a.delete:
                for k in extra:
                    (dst / k).unlink()
                # 清理变空的目录（只清理白名单子目录内部）
                for dname in INCLUDE_DIRS:
                    base = dst / dname
                    if not base.is_dir():
                        continue
                    for d in sorted((p for p in base.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
                        if not skipped(d.relative_to(dst)) and not any(d.iterdir()):
                            d.rmdir()
            print(f"   已同步 {n} 个文件（{direction}）")

    total = len(new) + len(changed) + len(extra)
    if a.action == "diff":
        print("\n没有差异。" if total == 0 else "\n有差异：改完代码用 push 同步过去；如果是在安装目录里直接改的，用 pull 拿回仓库。")
    elif a.action == "push" and not a.dry_run and total:
        print("\n提示：面板前端文件刷新即生效；main.mjs 改动会让 Antigravity 自动重启面板（watch_files）。")
    warn_legacy()
    return 0


if __name__ == "__main__":
    sys.exit(main())
