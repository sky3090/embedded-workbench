"""删除项目 / 需求 / 实验（连同关联数据）。页面上的删除和同步收到的远程删除都走这里。

tombstone=True（本机删除）：已经同步过的数据记一条墓碑，下次同步时让服务器也删掉。
远程删除时 tombstone=False（服务器上已经是删除状态）。
"""
from __future__ import annotations

from sqlmodel import Session, select

from ..models import AgentRun, Build, ChatSession, Experiment, HwConfirm, Project, Release, Requirement, SyncTombstone, TestReport


class RemovalBlocked(RuntimeError):
    pass


def _tomb(s: Session, kind: str, row) -> None:
    if row.sync_uid and row.sync_rev > 0:
        s.add(SyncTombstone(kind=kind, uid=row.sync_uid, rev=row.sync_rev))


def remove_requirement(s: Session, r: Requirement, tombstone: bool = True) -> None:
    from ..routers.runs import _active_run, cleanup_requirement

    if _active_run(r.id, s):
        raise RemovalBlocked("agent 还在运行，先取消")
    p = s.get(Project, r.project_id)
    if p:
        cleanup_requirement(r, p)
    for m in (HwConfirm, TestReport, Build):
        for row in s.exec(select(m).where(m.requirement_id == r.id)).all():
            s.delete(row)
    for row in s.exec(select(AgentRun).where(AgentRun.requirement_id == r.id)).all():
        s.delete(row)
    if tombstone:
        _tomb(s, "requirement", r)
    s.delete(r)


def remove_experiment(s: Session, e: Experiment, tombstone: bool = True) -> None:
    if tombstone:
        _tomb(s, "experiment", e)
    s.delete(e)


def remove_project(s: Session, p: Project, tombstone: bool = True) -> None:
    from ..analysis.watch import watches
    from ..routers.runs import _active_run, cleanup_requirement

    reqs = s.exec(select(Requirement).where(Requirement.project_id == p.id)).all()
    if any(_active_run(r.id, s) for r in reqs):
        raise RemovalBlocked("有 agent 还在运行，先取消")
    for r in reqs:
        cleanup_requirement(r, p)
    watches.stop(p.id)  # type: ignore[arg-type]
    if tombstone:
        _tomb(s, "project", p)
        for r in reqs:
            _tomb(s, "requirement", r)
        for e in s.exec(select(Experiment).where(Experiment.project_id == p.id)).all():
            _tomb(s, "experiment", e)
    for model in (HwConfirm, TestReport, Build, AgentRun, Release, ChatSession, Experiment):
        for row in s.exec(select(model).where(model.project_id == p.id)).all():
            s.delete(row)
    s.flush()
    for r in reqs:
        s.delete(r)
    s.delete(p)
