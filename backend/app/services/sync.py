"""和 VPS 同步服务（sync_server）同步：项目设置、需求、实验记录。

只同步这三类数据的内容，**不同步代码、diff、构建 / 测试 / agent 记录**；项目的本机字段（仓库路径、J-Link 序列号、
硬件后端、是否重点）也不同步，每台电脑自己填。

流程（每次同步）：
  1. 拉取服务器上 seq 之后的变更：本机没改过就直接覆盖；本机也改过 → 记为冲突，等人选
  2. 推送本机改过的（内容摘要和上次同步时不同）和本机删除的（墓碑）；服务器版本已经变了 → 冲突
冲突在「环境 → 数据同步」里逐条选：用服务器的 / 用本机的。服务器保留所有历史版本。
"""
from __future__ import annotations

import hashlib
import json
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import date, datetime, timezone
from enum import Enum
from typing import Any

from sqlmodel import Session, select

from .. import config
from ..db import engine
from ..models import Experiment, Project, ProjectBase, Requirement, SyncTombstone

PROJECT_LOCAL = {"local_path", "jlink_serial", "hw_backend", "focus"}   # 每台电脑自己的设置，不同步
REQ_FIELDS = ("kind", "title", "description", "acceptance", "priority", "status")
EXP_FIELDS = ("title", "conclusion", "notes", "tags", "watch_log")
EXP_JSON = ("firmware", "switches", "measurements")
MODELS = {"project": Project, "requirement": Requirement, "experiment": Experiment}


class SyncError(RuntimeError):
    pass


def _plain(v: Any) -> Any:
    if isinstance(v, Enum):
        return v.value
    if isinstance(v, datetime):
        # 统一成 UTC、精确到秒：数据库读回来的时区写法可能不同，不统一的话摘要会变，被误认为改过
        v = v if v.tzinfo else v.replace(tzinfo=timezone.utc)
        return v.astimezone(timezone.utc).isoformat(timespec="seconds")
    if isinstance(v, date):
        return v.isoformat()
    return v


def _digest(payload: dict) -> str:
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str).encode()).hexdigest()[:32]


# ---------------------------------------------------------------- 本地记录 ⇄ 同步内容


def payload(s: Session, kind: str, row) -> dict:
    if kind == "project":
        return {k: _plain(getattr(row, k)) for k in ProjectBase.model_fields if k not in PROJECT_LOCAL}
    if kind == "requirement":
        p = s.get(Project, row.project_id)
        d = {k: _plain(getattr(row, k)) for k in REQ_FIELDS}
        d["project"] = p.sync_uid if p else ""
        d["created_at"] = _plain(row.created_at)
        return d
    p = s.get(Project, row.project_id)
    d = {k: getattr(row, k) for k in EXP_FIELDS}
    for k in EXP_JSON:
        try:
            d[k] = json.loads(getattr(row, k) or "null")
        except ValueError:
            d[k] = None
    d["project"] = p.sync_uid if p else ""
    d["created_at"] = _plain(row.created_at)
    return d


def _project_by_uid(s: Session, uid: str) -> Project | None:
    return s.exec(select(Project).where(Project.sync_uid == uid)).first() if uid else None


