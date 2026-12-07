"""数据分析：变量监视、内存布局、实验记录。"""
from __future__ import annotations

import fnmatch
import json
import re
from collections import Counter
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session, select

from ..analysis import memmap
from ..analysis.watch import LOGS_DIR, WatchConfig, WatchError, watches
from ..config import DATA_DIR
from ..db import get_session
from ..hardware.backends import HardwareError
from ..hardware.service import hardware
from ..models import Experiment, Project, now
from ..services import gitops, version
from ..services.runner import _find_artifact

router = APIRouter(prefix="/api/analysis", tags=["analysis"])


def _project(pid: int, s: Session) -> Project:
    p = s.get(Project, pid)
    if p is None:
        raise HTTPException(404, "项目不存在")
    return p


def _hw(p: Project):
    """拿硬件会话，并确保 ELF 已加载（没加载过就用项目仓库的构建产物）。"""
    hw = hardware.get(p)
    if hw.syms is None:
        elf, _ = _find_artifact(Path(p.local_path).expanduser(), p.artifact_path)
        if elf is None:
            raise HTTPException(422, "找不到 ELF：在项目设置里填好固件产物路径，并在仓库里构建一次")
        hw.load_elf(elf)
    return hw


# ================================================================ 变量监视


@router.get("/{pid}/expand")
def expand(pid: int, path: str, s: Session = Depends(get_session)):
    """变量展开成成员（预览，让用户勾选具体字段）。"""
    hw = _hw(_project(pid, s))
    try:
        leaves = hw.syms.leaves(path, limit=128)  # type: ignore[union-attr]
    except (KeyError, ValueError) as e:
        raise HTTPException(422, str(e).strip("'\""))
    return [{"path": lf.path, "type": lf.type.describe(), "addr": f"0x{lf.addr:08X}", "size": lf.type.size} for lf in leaves]


@router.get("/{pid}/watch")
def watch_status(pid: int):
    w = watches.get(pid)
    return w.status() if w else None


class WatchBody(BaseModel):
    vars: list[str] = []
    interval_ms: int = 50
    jscope_channel: int = -1
    jscope_format: str = ""
    jscope_names: list[str] = []


@router.post("/{pid}/watch")
def watch_start(pid: int, body: WatchBody, s: Session = Depends(get_session)):
    hw = _hw(_project(pid, s))
    try:
        hw.ensure_connected()
        return watches.start(hw, WatchConfig(**body.model_dump())).status()
    except (WatchError, HardwareError) as e:
        raise HTTPException(422, str(e))


@router.delete("/{pid}/watch")
def watch_stop(pid: int):
    watches.stop(pid)
    return {"ok": True}


def _watch(pid: int):
    w = watches.get(pid)
    if w is None:
        raise HTTPException(404, "没有在监视")
    return w


@router.get("/{pid}/watch/data")
def watch_data(pid: int, mem: int = 0, jscope: int = 0, max_points: int = Query(20000, ge=100, le=200000)):
    w = _watch(pid)
    return {"state": w.state, "error": w.error, "streams": w.data({"mem": mem, "jscope": jscope}, max_points)}


@router.get("/{pid}/watch/stats")
def watch_stats(pid: int, window_s: float = Query(5.0, gt=0, le=3600)):
    return _watch(pid).stats(window_s)


class RecordBody(BaseModel):
    on: bool
    label: str = ""


@router.post("/{pid}/watch/record")
def watch_record(pid: int, body: RecordBody):
    return {"recording": _watch(pid).record(body.on, body.label)}


class WriteBody(BaseModel):
    path: str
    value: Any
    confirm: bool = False


@router.post("/{pid}/watch/write")
def watch_write(pid: int, body: WriteBody, s: Session = Depends(get_session)):
    p = _project(pid, s)
    hw = _hw(p)
    if not body.confirm:
        if hw.needs_confirm(body.path):
            raise HTTPException(409, f"需要确认：{body.path} 在项目的「功率级相关变量」里，写入可能让电机动作")
        if hw.owner:
            raise HTTPException(409, f"需要确认：硬件正被「{hw.owner}」使用，手动写入可能干扰它")
    try:
        got = hw.write_var(body.path, body.value)
    except (KeyError, ValueError) as e:
        raise HTTPException(422, str(e).strip("'\""))
    except HardwareError as e:
        raise HTTPException(502, str(e))
    return {"path": body.path, "value": got}


def _log_file(name: str) -> Path:
    f = (LOGS_DIR / name).resolve()
    if f.parent != LOGS_DIR.resolve() or not f.is_file():
        raise HTTPException(404, "文件不存在")
    return f


