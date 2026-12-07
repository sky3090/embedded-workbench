"""AI 助手：按项目对话。只读源码 + 查询工作台数据 + 起草需求（由你确认后才创建）。

每轮对话是一次 Agent SDK 会话，用 resume 接上一轮的上下文；在 runner 的事件循环里并发执行，
不占用 agent 任务队列（不会排在长时间的实现/测试任务后面）。
"""
from __future__ import annotations

import asyncio
import json
import warnings
from pathlib import Path

from sqlmodel import Session, select

from .. import config
from ..db import engine
from ..models import AgentRun, Build, ChatSession, Project, Requirement, RunStatus, TestReport, now
from . import gitops
from .agent import _project_memory, _short, _tool_input_brief
from .events import emit as emit_event

SYSTEM_PROMPT = """你是嵌入式软件工程师的工作台助手，熟悉 MCU 驱动、电机控制（FOC）、CANopen/CiA402、实时系统。

能力：
- 只读访问当前项目的源码（Read / Glob / Grep）。看到的是工程师本地工作区，可能包含未提交的改动。
- 用 wb 工具查询工作台数据：需求列表、需求详情（实现 agent 的总结、测试报告、改动文件、构建结果）。
- 用 draft_requirement 起草需求或缺陷；草稿会显示给工程师，由他确认后才创建，你不能直接创建。

要求：
- 用中文回答，先给结论再给依据。涉及代码时先读代码再回答，引用具体位置（文件:行号）。
- 不确定就说不确定，不要编造寄存器、宏、函数名或数值。
- 只有工程师明确要把讨论变成需求时才调用 draft_requirement；验收标准要写成可测量的条件。
- 你没有命令行，不能改代码，不能上板。
"""


def chat_key(chat_id: int) -> str:
    return f"chat-{chat_id}"


def _req_brief(r: Requirement) -> dict:
    return {"id": r.id, "kind": r.kind.value, "title": r.title, "status": r.status.value, "priority": r.priority.value,
            "branch": r.branch, "updated_at": r.updated_at.isoformat(timespec="minutes") if r.updated_at else ""}


def tool_list_requirements(project_id: int | None, status: str | None) -> str:
    with Session(engine) as s:
        q = select(Requirement)
        if project_id:
            q = q.where(Requirement.project_id == project_id)
        rows = s.exec(q.order_by(Requirement.id.desc()).limit(100)).all()  # type: ignore[union-attr]
        out = [_req_brief(r) for r in rows if not status or r.status.value == status]
    return json.dumps(out, ensure_ascii=False) if out else "没有符合条件的需求"


def tool_get_requirement(req_id: int) -> str:
    with Session(engine) as s:
        r = s.get(Requirement, req_id)
        if not r:
            return f"需求 #{req_id} 不存在"
        d = _req_brief(r) | {"description": r.description, "acceptance": r.acceptance, "base_commit": r.base_commit[:10],
                             "head_commit": r.head_commit[:10]}
        runs = s.exec(select(AgentRun).where(AgentRun.requirement_id == req_id).order_by(AgentRun.id.desc())).all()  # type: ignore[union-attr]
        d["runs"] = [{"id": x.id, "kind": x.kind, "status": x.status.value, "error": x.error[:300],
                      "summary": x.summary[:3000]} for x in runs[:4]]
        rep = s.exec(select(TestReport).where(TestReport.requirement_id == req_id).order_by(TestReport.id.desc())).first()  # type: ignore[union-attr]
        if rep:
            d["latest_report"] = {"verdict": rep.verdict, "backend": rep.hw_backend, "summary": rep.summary,
                                  "items": json.loads(rep.items or "[]")}
        builds = s.exec(select(Build).where(Build.requirement_id == req_id).order_by(Build.id.desc())).all()  # type: ignore[union-attr]
        d["builds"] = [{"id": b.id, "kind": b.kind, "status": b.status, "errors": b.errors, "changed_warnings": b.changed_warnings,
                        "memory": json.loads(b.memory or "[]")} for b in builds[:5]]
        p = s.get(Project, r.project_id)
    if p and r.base_commit and r.head_commit:
        try:
            d["changed_files"] = gitops.diff_files(Path(p.local_path).expanduser(), r.base_commit, r.head_commit)
        except gitops.GitError:
            pass
    return json.dumps(d, ensure_ascii=False, default=str)


