"""agent 运行事件：每个 run 一个 JSONL 文件，前端按序号增量拉取。"""
from __future__ import annotations

import json
import threading
from datetime import datetime
from typing import Any

from ..config import RUNS_DIR

_lock = threading.Lock()


def run_log_path(run_id: int | str):
    return RUNS_DIR / f"{run_id}.jsonl"


def emit(run_id: int | str, type_: str, **data: Any) -> None:
    rec = {"ts": datetime.now().astimezone().isoformat(timespec="seconds"), "type": type_, **data}
    line = json.dumps(rec, ensure_ascii=False, default=str)
    with _lock, open(run_log_path(run_id), "a", encoding="utf-8") as f:
        f.write(line + "\n")


def read_events(run_id: int | str, after: int = 0, limit: int = 2000) -> tuple[list[dict], int]:
    """返回第 after 条之后的事件，以及新的游标。"""
    p = run_log_path(run_id)
    if not p.is_file():
        return [], after
    out: list[dict] = []
    idx = 0
    with open(p, encoding="utf-8") as f:
        for idx, line in enumerate(f, 1):
            if idx <= after:
                continue
            try:
                out.append({"seq": idx, **json.loads(line)})
            except json.JSONDecodeError:
                continue
            if len(out) >= limit:
                return out, idx
    return out, max(after, idx)