@router.get("/watch-logs")
def watch_logs():
    if not LOGS_DIR.is_dir():
        return []
    active = {n for w in watches.sessions.values() for n in w.recording}
    return [{"name": f.name, "size": f.stat().st_size, "mtime": f.stat().st_mtime, "active": f.name in active}
            for f in sorted(LOGS_DIR.glob("watch_*.csv"), key=lambda x: x.stat().st_mtime, reverse=True)[:200]]


@router.get("/watch-logs/{name}")
def watch_log_download(name: str):
    return FileResponse(_log_file(name), filename=name, media_type="text/csv; charset=utf-8")


@router.delete("/watch-logs/{name}")
def watch_log_delete(name: str):
    f = _log_file(name)
    if any(name in w.recording for w in watches.sessions.values()):
        raise HTTPException(409, "正在记录这个文件，先停止记录")
    f.unlink()
    return {"ok": True}


# ================================================================ 内存布局


def _current_elf(p: Project) -> Path | None:
    elf, _ = _find_artifact(Path(p.local_path).expanduser(), p.artifact_path)
    return elf


def _releases(pid: int) -> list[dict]:
    root = DATA_DIR / "releases" / f"p{pid}"
    out = []
    if root.is_dir():
        for d in root.iterdir():
            elfs = sorted(d.glob("*.elf")) if d.is_dir() else []
            if elfs:
                out.append({"version": d.name, "path": str(elfs[0]), "mtime": elfs[0].stat().st_mtime})
    return sorted(out, key=lambda x: x["mtime"], reverse=True)


def _head(repo: Path) -> tuple[str, bool]:
    if not gitops.is_repo(repo):
        return "", False
    commit = gitops.git(repo, "rev-parse", "--short", "HEAD", check=False).strip()
    dirty = bool(gitops.git(repo, "status", "--porcelain", "--untracked-files=no", check=False).strip())
    return commit, dirty


def _snapshot(p: Project, snap: str) -> dict:
    """snap：current（项目当前构建产物）、release:<版本>、或快照哈希。返回完整快照数据。"""
    try:
        if snap == "current":
            elf = _current_elf(p)
            if elf is None:
                raise HTTPException(422, "找不到 ELF：在项目设置里填好固件产物路径，并在仓库里构建一次")
            repo = Path(p.local_path).expanduser()
            commit, dirty = _head(repo)
            from datetime import datetime

            stamp = datetime.fromtimestamp(elf.stat().st_mtime).strftime("%m-%d %H:%M")
            label = f"构建 {stamp}"
            if commit:
                # ELF 比当前提交还旧：不是用当前代码编出来的，别让人误会
                ctime = int(gitops.git(repo, "log", "-1", "--format=%ct", check=False).strip() or 0)
                if ctime and elf.stat().st_mtime < ctime:
                    label += f"（早于仓库当前提交 {commit}，可能已过期）"
                    commit = ""
                else:
                    label += f"（仓库 {commit}{' 有改动' if dirty else ''}）"
            meta = memmap.snapshots.ensure(p.id, elf, label, "build", (commit + ("*" if dirty else "")) if commit else "")  # type: ignore[arg-type]
            return memmap.snapshots.load(p.id, meta["sha"])  # type: ignore[arg-type]
        if snap.startswith("release:"):
            ver = snap.split(":", 1)[1]
            rel = next((r for r in _releases(p.id) if r["version"] == ver), None)  # type: ignore[arg-type]
            if rel is None:
                raise HTTPException(404, f"没有发布版 {ver} 的 ELF")
            meta = memmap.snapshots.ensure(p.id, Path(rel["path"]), f"发布 {ver}", "release")  # type: ignore[arg-type]
            return memmap.snapshots.load(p.id, meta["sha"])  # type: ignore[arg-type]
        return memmap.snapshots.load(p.id, snap)  # type: ignore[arg-type]
    except memmap.MemmapError as e:
        raise HTTPException(422, str(e))


def _meta(d: dict) -> dict:
    return {k: d[k] for k in ("sha", "label", "source", "commit", "elf", "path", "mtime", "created", "size", "totals") if k in d}


@router.get("/{pid}/memmap/sources")
def memmap_sources(pid: int, s: Session = Depends(get_session)):
    p = _project(pid, s)
    elf = _current_elf(p)
    return {
        "current": {"path": str(elf), "mtime": elf.stat().st_mtime, "size": elf.stat().st_size} if elf else None,
        "releases": _releases(pid),
        "snapshots": memmap.snapshots.index(pid),
    }


@router.get("/{pid}/memmap")
def memmap_view(pid: int, snap: str = "current", s: Session = Depends(get_session)):
    p = _project(pid, s)
    d = _snapshot(p, snap)
    try:
        lay = memmap.layout(d, p.mem_regions, p.mem_hot_rules)
    except memmap.MemmapError as e:
        raise HTTPException(422, f"项目设置里的内存区域 / 热路径规则有误：{e}")
    return {"meta": _meta(d), **lay}


