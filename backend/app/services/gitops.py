"""git 操作：每个需求一个 worktree + 分支，agent 只在 worktree 里改代码，不碰你的工作区。"""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

from ..config import WORKTREES_DIR


class GitError(RuntimeError):
    pass


def git(cwd: Path, *args: str, timeout: float = 120, check: bool = True) -> str:
    return git_bytes(cwd, *args, timeout=timeout, check=check).decode("utf-8", "replace")


def git_bytes(cwd: Path, *args: str, timeout: float = 120, check: bool = True) -> bytes:
    cmd = ["git", "-c", "core.quotepath=off", "-c", "i18n.logOutputEncoding=utf-8", *args]
    res = subprocess.run(cmd, cwd=cwd, capture_output=True, timeout=timeout)
    if check and res.returncode != 0:
        raise GitError(f"git {' '.join(args[:3])} 失败：{res.stderr.decode('utf-8', 'replace').strip()}")
    return res.stdout


def is_repo(path: Path) -> bool:
    return (path / ".git").exists()


def rev_parse(repo: Path, ref: str) -> str:
    return git(repo, "rev-parse", "--verify", f"{ref}^{{commit}}").strip()


def branch_name(req_id: int) -> str:
    return f"wb/req-{req_id}"


def worktree_path(project_id: int, req_id: int) -> Path:
    return WORKTREES_DIR / f"p{project_id}-r{req_id}"


def ensure_worktree(repo: Path, wt: Path, branch: str, base_ref: str) -> str:
    """准备 worktree，返回分支起点 commit。已存在则直接复用（驳回重做时继续在上面改）。"""
    if (wt / ".git").exists():
        return git(wt, "merge-base", "HEAD", base_ref, check=False).strip() or rev_parse(repo, base_ref)
    git(repo, "worktree", "prune")
    if wt.exists():
        shutil.rmtree(wt, ignore_errors=True)
    base = rev_parse(repo, base_ref)
    exists = git(repo, "branch", "--list", branch).strip()
    if exists:
        git(repo, "worktree", "add", str(wt), branch)
    else:
        git(repo, "worktree", "add", "-b", branch, str(wt), base)
    return base


def remove_worktree(repo: Path, wt: Path, branch: str) -> None:
    if wt.exists():
        git(repo, "worktree", "remove", "--force", str(wt), check=False)
        shutil.rmtree(wt, ignore_errors=True)
    git(repo, "worktree", "prune", check=False)
    if branch:
        git(repo, "branch", "-D", branch, check=False)


def changed_paths(wt: Path) -> list[str]:
    """工作区里相对 HEAD 有改动的文件（含新建），不含被 .gitignore 忽略的。"""
    out = git_bytes(wt, "status", "--porcelain", "-z", "-uall").decode("utf-8", "replace")
    paths = []
    items = out.split("\0")
    i = 0
    while i < len(items):
        it = items[i]
        if len(it) > 3:
            code, path = it[:2], it[3:]
            if "R" in code or "C" in code:
                i += 1  # 重命名后面跟着旧路径
            if "D" not in code:
                paths.append(path)
        i += 1
    return paths


def changed_files_since(wt: Path, base: str) -> list[str]:
    """相对 base 改过的文件：已提交的 + 工作区未提交的 + 新建的。"""
    committed = git(wt, "diff", "--name-only", "--no-renames", base, "HEAD", check=False).splitlines()
    return sorted({*committed, *changed_paths(wt)} - {""})


def file_at(repo: Path, commit: str, path: str) -> bytes | None:
    res = subprocess.run(["git", "show", f"{commit}:{path}"], cwd=repo, capture_output=True, timeout=30)
    return res.stdout if res.returncode == 0 else None


def _eol_of(data: bytes) -> str | None:
    crlf = data.count(b"\r\n")
    lf = data.count(b"\n") - crlf
    if crlf == 0 and lf == 0:
        return None
    return "crlf" if crlf >= lf else "lf"


