"""agent 任务调度：单独线程里跑一个事件循环，任务排队逐个执行。

独立线程 + 自建事件循环的原因：Windows 上 uvicorn 可能用 Selector 循环，不支持子进程；
这里显式用 Proactor，Agent SDK 启动 CLI 子进程才可靠。
"""
from __future__ import annotations

import asyncio
import json
import queue
import sys
import threading
import time
import traceback
from pathlib import Path

from sqlmodel import Session, select

from .. import config
from ..db import engine
from ..hardware.service import hardware
from ..models import AgentRun, Build, HwConfirm, Project, Requirement, ReqStatus, RunStatus, TestReport, now
from . import gitops
from .agent import run_implement
from .builder import run_build
from .events import emit as emit_event
from .test_agent import run_test


def _set(run_id: int, **fields) -> None:
    with Session(engine) as s:
        r = s.get(AgentRun, run_id)
        if r is None:
            return
        for k, v in fields.items():
            setattr(r, k, v)
        s.add(r)
        s.commit()


def _set_req(req_id: int, **fields) -> None:
    with Session(engine) as s:
        r = s.get(Requirement, req_id)
        if r is None:
            return
        for k, v in fields.items():
            setattr(r, k, v)
        r.updated_at = now()
        s.add(r)
        s.commit()


def _inherit_memory(final_build_id: int, run_id: int) -> None:
    """最终构建没有重新链接（agent 最后一次 build 已是同一份代码）时，沿用那次的内存占用。"""
    with Session(engine) as s:
        last = s.exec(
            select(Build).where(Build.run_id == run_id, Build.kind == "agent", Build.status == "passed", Build.memory != "", Build.memory != "[]")
            .order_by(Build.id.desc())  # type: ignore[union-attr]
        ).first()
        b = s.get(Build, final_build_id)
        if last and b:
            b.memory = last.memory
            s.add(b)
            s.commit()