@router.get("/{pid}/memmap/symbols")
def memmap_symbols(pid: int, snap: str = "current", q: str = "", region: str = "", kind: str = "",
                   sort: str = "size", limit: int = Query(300, le=5000), s: Session = Depends(get_session)):
    p = _project(pid, s)
    d = _snapshot(p, snap)
    regions = memmap.parse_regions(p.mem_regions) if p.mem_regions.strip() else memmap.default_regions(d["sections"])
    files = d["files"]
    pat = q.strip()
    if pat and not any(c in pat for c in "*?["):
        pat = f"*{pat}*"
    rows = []
    for x in d["symbols"]:
        if kind and (x["t"] == "F") != (kind == "func"):
            continue
        f = files[x["f"]] if x["f"] >= 0 else ""
        if pat and not (fnmatch.fnmatch(x["n"].lower(), pat.lower()) or fnmatch.fnmatch(f.lower(), pat.lower())):
            continue
        r = memmap.region_of(x["a"], regions)
        if region and r != region:
            continue
        rows.append({"name": x["n"], "addr": x["a"], "size": x["s"], "kind": "func" if x["t"] == "F" else "var",
                     "file": f, "region": r})
    total = len(rows)
    rows.sort(key=(lambda r: -r["size"]) if sort == "size" else (lambda r: r["addr"]) if sort == "addr" else (lambda r: r["name"]))
    return {"total": total, "rows": rows[:limit]}


@router.get("/{pid}/memmap/diff")
def memmap_diff(pid: int, a: str, b: str = "current", s: Session = Depends(get_session)):
    p = _project(pid, s)
    da, db = _snapshot(p, a), _snapshot(p, b)
    return {"a": _meta(da), "b": _meta(db), **memmap.diff(da, db, p.mem_regions)}


@router.delete("/{pid}/memmap/snapshots/{sha}")
def memmap_delete(pid: int, sha: str):
    try:
        memmap.snapshots.delete(pid, sha)
    except memmap.MemmapError as e:
        raise HTTPException(422, str(e))
    return {"ok": True}


class LookupBody(BaseModel):
    addrs: list[str] = []         # 十六进制或十进制，也可以粘贴一段文本（自动提取 0x...）
    var: str = ""                 # 从变量读地址（如 g_stats.pc_trace），读当前目标板上的值
    snap: str = "current"


_HEX = re.compile(r"0[xX][0-9a-fA-F]+|\b[0-9a-fA-F]{8}\b")


@router.post("/{pid}/memmap/lookup")
def memmap_lookup(pid: int, body: LookupBody, s: Session = Depends(get_session)):
    p = _project(pid, s)
    d = _snapshot(p, body.snap)
    addrs: list[int] = []
    for tok in body.addrs:
        for m in _HEX.findall(tok) or ([tok] if tok.strip().isdigit() else []):
            addrs.append(int(m, 16) if not m.isdigit() or len(m) == 8 else int(m))
    source = ""
    if body.var.strip():
        hw = _hw(p)
        try:
            vals = hw.read_vars([body.var.strip()], expand_limit=512)
        except HardwareError as e:
            raise HTTPException(502, str(e))
        bad = [v["error"] for v in vals.values() if isinstance(v, dict)]
        if bad:
            raise HTTPException(422, bad[0])
        addrs += [int(v) for v in vals.values() if isinstance(v, (int, float)) and not isinstance(v, bool) and int(v) != 0]
        source = f"{body.var}（{len(vals)} 个值，已去掉 0）"
    if not addrs:
        raise HTTPException(422, "没有地址：填 0x 开头的地址，或者一个存地址的变量（如 g_stats.pc_trace）")
    rows = memmap.lookup(d, addrs[:4096], p.mem_regions)
    # 按函数汇总：哪些函数最常被打断
    cnt = Counter((r["symbol"] or f"0x{r['addr']:08X}", r["region"], r["file"]) for r in rows)
    agg = [{"symbol": k[0], "region": k[1], "file": k[2], "count": n} for k, n in cnt.most_common()]
    by_region = Counter(r["region"] or "（不在任何区域）" for r in rows)
    return {"meta": _meta(d), "source": source, "rows": rows, "by_symbol": agg, "by_region": dict(by_region)}


# ================================================================ 实验记录


def exp_out(e: Experiment) -> dict:
    d = e.model_dump()
    for k, default in (("firmware", {}), ("switches", {}), ("measurements", [])):
        try:
            d[k] = json.loads(d[k] or "null") or default
        except json.JSONDecodeError:
            d[k] = default
    return d