class ChatManager:
    def __init__(self) -> None:
        self._tasks: dict[int, asyncio.Future] = {}

    def is_running(self, chat_id: int) -> bool:
        f = self._tasks.get(chat_id)
        return bool(f and not f.done())

    def start(self, chat_id: int, text: str) -> None:
        from .runner import runner

        if runner._loop is None:
            raise RuntimeError("runner 未启动")
        fut = asyncio.run_coroutine_threadsafe(self._turn(chat_id, text), runner._loop)
        self._tasks[chat_id] = fut

    def cancel(self, chat_id: int) -> bool:
        f = self._tasks.get(chat_id)
        if f and not f.done():
            f.cancel()
            return True
        return False

    async def _turn(self, chat_id: int, text: str) -> None:
        emit = lambda type_, **kw: emit_event(chat_key(chat_id), type_, **kw)  # noqa: E731
        with Session(engine) as s:
            chat = s.get(ChatSession, chat_id)
            if chat is None:
                return
            chat.status = "running"
            chat.error = ""
            if chat.title == "新对话":
                chat.title = text.strip().splitlines()[0][:40] or "新对话"
            chat.updated_at = now()
            s.add(chat)
            s.commit()
            # 提交后对象会过期：提交之后再读字段、加载项目，然后再分离
            resume = chat.sdk_session_id
            proj = s.get(Project, chat.project_id) if chat.project_id else None
            s.expunge_all()
        try:
            if config.AGENT_MODE == "mock":
                await self._mock(text, emit, proj)
                session_id, cost = "mock", 0.0
            else:
                session_id, cost = await self._sdk(chat_id, text, proj, resume, emit)
            with Session(engine) as s:
                c = s.get(ChatSession, chat_id)
                if c:
                    c.status = "idle"
                    c.sdk_session_id = session_id or c.sdk_session_id
                    c.cost_usd += cost
                    c.updated_at = now()
                    s.add(c)
                    s.commit()
        except asyncio.CancelledError:
            emit("status", status="cancelled", text="已停止")
            self._set(chat_id, "idle", "")
        except Exception as e:  # noqa: BLE001
            emit("status", status="failed", text=f"{type(e).__name__}: {e}")
            self._set(chat_id, "error", str(e))

    @staticmethod
    def _set(chat_id: int, status: str, error: str) -> None:
        with Session(engine) as s:
            c = s.get(ChatSession, chat_id)
            if c:
                c.status, c.error, c.updated_at = status, error, now()
                s.add(c)
                s.commit()

    async def _mock(self, text: str, emit, proj: Project | None) -> None:
        await asyncio.sleep(0.2)
        emit("info", text=f"[mock] 项目：{proj.name if proj else '无'}，路径：{proj.local_path if proj else '-'}")
        emit("tool_use", name="mcp__wb__list_requirements", input={})
        emit("tool_result", is_error=False, text=tool_list_requirements(None, None)[:500])
        emit("text", text=f"[mock] 收到：{text}")
        if "需求" in text:
            emit("draft", draft={"kind": "feature", "title": f"[mock] {text[:30]}", "description": text,
                                 "acceptance": "- 编译通过", "priority": "P2"})

    async def _sdk(self, chat_id: int, text: str, proj: Project | None, resume: str, emit) -> tuple[str, float]:
        from claude_agent_sdk import (
            AssistantMessage, ClaudeAgentOptions, ClaudeSDKClient, PermissionResultDeny, ResultMessage, TextBlock,
            ThinkingBlock, ToolResultBlock, ToolUseBlock, UserMessage, create_sdk_mcp_server, tool,
        )

        warnings.filterwarnings("ignore", message="can_use_tool will not be invoked")
        pid = proj.id if proj else None

        def wrap(fn):
            async def h(args: dict) -> dict:
                try:
                    return {"content": [{"type": "text", "text": await asyncio.to_thread(fn, args)}]}
                except Exception as e:  # noqa: BLE001
                    return {"content": [{"type": "text", "text": f"出错：{e}"}], "is_error": True}
            return h

        t_list = tool("list_requirements", "列出工作台里的需求/缺陷（当前项目），可按状态过滤：pending/implementing/review/testing/ready/released/failed/closed", {
            "type": "object", "properties": {"status": {"type": "string"}}})(wrap(lambda a: tool_list_requirements(pid, a.get("status"))))
        t_get = tool("get_requirement", "查看一个需求的详情：描述、验收标准、实现 agent 总结、最新测试报告、构建结果、改动文件", {
            "type": "object", "properties": {"id": {"type": "integer"}}, "required": ["id"]})(wrap(lambda a: tool_get_requirement(int(a["id"]))))

        async def draft_h(args: dict) -> dict:
            d = {k: args.get(k, "") for k in ("kind", "title", "description", "acceptance", "priority")}
            d["kind"] = d["kind"] if d["kind"] in ("feature", "bug") else "feature"
            d["priority"] = d["priority"] if d["priority"] in ("P0", "P1", "P2", "P3") else "P2"
            emit("draft", draft=d)
            return {"content": [{"type": "text", "text": "草稿已展示给工程师，由他确认后创建。"}]}

        t_draft = tool("draft_requirement", "起草一个需求或缺陷，展示给工程师确认（不会直接创建）", {
            "type": "object",
            "properties": {"kind": {"type": "string", "enum": ["feature", "bug"]}, "title": {"type": "string"},
                           "description": {"type": "string"}, "acceptance": {"type": "string", "description": "可测量的验收标准，一行一条"},
                           "priority": {"type": "string", "enum": ["P0", "P1", "P2", "P3"]}},
            "required": ["kind", "title", "description", "acceptance"]})(draft_h)

        tools_ = [t_list, t_get, t_draft]
        server = create_sdk_mcp_server("wb", tools=tools_)
        file_tools = ["Read", "Glob", "Grep"] if proj and proj.local_path and Path(proj.local_path).expanduser().is_dir() else []

        async def deny(name: str, _inp: dict, _ctx):
            return PermissionResultDeny(message="助手只能读代码和使用 wb 工具")

        env = {"PATH": config.build_env()["PATH"]}
        if config.ANTHROPIC_BASE_URL:
            env["ANTHROPIC_BASE_URL"] = config.ANTHROPIC_BASE_URL
        if config.ANTHROPIC_API_KEY:
            env["ANTHROPIC_API_KEY"] = config.ANTHROPIC_API_KEY
        cwd = Path(proj.local_path).expanduser() if file_tools else config.DATA_DIR
        sys_prompt = SYSTEM_PROMPT + (f"\n\n当前项目：{proj.name}" + (f"，芯片 {proj.mcu}" if proj.mcu else "") if proj else "\n\n当前没有选项目。")
        if file_tools:
            sys_prompt += _project_memory(cwd)
        options = ClaudeAgentOptions(
            tools=file_tools, allowed_tools=file_tools + [f"mcp__wb__{t.name}" for t in tools_],
            mcp_servers={"wb": server}, strict_mcp_config=True, can_use_tool=deny, system_prompt=sys_prompt,
            cwd=str(cwd), setting_sources=[], model=config.AGENT_MODEL or None, max_turns=40, env=env,
            resume=resume or None,
        )
        session_id, cost = "", 0.0
        async with ClaudeSDKClient(options=options) as client:
            await client.query(text)
            async for msg in client.receive_response():
                if isinstance(msg, AssistantMessage):
                    for b in msg.content:
                        if isinstance(b, TextBlock) and b.text.strip():
                            emit("text", text=b.text)
                        elif isinstance(b, ThinkingBlock) and getattr(b, "thinking", "").strip():
                            emit("thinking", text=_short(b.thinking, 2000))
                        elif isinstance(b, ToolUseBlock):
                            emit("tool_use", name=b.name, input=_tool_input_brief(b.name, b.input or {}))
                elif isinstance(msg, UserMessage) and isinstance(msg.content, list):
                    for b in msg.content:
                        if isinstance(b, ToolResultBlock):
                            c = b.content
                            if isinstance(c, list):
                                c = "\n".join(x.get("text", "") for x in c if isinstance(x, dict))
                            emit("tool_result", is_error=bool(b.is_error), text=_short(c or "", 2000))
                elif isinstance(msg, ResultMessage):
                    session_id, cost = msg.session_id, msg.total_cost_usd or 0.0
                    if msg.is_error:
                        emit("status", status="failed", text=f"{msg.subtype}: {'; '.join(msg.errors or [])}")
                    emit("result", num_turns=msg.num_turns, cost_usd=cost, duration_ms=msg.duration_ms, is_error=msg.is_error)
        return session_id, cost


chats = ChatManager()