class Runner:
    def __init__(self) -> None:
        self._q: queue.Queue[int | str | None] = queue.Queue()   # int：agent run；"release-<id>"：发布
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._current: tuple[int | str, asyncio.Task] | None = None
        self._cancel_flags: set[int | str] = set()

    # ------------------------------------------------------------ 生命周期
    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._recover()
        self._thread = threading.Thread(target=self._thread_main, name="agent-runner", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._q.put(None)

    def _recover(self) -> None:
        """后端重启：运行中的任务标记中断；排队的重新入队。"""
        with Session(engine) as s:
            for r in s.exec(select(AgentRun).where(AgentRun.status == RunStatus.running)).all():
                r.status = RunStatus.failed
                r.error = "后端重启，任务中断"
                r.finished_at = now()
                s.add(r)
                req = s.get(Requirement, r.requirement_id)
                if req and req.status == ReqStatus.implementing:
                    req.status = ReqStatus.failed
                    s.add(req)
            for b in s.exec(select(Build).where(Build.status == "running")).all():
                b.status = "failed"
                s.add(b)
            for c in s.exec(select(HwConfirm).where(HwConfirm.status == "pending")).all():
                c.status, c.note, c.decided_at = "expired", "后端重启", now()
                s.add(c)
            s.commit()
            queued = [r.id for r in s.exec(select(AgentRun).where(AgentRun.status == RunStatus.queued).order_by(AgentRun.id)).all()]
            from ..models import Release

            from ..models import ChatSession

            for ch in s.exec(select(ChatSession).where(ChatSession.status == "running")).all():
                ch.status, ch.error = "error", "后端重启，回答中断"
                s.add(ch)
            for rel in s.exec(select(Release).where(Release.status == "running")).all():
                rel.status, rel.error, rel.finished_at = "failed", "后端重启，发布中断（检查是否已打 tag / 推送）", now()
                s.add(rel)
            s.commit()
            queued_rel = [r.id for r in s.exec(select(Release).where(Release.status == "queued").order_by(Release.id)).all()]
        for rid in queued:
            self._q.put(rid)
        for rid in queued_rel:
            self._q.put(f"release-{rid}")

    def _thread_main(self) -> None:
        loop = asyncio.ProactorEventLoop() if sys.platform == "win32" else asyncio.new_event_loop()  # type: ignore[attr-defined]
        asyncio.set_event_loop(loop)
        self._loop = loop
        loop.run_until_complete(self._main())

    async def _main(self) -> None:
        while True:
            run_id = await asyncio.to_thread(self._q.get)
            if run_id is None:
                return
            if isinstance(run_id, str):
                task = asyncio.create_task(self._execute_release(run_id))
            else:
                task = asyncio.create_task(self._execute(run_id))
            self._current = (run_id, task)
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001  _execute 内部已处理，这里兜底
                traceback.print_exc()
            finally:
                self._current = None
                self._cancel_flags.discard(run_id)

    # ------------------------------------------------------------ 对外接口
    def enqueue(self, run_id: int) -> None:
        self._q.put(run_id)

    def enqueue_release(self, release_id: int) -> None:
        self._q.put(f"release-{release_id}")

    def cancel_release(self, release_id: int) -> bool:
        key = f"release-{release_id}"
        self._cancel_flags.add(key)  # type: ignore[arg-type]
        cur = self._current
        if cur and cur[0] == key and self._loop:
            self._loop.call_soon_threadsafe(cur[1].cancel)
            return True
        return False

    def run_coro(self, coro, timeout: float = 600):
        """在 runner 的事件循环里跑一个协程并等待结果（给同步接口用，Windows 上保证 Proactor 循环）。"""
        if not self._loop:
            raise RuntimeError("runner 未启动")
        return asyncio.run_coroutine_threadsafe(coro, self._loop).result(timeout)

    async def _execute_release(self, key: str) -> None:
        from .release import execute

        rid = int(key.split("-", 1)[1])
        await execute(rid, lambda type_, **kw: emit_event(key, type_, **kw), lambda: key in self._cancel_flags)

    def cancel(self, run_id: int) -> bool:
        with Session(engine) as s:
            r = s.get(AgentRun, run_id)
            if r is None or r.status not in (RunStatus.queued, RunStatus.running):
                return False
            if r.status == RunStatus.queued:
                r.status = RunStatus.cancelled
                r.finished_at = now()
                s.add(r)
                s.commit()
                emit_event(run_id, "status", status="cancelled", text="已取消（未开始）")
                return True
        self._cancel_flags.add(run_id)
        cur = self._current
        if cur and cur[0] == run_id and self._loop:
            self._loop.call_soon_threadsafe(cur[1].cancel)
        return True

    @property
    def busy_run_id(self) -> int | str | None:
        return self._current[0] if self._current else None

    # ------------------------------------------------------------ 执行
    async def _execute(self, run_id: int) -> None:
        with Session(engine) as s:
            run = s.get(AgentRun, run_id)
            kind = run.kind if run else ""
        if kind == "test":
            await self._execute_test(run_id)
        else:
            await self._execute_impl(run_id)

    async def _execute_impl(self, run_id: int) -> None:
        with Session(engine) as s:
            run = s.get(AgentRun, run_id)
            if run is None or run.status != RunStatus.queued:
                return
            req = s.get(Requirement, run.requirement_id)
            proj = s.get(Project, run.project_id)
            if req is None or proj is None:
                return
            prev = s.exec(
                select(AgentRun)
                .where(AgentRun.requirement_id == req.id, AgentRun.id < run_id, AgentRun.status == RunStatus.succeeded,
                       AgentRun.kind == "implement")
                .order_by(AgentRun.id.desc())
            ).first()
            prev_summary = prev.summary if prev else ""
            has_baseline = s.exec(select(Build).where(Build.requirement_id == req.id, Build.kind == "baseline")).first() is not None
            s.expunge_all()

        emit = lambda type_, **kw: emit_event(run_id, type_, **kw)  # noqa: E731
        cancelled = lambda: run_id in self._cancel_flags  # noqa: E731

        def phase(name: str) -> None:
            _set(run_id, phase=name)
            emit("phase", text=name)

        _set(run_id, status=RunStatus.running, started_at=now(), model=config.AGENT_MODEL if config.AGENT_MODE == "sdk" else "mock")
        _set_req(req.id, status=ReqStatus.implementing)
        emit("status", status="running", text="开始")

        repo = Path(proj.local_path).expanduser()
        try:
            if not gitops.is_repo(repo):
                raise RuntimeError(f"项目路径不是 git 仓库：{repo}")

            phase("准备工作区")
            branch = req.branch or gitops.branch_name(req.id)  # type: ignore[arg-type]
            wt = gitops.worktree_path(proj.id, req.id)  # type: ignore[arg-type]
            base = await asyncio.to_thread(gitops.ensure_worktree, repo, wt, branch, proj.default_branch or "HEAD")
            if not req.base_commit:
                req.base_commit = base
            _set_req(req.id, branch=branch, base_commit=req.base_commit)
            emit("info", text=f"分支 {branch}，基线 {req.base_commit[:10]}，工作区 {wt}")

            cmd = proj.build_command.strip()

            def do_build(kind: str):
                def _b():
                    head = gitops.git(wt, "rev-parse", "HEAD", check=False).strip()
                    focus = [] if kind == "baseline" else gitops.changed_files_since(wt, req.base_commit)
                    r = run_build(project_id=proj.id, cwd=wt, command=cmd, kind=kind, requirement_id=req.id,
                                  run_id=run_id, commit=head, focus_paths=focus, cancelled=cancelled)
                    emit("build", build_id=r.build_id, kind=kind, passed=r.passed, warnings=r.warnings,
                         changed_warnings=len(r.changed_warning_lines), errors=r.errors,
                         duration_s=r.duration_s, memory=r.memory)
                    return r
                return _b

            if cmd and not has_baseline:
                phase("基线构建")
                await asyncio.to_thread(do_build("baseline"))

            phase("agent 修改代码")
            res = await run_implement(
                run_id=run_id, req=req, proj=proj, wt=wt, base_commit=req.base_commit,
                feedback=run.feedback, prev_summary=prev_summary, emit=emit,
                build=do_build("agent") if cmd else None,
            )
            _set(run_id, summary=res.summary, cost_usd=res.cost_usd, num_turns=res.num_turns, session_id=res.session_id)
            if res.is_error:
                raise RuntimeError(f"agent 执行失败：{res.error}")

            phase("规范换行和编码")
            changed = await asyncio.to_thread(gitops.changed_paths, wt)
            fixed = await asyncio.to_thread(gitops.normalize_files, wt, req.base_commit, changed)
            if fixed:
                emit("info", text=f"已把 {len(fixed)} 个文件的换行/编码对齐到原文件：{', '.join(fixed[:10])}")

            final_ok = True
            if cmd:
                phase("最终构建")
                fr = await asyncio.to_thread(do_build("final"))
                final_ok = fr.passed
                if fr.passed and not fr.memory:
                    _inherit_memory(fr.build_id, run_id)

            phase("提交")
            title = req.title.replace("\n", " ")[:72]
            msg = f"wb: #{req.id} {title}\n\n由 Workbench 实现 agent 生成（run {run_id}）。\n\nRequirement: #{req.id}"
            commit = await asyncio.to_thread(gitops.commit_all, wt, msg)
            head = gitops.git(wt, "rev-parse", "HEAD").strip()
            if not commit and head == req.base_commit:
                raise RuntimeError("agent 没有修改任何文件")
            if commit:
                emit("info", text=f"已提交 {commit[:10]}")
            _set(run_id, commit=commit)

            if final_ok:
                _set_req(req.id, status=ReqStatus.review, head_commit=head)
                _set(run_id, status=RunStatus.succeeded, finished_at=now(), phase="完成")
                emit("status", status="succeeded", text="完成，等待你审核代码")
            else:
                _set_req(req.id, status=ReqStatus.failed, head_commit=head)
                _set(run_id, status=RunStatus.failed, finished_at=now(), phase="完成", error="最终构建失败")
                emit("status", status="failed", text="最终构建失败")
        except asyncio.CancelledError:
            with Session(engine) as s:
                r = s.get(Requirement, req.id)
                back = ReqStatus.review if r and r.head_commit else ReqStatus.pending
            _set_req(req.id, status=back)
            _set(run_id, status=RunStatus.cancelled, finished_at=now(), error="已取消")
            emit("status", status="cancelled", text="已取消")
        except Exception as e:  # noqa: BLE001
            tb = traceback.format_exc(limit=3)
            _set_req(req.id, status=ReqStatus.failed)
            _set(run_id, status=RunStatus.failed, finished_at=now(), error=str(e))
            emit("status", status="failed", text=str(e), trace=tb)


    # ------------------------------------------------------------ 上板测试
    async def _execute_test(self, run_id: int) -> None:
        with Session(engine) as s:
            run = s.get(AgentRun, run_id)
            if run is None or run.status != RunStatus.queued:
                return
            req = s.get(Requirement, run.requirement_id)
            proj = s.get(Project, run.project_id)
            if req is None or proj is None:
                return
            impl = s.exec(
                select(AgentRun).where(AgentRun.requirement_id == req.id, AgentRun.kind == "implement",
                                       AgentRun.status == RunStatus.succeeded).order_by(AgentRun.id.desc())
            ).first()
            impl_summary = impl.summary if impl else ""
            build_info = _build_info(s, req.id)  # type: ignore[arg-type]
            s.expunge_all()

        emit = lambda type_, **kw: emit_event(run_id, type_, **kw)  # noqa: E731
        cancelled = lambda: run_id in self._cancel_flags  # noqa: E731

        def phase(name: str) -> None:
            _set(run_id, phase=name)
            emit("phase", text=name)

        def confirm(target: str, value: str, reason: str) -> tuple[bool, str]:
            """建确认单，阻塞等待你在页面上处理。15 分钟没人理按拒绝处理。"""
            with Session(engine) as s:
                c = HwConfirm(run_id=run_id, requirement_id=req.id, project_id=proj.id, target=target, value=value, reason=reason)
                s.add(c)
                s.commit()
                s.refresh(c)
                cid = c.id
            emit("confirm", confirm_id=cid, target=target, value=value, reason=reason, text=f"等待人工确认：{target} = {value}")
            _set(run_id, phase=f"等待人工确认：{target} = {value}")
            deadline = time.monotonic() + 15 * 60
            while time.monotonic() < deadline:
                if cancelled():
                    _decide(cid, "expired", "任务已取消")
                    return False, "任务已取消"
                with Session(engine) as s:
                    c = s.get(HwConfirm, cid)
                    if c and c.status != "pending":
                        _set(run_id, phase="agent 上板测试")
                        return c.status == "approved", c.note
                time.sleep(0.5)
            _decide(cid, "expired", "15 分钟无人处理")
            _set(run_id, phase="agent 上板测试")
            return False, "超时无人处理，按拒绝处理"

        _set(run_id, status=RunStatus.running, started_at=now(), model=config.AGENT_MODEL if config.AGENT_MODE == "sdk" else "mock")
        _set_req(req.id, status=ReqStatus.testing)
        emit("status", status="running", text="开始上板测试")

        hw = None
        try:
            if not req.head_commit:
                raise RuntimeError("需求还没有 agent 提交的代码")
            wt = gitops.worktree_path(proj.id, req.id)  # type: ignore[arg-type]
            if not (wt / ".git").exists():
                raise RuntimeError(f"工作区不存在：{wt}（可能已被放弃）")

            phase("准备固件")
            head = gitops.git(wt, "rev-parse", "HEAD").strip()
            if head != req.head_commit:
                raise RuntimeError(f"工作区 HEAD {head[:10]} 与需求记录的提交 {req.head_commit[:10]} 不一致")
            elf, image = _find_artifact(wt, proj.artifact_path)
            if elf is None and proj.build_command.strip():
                emit("info", text="没找到固件，先构建")
                r = await asyncio.to_thread(lambda: run_build(project_id=proj.id, cwd=wt, command=proj.build_command,
                                                              kind="final", requirement_id=req.id, run_id=run_id,
                                                              commit=head, cancelled=cancelled))
                if not r.passed:
                    raise RuntimeError("构建失败，无法上板")
                elf, image = _find_artifact(wt, proj.artifact_path)
            if elf is None or image is None:
                raise RuntimeError("找不到固件（ELF）。在项目设置里填写「固件产物路径」，如 build/Debug/xxx.elf")
            emit("info", text=f"固件 {elf.relative_to(wt)}，烧录文件 {image.name}")

            phase("连接硬件")
            hw = hardware.get(proj)
            if hw.owner:
                raise RuntimeError(f"硬件正被占用：{hw.owner}")
            hw.owner = f"测试 run {run_id}（需求 #{req.id}）"
            await asyncio.to_thread(hw.ensure_connected)
            emit("info", text=f"已连接：{hw.backend.kind}")

            phase("烧录")
            msg = await asyncio.to_thread(hw.flash, image, elf)
            emit("info", text=msg)

            phase("agent 上板测试")
            changed = gitops.git(wt, "diff", "--name-only", req.base_commit, head).splitlines()
            out = await run_test(req=req, proj=proj, wt=wt, hw=hw, impl_summary=impl_summary, changed=changed, build_info=build_info,
                                 emit=emit, confirm=confirm, cancelled=cancelled)
            _set(run_id, summary=(out.report or {}).get("summary", "") or out.summary, cost_usd=out.cost_usd,
                 num_turns=out.num_turns, session_id=out.session_id)
            if out.is_error and out.report is None:
                raise RuntimeError(f"测试 agent 执行失败：{out.error}")

            report = out.report or {"verdict": "inconclusive", "summary": out.summary or "agent 没有提交报告", "items": []}
            with Session(engine) as s:
                tr = TestReport(run_id=run_id, requirement_id=req.id, project_id=proj.id, verdict=report["verdict"],
                                summary=report.get("summary", ""), items=json.dumps(report.get("items", []), ensure_ascii=False),
                                commit=head, hw_backend=hw.backend.kind, firmware=image.name)
                s.add(tr)
                s.commit()
                s.refresh(tr)
                emit("report", report_id=tr.id, verdict=tr.verdict, text=tr.summary)

            # 通过 → 待发布；不通过 → 失败；无法判定 → 留在测试中，等你人工判定
            next_status = {"pass": ReqStatus.ready, "fail": ReqStatus.failed}.get(report["verdict"], ReqStatus.testing)
            _set_req(req.id, status=next_status)
            _set(run_id, status=RunStatus.succeeded, finished_at=now(), phase="完成")
            emit("status", status="succeeded", text={
                ReqStatus.ready: "测试通过，等待你发布",
                ReqStatus.failed: "测试不通过，需要退回修改或重新测试",
            }.get(next_status, "无法自动判定，请人工验证后判定通过或不通过"))
        except asyncio.CancelledError:
            _set_req(req.id, status=ReqStatus.testing)
            _set(run_id, status=RunStatus.cancelled, finished_at=now(), error="已取消")
            emit("status", status="cancelled", text="已取消")
        except Exception as e:  # noqa: BLE001
            _set_req(req.id, status=ReqStatus.failed)
            _set(run_id, status=RunStatus.failed, finished_at=now(), error=str(e))
            emit("status", status="failed", text=str(e), trace=traceback.format_exc(limit=3))
        finally:
            _expire_pending(run_id)
            if hw is not None and hw.owner.startswith(f"测试 run {run_id}"):
                try:
                    if hw.syms is not None and hw.backend.is_connected():
                        res = await asyncio.to_thread(hw.apply_safe_state)
                        emit("safe_state", text="已恢复安全状态：\n" + "\n".join(res))
                except Exception as e:  # noqa: BLE001
                    emit("safe_state", text=f"恢复安全状态失败：{e}", is_error=True)
                hw.owner = ""


def _build_info(s: Session, req_id: int) -> str:
    """给测试 agent 的构建事实：基线和最终构建的结果、改动文件警告、内存变化。"""
    builds = s.exec(select(Build).where(Build.requirement_id == req_id).order_by(Build.id)).all()
    base = next((b for b in builds if b.kind == "baseline"), None)
    final = next((b for b in reversed(builds) if b.kind == "final"), None)
    if final is None:
        return "（没有最终构建记录）"

    def mem(b):
        return {m["region"]: m["used"] for m in json.loads(b.memory or "[]")}

    lines = [f"最终构建 #{final.id}：{'通过' if final.status == 'passed' else '失败'}，退出码 {final.exit_code}，错误 {final.errors} 条，"
             f"落在改动文件里的警告 {final.changed_warnings} 条（工作台按编译器输出逐行匹配改动文件路径统计）"]
    fm, bm = mem(final), (mem(base) if base else {})
    if fm:
        lines.append("内存：" + "；".join(f"{k} {v} B" + (f"（相对基线 {v - bm[k]:+d} B）" if k in bm else "") for k, v in fm.items()))
    if base:
        lines.append(f"基线构建 #{base.id}：{'通过' if base.status == 'passed' else '失败'}（全量编译输出警告 {base.warnings} 条，主要来自未改动的文件）")
    return "\n".join(lines)


def _find_artifact(wt: Path, artifact_path: str) -> tuple[Path | None, Path | None]:
    """返回 (ELF, 烧录文件)。烧录优先用同名 .hex。没配置路径时在 build/ 下找最新的 .elf。"""
    elf: Path | None = None
    if artifact_path.strip():
        p = wt / artifact_path.strip()
        if p.is_file():
            elf = p if p.suffix.lower() == ".elf" else (p.with_suffix(".elf") if p.with_suffix(".elf").is_file() else None)
            image = p.with_suffix(".hex") if p.with_suffix(".hex").is_file() else p
            return (elf or (p if p.suffix.lower() == ".elf" else None)), image
        return None, None
    cands = sorted((wt / "build").rglob("*.elf"), key=lambda x: x.stat().st_mtime, reverse=True) if (wt / "build").is_dir() else []
    if not cands:
        return None, None
    elf = cands[0]
    return elf, (elf.with_suffix(".hex") if elf.with_suffix(".hex").is_file() else elf)


def _decide(cid: int, status: str, note: str) -> None:
    with Session(engine) as s:
        c = s.get(HwConfirm, cid)
        if c and c.status == "pending":
            c.status, c.note, c.decided_at = status, note, now()
            s.add(c)
            s.commit()


def _expire_pending(run_id: int) -> None:
    with Session(engine) as s:
        for c in s.exec(select(HwConfirm).where(HwConfirm.run_id == run_id, HwConfirm.status == "pending")).all():
            c.status, c.note, c.decided_at = "expired", "任务已结束", now()
            s.add(c)
        s.commit()


runner = Runner()
