"""源码浏览：目录树（按需展开）、读文件、全文搜索、git 信息。只读。"""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlmodel import Session

from ..config import HIDDEN_DIRS, MAX_FILE_BYTES
from ..db import get_session
from .projects import get_project_or_404

router = APIRouter(prefix="/api/projects/{project_id}/source", tags=["source"])


def project_root(project_id: int, session: Session) -> Path:
    p = get_project_or_404(project_id, session)
    if not p.local_path:
        raise HTTPException(422, "项目没有配置本地路径")
    root = Path(p.local_path).expanduser().resolve()
    if not root.is_dir():
        raise HTTPException(422, f"本地路径不存在：{root}")
    return root


def safe_join(root: Path, rel: str) -> Path:
    """拼接相对路径，并保证结果仍在项目目录内（防 ../ 越界）。"""
    target = (root / rel.lstrip("/\\")).resolve()
    if target != root and root not in target.parents:
        raise HTTPException(400, "路径越界")
    return target


def run_git(root: Path, *args: str, timeout: float = 10) -> str:
    # 固定 UTF-8 输出，避免 Windows 上中文提交信息乱码
    cmd = ["git", "-c", "core.quotepath=off", "-c", "i18n.logOutputEncoding=utf-8", *args]
    res = subprocess.run(cmd, cwd=root, capture_output=True, timeout=timeout)
    if res.returncode not in (0, 1):  # git grep 无结果时返回 1
        raise RuntimeError(res.stderr.decode("utf-8", "replace").strip())
    return res.stdout.decode("utf-8", "replace")


def is_git_repo(root: Path) -> bool:
    return (root / ".git").exists()


@router.get("/tree")
def list_dir(project_id: int, path: str = "", session: Session = Depends(get_session)):
    root = project_root(project_id, session)
    d = safe_join(root, path)
    if not d.is_dir():
        raise HTTPException(404, "目录不存在")
    entries = []
    try:
        it = list(os.scandir(d))
    except PermissionError:
        raise HTTPException(403, "没有权限读取该目录")
    for e in it:
        if e.name in HIDDEN_DIRS:
            continue
        is_dir = e.is_dir(follow_symlinks=False)
        rel = f"{path.strip('/')}/{e.name}" if path.strip("/") else e.name
        entries.append({
            "name": e.name,
            "path": rel,
            "type": "dir" if is_dir else "file",
            "size": None if is_dir else e.stat(follow_symlinks=False).st_size,
        })
    entries.sort(key=lambda x: (x["type"] != "dir", x["name"].lower()))
    return {"path": path, "entries": entries}


@router.get("/file")
def read_file(project_id: int, path: str, session: Session = Depends(get_session)):
    root = project_root(project_id, session)
    f = safe_join(root, path)
    if not f.is_file():
        raise HTTPException(404, "文件不存在")
    size = f.stat().st_size
    if size > MAX_FILE_BYTES:
        return {"path": path, "size": size, "too_large": True, "binary": False, "content": "", "encoding": ""}
    raw = f.read_bytes()
    if b"\x00" in raw[:8192]:
        return {"path": path, "size": size, "too_large": False, "binary": True, "content": "", "encoding": ""}
    # 嵌入式工程里 GBK 编码的源文件很常见，依次尝试
    for enc in ("utf-8-sig", "gb18030"):
        try:
            content = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        enc, content = "latin-1", raw.decode("latin-1")
    eol = "CRLF" if "\r\n" in content[:65536] else "LF"
    return {
        "path": path,
        "size": size,
        "too_large": False,
        "binary": False,
        "encoding": "utf-8" if enc == "utf-8-sig" else enc,
        "eol": eol,
        "content": content,
    }


@router.get("/search")
def search(
    project_id: int,
    q: str = Query(min_length=1),
    ignore_case: bool = True,
    limit: int = Query(300, le=2000),
    session: Session = Depends(get_session),
):
    """全文搜索。git 仓库用 git grep（快，自动跳过未跟踪文件），否则逐文件扫描。"""
    root = project_root(project_id, session)
    results: list[dict] = []
    if is_git_repo(root):
        args = ["grep", "-n", "-I", "-F", "--no-color"]
        if ignore_case:
            args.append("-i")
        try:
            out = run_git(root, *args, "-e", q, timeout=15)
        except (RuntimeError, subprocess.TimeoutExpired) as e:
            raise HTTPException(500, f"搜索失败：{e}")
        for line in out.splitlines():
            parts = line.split(":", 2)
            if len(parts) < 3:
                continue
            results.append({"path": parts[0], "line": int(parts[1]), "text": parts[2][:300]})
            if len(results) >= limit:
                break
    else:
        needle = q.lower() if ignore_case else q
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in HIDDEN_DIRS]
            for name in filenames:
                fp = Path(dirpath) / name
                try:
                    if fp.stat().st_size > MAX_FILE_BYTES:
                        continue
                    text = fp.read_bytes()
                    if b"\x00" in text[:8192]:
                        continue
                    lines = text.decode("utf-8", "replace").splitlines()
                except OSError:
                    continue
                for i, ln in enumerate(lines, 1):
                    if needle in (ln.lower() if ignore_case else ln):
                        results.append({"path": fp.relative_to(root).as_posix(), "line": i, "text": ln[:300]})
                        if len(results) >= limit:
                            return {"results": results, "truncated": True}
    return {"results": results, "truncated": len(results) >= limit}


@router.get("/git")
def git_info(project_id: int, n: int = Query(30, le=200), session: Session = Depends(get_session)):
    root = project_root(project_id, session)
    if not is_git_repo(root):
        return {"is_repo": False}
    try:
        branch = run_git(root, "rev-parse", "--abbrev-ref", "HEAD").strip()
        status = run_git(root, "status", "--porcelain").splitlines()
        log = run_git(root, "log", f"-n{n}", "--date=iso-strict", "--pretty=format:%h%x1f%an%x1f%ad%x1f%s")
    except (RuntimeError, subprocess.TimeoutExpired, FileNotFoundError) as e:
        return {"is_repo": True, "error": str(e)}
    commits = []
    for line in log.splitlines():
        h, author, d, subject = (line.split("\x1f") + ["", "", "", ""])[:4]
        commits.append({"hash": h, "author": author, "date": d, "subject": subject})
    return {"is_repo": True, "branch": branch, "dirty_files": len(status), "commits": commits}
