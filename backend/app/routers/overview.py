from __future__ import annotations

import json
import platform
import shutil

from fastapi import APIRouter, Depends
from sqlmodel import Session, func, select

from .. import config
from ..db import get_session
from ..models import AgentRun, Build, HwConfirm, Project, ProjectStatus, Release, Requirement, ReqStatus, RunStatus, TestReport
from .projects import project_out
from .requirements import req_out

router = APIRouter(prefix="/api", tags=["overview"])

ACTIVE_REQ = {ReqStatus.pending, ReqStatus.implementing, ReqStatus.review, ReqStatus.testing, ReqStatus.ready}


@router.get("/overview")
def overview(session: Session = Depends(get_session)):
    projects = session.exec(select(Project)).all()
    reqs = session.exec(select(Requirement).order_by(Requirement.updated_at.desc())).all()

    by_status = {s.value: 0 for s in ReqStatus}
    for r in reqs:
        by_status[r.status.value] += 1

    focus = next((p for p in projects if p.focus), None)
    if focus is None:
        active = [p for p in projects if p.status == ProjectStatus.active]
        focus = max(active, key=lambda p: p.updated_at) if active else None

    agent_running = session.exec(
        select(func.count()).select_from(AgentRun).where(AgentRun.status.in_([RunStatus.queued, RunStatus.running]))  # type: ignore[attr-defined]
    ).one()
    titles = {r.id: r.title for r in reqs}
    recent_builds = []
    for b in session.exec(select(Build).where(Build.kind == "final").order_by(Build.id.desc()).limit(5)).all():  # type: ignore[union-attr]
        recent_builds.append({
            "id": b.id, "status": b.status, "requirement_id": b.requirement_id,
            "title": titles.get(b.requirement_id, ""), "created_at": b.created_at,
            "warnings": b.warnings, "memory": json.loads(b.memory) if b.memory else [],
        })

    pending_confirms = session.exec(select(func.count()).select_from(HwConfirm).where(HwConfirm.status == "pending")).one()
    recent_reports = [
        {"id": r.id, "requirement_id": r.requirement_id, "title": titles.get(r.requirement_id, ""), "verdict": r.verdict,
         "hw_backend": r.hw_backend, "created_at": r.created_at}
        for r in session.exec(select(TestReport).order_by(TestReport.id.desc()).limit(5)).all()  # type: ignore[union-attr]
    ]
    return {
        "pending_confirms": pending_confirms,
        "recent_reports": recent_reports,
        "project_count": len(projects),
        "active_project_count": sum(p.status == ProjectStatus.active for p in projects),
        "req_by_status": by_status,
        "open_req_count": sum(r.status in ACTIVE_REQ for r in reqs),
        "open_bug_count": sum(r.status in ACTIVE_REQ and r.kind.value == "bug" for r in reqs),
        "awaiting_me": by_status["review"] + by_status["ready"] + by_status["failed"] + pending_confirms,
        "focus_project": project_out(focus, session) if focus else None,
        "recent_requirements": [req_out(r, session) for r in reqs[:8]],
        "agent_running": agent_running,
        "recent_builds": recent_builds,
        "recent_releases": [
            {"id": r.id, "tag": r.tag, "status": r.status, "url": r.url, "pushed": r.pushed, "project_id": r.project_id,
             "created_at": r.created_at}
            for r in session.exec(select(Release).order_by(Release.id.desc()).limit(5)).all()  # type: ignore[union-attr]
        ],
    }


def _hw_summary() -> list[dict]:
    from ..hardware.service import hardware

    out = []
    for pid, sess in list(hardware._sessions.items()):
        try:
            info = sess.backend.info()
        except Exception:  # noqa: BLE001
            info = {"kind": "?", "connected": False}
        out.append({"project_id": pid, "kind": info.get("kind"), "connected": info.get("connected"), "owner": sess.owner})
    return out


def _sync_summary() -> dict:
    from ..services.sync import settings

    sy = settings()
    return {"configured": bool(sy.get("url") and sy.get("token")), "enabled": bool(sy.get("enabled")),
            "last_at": sy.get("last_at"), "last_error": sy.get("last_error", "")}


def _mask(url: str) -> str:
    return url.split("?")[0] if url else ""


@router.get("/system/status")
def system_status():
    """环境状态。J-Link / 板子在第三期接入硬件服务后才有真实值。"""
    path = config.build_env()["PATH"]
    from ..services.runner import runner

    return {
        "backend": "online",
        "host": platform.node(),
        "os": platform.system(),
        "version": config.APP_VERSION,
        "frozen": config.FROZEN,
        "tools": {
            "git": shutil.which("git", path=path) is not None,
            "cmake": shutil.which("cmake", path=path) is not None,
            "ninja": shutil.which("ninja", path=path) is not None,
            "arm_gcc": shutil.which("arm-none-eabi-gcc", path=path) is not None,
            "gh": shutil.which("gh", path=path) is not None,
        },
        "agent": {
            "mode": config.AGENT_MODE,
            "model": config.AGENT_MODEL,
            "base_url": _mask(config.ANTHROPIC_BASE_URL),
            "api_key_set": bool(config.ANTHROPIC_API_KEY),
            "busy_run_id": runner.busy_run_id,
        },
        "token_required": bool(config.TOKEN),
        "sync": _sync_summary(),
        "hardware": _hw_summary(),
    }