def _sibling_eol(wt: Path, rel: str) -> str | None:
    """新建文件：参考同目录下已跟踪文件的换行风格。"""
    d = (wt / rel).parent
    for f in sorted(d.iterdir()) if d.is_dir() else []:
        if f.is_file() and f.suffix == Path(rel).suffix and f.name != Path(rel).name:
            try:
                e = _eol_of(f.read_bytes()[:65536])
            except OSError:
                continue
            if e:
                return e
    return None


def normalize_files(wt: Path, base_commit: str, paths: list[str]) -> list[str]:
    """把 agent 改过的文件的换行符和编码对齐到改动前，避免整文件 diff。返回被修正的文件。"""
    fixed = []
    for rel in paths:
        p = wt / rel
        if not p.is_file():
            continue
        new = p.read_bytes()
        if b"\0" in new[:8192]:
            continue
        old = file_at(wt, base_commit, rel)
        target_eol = _eol_of(old) if old else _sibling_eol(wt, rel)
        out = new
        # 编码：原文件是 GBK，agent 写成了 UTF-8 → 转回 GBK
        if old is not None:
            try:
                old.decode("utf-8")
                old_is_utf8 = True
            except UnicodeDecodeError:
                old_is_utf8 = False
            if not old_is_utf8:
                try:
                    text = out.decode("utf-8")
                    if any(ord(c) > 127 for c in text):
                        out = text.encode("gb18030")
                except UnicodeDecodeError:
                    pass
        # 换行
        if target_eol:
            unified = out.replace(b"\r\n", b"\n")
            out = unified.replace(b"\n", b"\r\n") if target_eol == "crlf" else unified
        if out != new:
            p.write_bytes(out)
            fixed.append(rel)
    return fixed


def commit_all(wt: Path, message: str) -> str:
    """提交 worktree 的全部改动，返回新 commit；没有改动返回空串。"""
    git(wt, "add", "-A")
    if not git(wt, "status", "--porcelain").strip():
        return ""
    ident = []
    if not git(wt, "config", "user.name", check=False).strip():
        ident += ["-c", "user.name=Workbench Agent"]
    if not git(wt, "config", "user.email", check=False).strip():
        ident += ["-c", "user.email=agent@workbench.local"]
    git(wt, *ident, "commit", "-q", "-m", message)
    return git(wt, "rev-parse", "HEAD").strip()


def diff_files(repo: Path, base: str, head: str) -> list[dict]:
    """base..head 的文件列表：状态、增删行数。"""
    stat = git(repo, "diff", "--no-renames", "--numstat", "-z", base, head)
    names = git(repo, "diff", "--no-renames", "--name-status", "-z", base, head)
    status = {}
    parts = names.split("\0")
    for i in range(0, len(parts) - 1, 2):
        status[parts[i + 1]] = parts[i]
    files = []
    for rec in stat.split("\0"):
        if not rec:
            continue
        add, dele, path = rec.split("\t", 2)
        files.append({
            "path": path,
            "status": status.get(path, "M"),
            "additions": int(add) if add.isdigit() else 0,
            "deletions": int(dele) if dele.isdigit() else 0,
            "binary": add == "-",
        })
    return files


def diff_text(wt: Path, base: str, max_chars: int = 40000) -> str:
    """worktree 当前内容相对 base 的 diff（含未提交和新建文件），给 agent 自查用。"""
    git(wt, "add", "--intent-to-add", "--", ".", check=False)  # 让新文件出现在 diff 里
    out = git(wt, "diff", "--no-color", base)
    if len(out) > max_chars:
        out = out[:max_chars] + f"\n…（diff 过长，已截断，共 {len(out)} 字符）"
    return out or "（与基线相比没有改动）"


def decode_text(data: bytes | None) -> str:
    if data is None:
        return ""
    for enc in ("utf-8-sig", "gb18030"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")