def read_switches(repo: Path, spec: str) -> tuple[dict[str, int | str], list[str]]:
    """按项目的「实验开关来源」读工作区里头文件的宏。返回 (宏, 提示)。"""
    out: dict[str, int | str] = {}
    notes = []
    for raw in (spec or "").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        rel, _, pats = line.partition(":") if not re.match(r"^[A-Za-z]:[\\/]", line) else (line, "", "")
        f = (repo / rel.strip()).resolve()
        try:
            f.relative_to(repo.resolve())
        except ValueError:
            notes.append(f"{rel.strip()}：不在仓库里")
            continue
        if not f.is_file():
            notes.append(f"{rel.strip()}：文件不存在")
            continue
        patterns = [x.strip() for x in pats.split(",") if x.strip()] or ["*"]
        for m in version.parse_macros(gitops.decode_text(f.read_bytes())):
            if any(fnmatch.fnmatchcase(m["name"], pt) for pt in patterns):
                out[m["name"]] = m["value"]
    return out, notes


@router.get("/{pid}/experiments/context")
def exp_context(pid: int, s: Session = Depends(get_session)):
    """新建实验时自动填：当前固件（提交、是否有改动、版本号、ELF）和开关宏的当前值。"""
    p = _project(pid, s)
    repo = Path(p.local_path).expanduser()
    fw: dict[str, Any] = {}
    if gitops.is_repo(repo):
        fw["commit"], fw["dirty"] = _head(repo)
        fw["branch"] = gitops.git(repo, "rev-parse", "--abbrev-ref", "HEAD", check=False).strip()
        if fw["dirty"]:
            fw["changed"] = [ln[3:] for ln in gitops.git(repo, "status", "--porcelain", "--untracked-files=no", check=False).splitlines()][:30]
    if p.version_file.strip() and (repo / p.version_file.strip()).is_file():
        macros = {m["name"]: m["value"] for m in version.parse_macros(gitops.decode_text((repo / p.version_file.strip()).read_bytes()))}
        if p.tag_template.strip():
            try:
                fw["version"] = version.render_tag(p.tag_template, macros)
            except Exception:  # noqa: BLE001
                pass
    elf = _current_elf(p)
    if elf:
        fw["elf"] = elf.name
        fw["elf_sha"] = memmap.file_sha(elf)
        fw["elf_mtime"] = elf.stat().st_mtime
    switches, notes = read_switches(repo, p.exp_switches)
    return {"firmware": fw, "switches": switches, "notes": notes, "configured": bool(p.exp_switches.strip())}


@router.get("/{pid}/experiments")
def exp_list(pid: int, s: Session = Depends(get_session)):
    q = select(Experiment).where(Experiment.project_id == pid).order_by(Experiment.id.desc())  # type: ignore[union-attr]
    return [exp_out(e) for e in s.exec(q).all()]


class ExpBody(BaseModel):
    title: Optional[str] = None
    firmware: Optional[dict] = None
    switches: Optional[dict] = None
    measurements: Optional[list[dict]] = None
    conclusion: Optional[str] = None
    notes: Optional[str] = None
    tags: Optional[str] = None
    watch_log: Optional[str] = None


def _apply(e: Experiment, body: ExpBody) -> None:
    for k, v in body.model_dump(exclude_unset=True).items():
        if v is None:
            continue
        if k in ("firmware", "switches", "measurements"):
            v = json.dumps(v, ensure_ascii=False)
        setattr(e, k, v)


@router.post("/{pid}/experiments", status_code=201)
def exp_create(pid: int, body: ExpBody, s: Session = Depends(get_session)):
    _project(pid, s)
    if not (body.title or "").strip():
        raise HTTPException(422, "实验要有标题")
    e = Experiment(project_id=pid, title=body.title.strip())  # type: ignore[union-attr]
    _apply(e, body)
    s.add(e)
    s.commit()
    s.refresh(e)
    return exp_out(e)


@router.patch("/experiments/{eid}")
def exp_update(eid: int, body: ExpBody, s: Session = Depends(get_session)):
    e = s.get(Experiment, eid)
    if e is None:
        raise HTTPException(404, "实验不存在")
    _apply(e, body)
    e.updated_at = now()
    s.add(e)
    s.commit()
    s.refresh(e)
    return exp_out(e)


@router.delete("/experiments/{eid}")
def exp_delete(eid: int, s: Session = Depends(get_session)):
    e = s.get(Experiment, eid)
    if e is None:
        raise HTTPException(404, "实验不存在")
    from ..services.removal import remove_experiment

    remove_experiment(s, e)
    s.commit()
    return {"ok": True}