def apply(s: Session, kind: str, row, data: dict) -> bool:
    """把服务器上的内容写到本地记录（row 为 None 时新建）。依赖的项目还没同步下来时返回 False（稍后重试）。"""
    from ..models import Priority, ProjectStatus, ReqKind, ReqStatus

    if kind == "project":
        row = row or Project(name=data.get("name") or "未命名")
        for k in ProjectBase.model_fields:
            if k in PROJECT_LOCAL or k not in data:
                continue
            v = data[k]
            if k == "status":
                v = ProjectStatus(v)
            elif k == "due_date":
                v = date.fromisoformat(v) if v else None
            setattr(row, k, v)
    else:
        p = _project_by_uid(s, data.get("project", ""))
        if p is None:
            return False
        if kind == "requirement":
            row = row or Requirement(project_id=p.id, title=data.get("title") or "")  # type: ignore[arg-type]
            row.project_id = p.id
            for k in REQ_FIELDS:
                if k in data:
                    v = data[k]
                    v = {"kind": ReqKind, "priority": Priority, "status": ReqStatus}.get(k, lambda x: x)(v)
                    setattr(row, k, v)
        else:
            row = row or Experiment(project_id=p.id, title=data.get("title") or "")  # type: ignore[arg-type]
            row.project_id = p.id
            for k in EXP_FIELDS:
                if k in data:
                    setattr(row, k, data[k] or "")
            for k in EXP_JSON:
                if k in data:
                    setattr(row, k, json.dumps(data[k] if data[k] is not None else ({} if k != "measurements" else []), ensure_ascii=False))
        if data.get("created_at") and not row.id:
            try:
                row.created_at = datetime.fromisoformat(data["created_at"])
            except ValueError:
                pass
    row.updated_at = datetime.now().astimezone()
    s.add(row)
    s.flush()
    return row


# ---------------------------------------------------------------- 设置与 HTTP


def settings() -> dict:
    return config.load_settings().get("sync") or {}


def save(**kw) -> dict:
    st = config.load_settings()
    sy = st.setdefault("sync", {})
    sy.update(kw)
    config.save_settings(st)
    return sy


