"""执行项目的构建命令，记录日志，解析警告/错误数量和内存占用。

用线程 + subprocess 实现，不依赖事件循环类型（Windows 上 Selector 循环不支持子进程）。
"""
from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from sqlmodel import Session

from ..config import BUILD_TIMEOUT_S, BUILDS_DIR, build_env
from ..db import engine
from ..models import Build

# arm-none-eabi-ld --print-memory-usage 输出：  FLASH:  208712 B  384 KB  53.08%
MEM_RE = re.compile(r"^\s*([A-Za-z_][\w.]*):\s+(\d+(?:\.\d+)?)\s*([KMG]?B)\s+(\d+(?:\.\d+)?)\s*([KMG]?B)\s+([\d.]+)%")
# 只认编译器/链接器/CMake 的标准格式，避免把源码引用行（如 "#error ..."）算进去
WARN_RE = re.compile(r":\s*warning:|CMake Warning", re.I)
ERR_RE = re.compile(r":\s*(fatal )?error:|undefined reference|^FAILED:|ld returned \d+ exit status|CMake Error", re.I)
UNIT = {"B": 1, "KB": 1024, "MB": 1024**2, "GB": 1024**3}


def build_log_path(build_id: int) -> Path:
    return BUILDS_DIR / f"{build_id}.log"


def decode_line(raw: bytes) -> str:
    for enc in ("utf-8", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1")


@dataclass
class BuildResult:
    build_id: int
    passed: bool
    exit_code: int | None
    duration_s: float
    warnings: int
    errors: int
    memory: list[dict]
    error_lines: list[str] = field(default_factory=list)
    tail: list[str] = field(default_factory=list)
    changed_warning_lines: list[str] = field(default_factory=list)


def _kill_tree(proc: subprocess.Popen) -> None:
    try:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        proc.kill()


def run_build(
    *,
    project_id: int,
    cwd: Path,
    command: str,
    kind: str,
    requirement_id: int | None = None,
    run_id: int | None = None,
    commit: str = "",
    focus_paths: list[str] | None = None,
    cancelled: Callable[[], bool] = lambda: False,
) -> BuildResult:
    """focus_paths：本需求改动过的文件（相对仓库根目录），用来挑出落在这些文件里的警告。"""
    focus = [p.replace("\\", "/") for p in (focus_paths or [])]
    with Session(engine) as s:
        b = Build(project_id=project_id, requirement_id=requirement_id, run_id=run_id, kind=kind, commit=commit, command=command)
        s.add(b)
        s.commit()
        s.refresh(b)
        build_id = b.id
    assert build_id is not None

    t0 = time.monotonic()
    warnings = errors = 0
    memory: list[dict] = []
    error_lines: list[str] = []
    changed_warning_lines: list[str] = []
    tail: list[str] = []
    exit_code: int | None = None
    log_path = build_log_path(build_id)

    with open(log_path, "w", encoding="utf-8", newline="\n") as log:
        log.write(f"$ {command}\n")
        log.flush()
        kwargs: dict = {}
        if sys.platform == "win32":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True
        proc = subprocess.Popen(
            command,
            shell=True,
            cwd=cwd,
            env=build_env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            **kwargs,
        )
        assert proc.stdout is not None
        try:
            for raw in iter(proc.stdout.readline, b""):
                line = decode_line(raw).rstrip("\r\n")
                log.write(line + "\n")
                log.flush()
                if WARN_RE.search(line):
                    warnings += 1
                    loc = line.split(":", 1)[0].replace("\\", "/") if ":" in line else ""
                    # Windows 路径带盘符（C:/...），取到第二个冒号之前
                    if len(loc) == 1 and line[1:3] in (":\\", ":/"):
                        loc = line[: line.find(":", 2)].replace("\\", "/")
                    if loc and any(loc.endswith("/" + f) or loc == f for f in focus):
                        changed_warning_lines.append(line)
                if ERR_RE.search(line) and not WARN_RE.search(line):
                    errors += 1
                    if len(error_lines) < 40:
                        error_lines.append(line)
                m = MEM_RE.match(line)
                if m:
                    used = float(m.group(2)) * UNIT[m.group(3).upper()]
                    size = float(m.group(4)) * UNIT[m.group(5).upper()]
                    memory.append({"region": m.group(1), "used": int(used), "size": int(size), "percent": float(m.group(6))})
                tail.append(line)
                if len(tail) > 60:
                    tail.pop(0)
                if cancelled() or time.monotonic() - t0 > BUILD_TIMEOUT_S:
                    _kill_tree(proc)
                    log.write("\n[workbench] 构建被中止（取消或超时）\n")
                    break
            exit_code = proc.wait(timeout=30)
        except Exception as e:  # noqa: BLE001
            _kill_tree(proc)
            log.write(f"\n[workbench] 构建异常：{e}\n")
            exit_code = proc.poll()

    duration = round(time.monotonic() - t0, 1)
    passed = exit_code == 0
    with Session(engine) as s:
        b = s.get(Build, build_id)
        assert b is not None
        b.status = "passed" if passed else "failed"
        b.exit_code = exit_code
        b.duration_s = duration
        b.warnings = warnings
        b.errors = errors
        b.changed_warnings = len(changed_warning_lines)
        b.memory = json.dumps(memory)
        s.add(b)
        s.commit()
    return BuildResult(build_id, passed, exit_code, duration, warnings, errors, memory, error_lines, tail, changed_warning_lines)


def summarize_for_agent(r: BuildResult) -> str:
    """给 agent 看的精简结果：通过与否、错误行、末尾日志、内存占用。"""
    lines = [f"构建{'通过' if r.passed else '失败'}（退出码 {r.exit_code}，{r.duration_s}s，本次编译输出警告 {r.warnings} 条、错误 {r.errors} 条；增量编译只包含重新编译的文件）"]
    if r.memory:
        lines.append("内存占用：" + "；".join(f"{m['region']} {m['used']}/{m['size']} B ({m['percent']}%)" for m in r.memory))
    if r.changed_warning_lines:
        lines.append(f"你改动的文件里有 {len(r.changed_warning_lines)} 条警告（请确认不是你引入的，是的话修掉）：")
        lines += r.changed_warning_lines[:30]
    if r.error_lines:
        lines.append("错误：")
        lines += r.error_lines[:30]
    if not r.passed:
        lines.append("日志末尾：")
        lines += r.tail[-40:]
    return "\n".join(lines)