def _http(method: str, path: str, body: dict | None = None, timeout: float = 30) -> dict:
    sy = settings()
    url, token = (sy.get("url") or "").rstrip("/"), sy.get("token") or ""
    if not url or not token:
        raise SyncError("还没填同步服务地址和令牌")
    req = urllib.request.Request(url + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                          "User-Agent": f"workbench/{config.APP_VERSION}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read()).get("detail", "")
        except Exception:  # noqa: BLE001
            detail = ""
        if e.code == 401:
            raise SyncError("令牌无效或已吊销（找维护者重新生成）") from e
        raise SyncError(f"同步服务返回 HTTP {e.code} {detail}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise SyncError(f"连不上同步服务 {url}：{getattr(e, 'reason', e)}") from e


def whoami() -> dict:
    return _http("GET", "/api/v1/whoami", timeout=15)


# ---------------------------------------------------------------- 同步


class Syncer:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self.running = False

    def _ensure_uids(self, s: Session) -> None:
        for M in MODELS.values():
            for row in s.exec(select(M).where(M.sync_uid == "")).all():  # type: ignore[attr-defined]
                row.sync_uid = uuid.uuid4().hex
                s.add(row)
        s.flush()

    def _find(self, s: Session, kind: str, uid: str):
        M = MODELS[kind]
        return s.exec(select(M).where(M.sync_uid == uid)).first()  # type: ignore[attr-defined]

    def _dirty(self, s: Session, kind: str, row) -> bool:
        return row.sync_hash != _digest(payload(s, kind, row))

    def run(self) -> dict:
        if not self._lock.acquire(blocking=False):
            raise SyncError("正在同步，稍等")
        self.running = True
        t0 = time.time()
        res = {"pulled": 0, "pushed": 0, "deleted": 0, "conflicts": 0, "skipped": 0}
        try:
            with Session(engine) as s:
                self._ensure_uids(s)
                s.commit()
                self._pull(s, res)
                self._push(s, res)
                s.commit()
            res["ms"] = round((time.time() - t0) * 1000)
            save(last_at=time.time(), last_error="", last_result=res)
            return res
        except Exception as e:
            save(last_at=time.time(), last_error=str(e))
            raise
        finally:
            self.running = False
            self._lock.release()

    def _pull(self, s: Session, res: dict) -> None:
        from .removal import RemovalBlocked, remove_experiment, remove_project, remove_requirement

        since = int(settings().get("last_seq") or 0)
        pending: list[dict] = []          # 依赖的项目还没到（顺序问题）：最后再试一次
        first = True
        while True:
            page = _http("GET", f"/api/v1/pull?since={since}&limit=500")
            if first and page.get("server_seq", since) < since:
                # 服务器序号比本机记的还小：服务器数据从备份恢复过（或换了库）。从头逐条对齐：
                # 本机全部标成“改过”，内容一样的推送时自动对齐（noop），不一样的变成冲突让人选
                for M in MODELS.values():
                    for row in s.exec(select(M)).all():
                        row.sync_hash = ""
                        s.add(row)
                s.commit()
                res["server_reset"] = True
                since = 0
                save(last_seq=0)
                first = False
                continue
            first = False
            for rec in page["records"]:
                if not self._apply_remote(s, rec, res, remove_project, remove_requirement, remove_experiment, RemovalBlocked):
                    pending.append(rec)
            s.commit()
            since = page["next"]
            save(last_seq=since)
            if not page["more"]:
                break
        for rec in pending:
            if not self._apply_remote(s, rec, res, remove_project, remove_requirement, remove_experiment, RemovalBlocked):
                res["skipped"] += 1
        s.commit()

    def _apply_remote(self, s, rec, res, remove_project, remove_requirement, remove_experiment, RemovalBlocked) -> bool:
        kind, uid = rec["kind"], rec["uid"]
        if kind not in MODELS:
            return True
        row = self._find(s, kind, uid)
        if row is not None and row.sync_rev == rec["rev"]:
            return True                                   # 自己推上去的回声
        if row is not None and self._dirty(s, kind, row):
            row.sync_conflict = json.dumps(rec, ensure_ascii=False)   # 两边都改了：等人选
            s.add(row)
            res["conflicts"] += 1
            return True
        if rec["deleted"]:
            if row is not None:
                try:
                    {"project": remove_project, "requirement": remove_requirement, "experiment": remove_experiment}[kind](s, row, tombstone=False)
                    res["deleted"] += 1
                except RemovalBlocked:
                    row.sync_conflict = json.dumps(rec, ensure_ascii=False)
                    s.add(row)
                    res["conflicts"] += 1
            return True
        row2 = apply(s, kind, row, rec["data"])
        if row2 is False:
            return False
        row2.sync_uid, row2.sync_rev, row2.sync_conflict = uid, rec["rev"], ""
        row2.sync_hash = _digest(payload(s, kind, row2))
        s.add(row2)
        res["pulled"] += 1
        return True

    def _push(self, s: Session, res: dict) -> None:
        items, rows = [], {}
        for kind, M in MODELS.items():
            for row in s.exec(select(M).where(M.sync_conflict == "")).all():  # type: ignore[attr-defined]
                if kind != "project" and s.get(Project, row.project_id) is None:
                    continue
                pl = payload(s, kind, row)
                if row.sync_hash == _digest(pl):
                    continue
                items.append({"kind": kind, "uid": row.sync_uid, "base_rev": row.sync_rev, "data": pl})
                rows[(kind, row.sync_uid)] = (row, _digest(pl))
        tombs = s.exec(select(SyncTombstone)).all()
        for t in tombs:
            items.append({"kind": t.kind, "uid": t.uid, "base_rev": t.rev, "deleted": True, "data": {}})
        # 项目先推，需求和实验后推（服务器不检查顺序，但别的电脑拉取时按顺序处理更顺）
        order = {"project": 0, "requirement": 1, "experiment": 2}
        items.sort(key=lambda x: (x.get("deleted", False), order[x["kind"]]))
        tomb_by = {(t.kind, t.uid): t for t in tombs}
        for i in range(0, len(items), 200):
            out = _http("POST", "/api/v1/push", {"records": items[i:i + 200]})["results"]
            for r in out:
                key = (r["kind"], r["uid"])
                if key in tomb_by:
                    if r["status"] in ("ok", "noop"):
                        res["pushed"] += 1
                    elif r.get("server") and not r["server"].get("deleted"):
                        # 本机删了，但别的电脑在这期间改过：以改过的为准，恢复到本机
                        back = apply(s, r["kind"], None, r["server"]["data"])
                        if back is not False:
                            back.sync_uid, back.sync_rev = r["uid"], r["server"]["rev"]
                            back.sync_hash = _digest(payload(s, r["kind"], back))
                            s.add(back)
                        res["conflicts"] += 1
                    s.delete(tomb_by[key])
                    continue
                row, h = rows[key]
                if r["status"] in ("ok", "noop"):
                    row.sync_rev, row.sync_hash = r["rev"], h
                    res["pushed"] += r["status"] == "ok"
                else:
                    row.sync_conflict = json.dumps(r["server"], ensure_ascii=False)
                    res["conflicts"] += 1
                s.add(row)
            s.commit()

    # ------------------------------------------------------------ 冲突
    def conflicts(self) -> list[dict]:
        out = []
        with Session(engine) as s:
            for kind, M in MODELS.items():
                for row in s.exec(select(M).where(M.sync_conflict != "")).all():  # type: ignore[attr-defined]
                    srv = json.loads(row.sync_conflict)
                    out.append({"kind": kind, "id": row.id, "title": getattr(row, "name", None) or getattr(row, "title", ""),
                                "local": payload(s, kind, row), "server": srv.get("data"), "server_deleted": srv.get("deleted", False),
                                "server_device": srv.get("device", ""), "server_rev": srv.get("rev", 0)})
        return out

    def resolve(self, kind: str, rid: int, use: str) -> None:
        from .removal import remove_experiment, remove_project, remove_requirement

        with Session(engine) as s:
            row = s.get(MODELS[kind], rid)
            if row is None or not row.sync_conflict:
                raise SyncError("没有这条冲突")
            srv = json.loads(row.sync_conflict)
            if use == "server":
                if srv.get("deleted"):
                    {"project": remove_project, "requirement": remove_requirement, "experiment": remove_experiment}[kind](s, row, tombstone=False)
                else:
                    apply(s, kind, row, srv["data"])
                    row.sync_rev, row.sync_conflict = srv["rev"], ""
                    row.sync_hash = _digest(payload(s, kind, row))
                    s.add(row)
            else:
                # 用本机的：以服务器当前版本为基础再推一次（覆盖服务器上的，服务器历史里仍保留被覆盖的版本）
                row.sync_rev, row.sync_conflict, row.sync_hash = srv["rev"], "", ""
                s.add(row)
            s.commit()

    # ------------------------------------------------------------ 状态与后台
    def status(self) -> dict:
        sy = settings()
        dirty = {"project": 0, "requirement": 0, "experiment": 0}
        conflicts = 0
        with Session(engine) as s:
            for kind, M in MODELS.items():
                for row in s.exec(select(M)).all():
                    if row.sync_conflict:
                        conflicts += 1
                    elif not row.sync_uid or self._dirty(s, kind, row):
                        dirty[kind] += 1
            tombs = len(s.exec(select(SyncTombstone)).all())
        tok = sy.get("token") or ""
        return {"url": sy.get("url", ""), "token_set": bool(tok), "token_tail": tok[-4:] if tok else "",
                "enabled": bool(sy.get("enabled")), "interval_s": int(sy.get("interval_s") or 300),
                "last_at": sy.get("last_at"), "last_error": sy.get("last_error", ""), "last_result": sy.get("last_result"),
                "last_seq": sy.get("last_seq", 0), "pending": dirty, "pending_deletes": tombs, "conflicts": conflicts,
                "running": self.running}

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="sync", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _loop(self) -> None:
        self._stop.wait(10)          # 启动后稍等再同步
        while not self._stop.is_set():
            sy = settings()
            if sy.get("enabled") and sy.get("url") and sy.get("token"):
                try:
                    self.run()
                except Exception:  # noqa: BLE001  错误已记到 last_error，页面上能看到
                    pass
            self._stop.wait(max(30, int(sy.get("interval_s") or 300)))


syncer = Syncer()
