"""实现 agent：基于 Claude Agent SDK，在需求的 worktree 里改代码并调用构建自查。

权限设计：
- 只开放 Read / Glob / Grep / Edit / Write 和两个工作台工具（build、diff），不给 Bash，
  所以 agent 不能执行任意命令、不能 git push。
- Edit / Write 只允许 worktree 内、且不在 .git 下的路径。
- 不加载任何文件系统里的 Claude 设置（setting_sources=[]），项目里的 .claude/ 钩子不会执行；
  仓库根目录的 CLAUDE.md 由工作台读出来拼进系统提示词。
"""
from __future__ import annotations

import asyncio
import json
import warnings
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .. import config
from ..models import Project, Requirement
from . import gitops
from .builder import BuildResult, summarize_for_agent

Emit = Callable[..., None]

SYSTEM_PROMPT = """你是一名资深嵌入式软件工程师，负责在一个固件仓库里实现需求或修复缺陷。代码运行在 MCU 上（多为 Cortex-M，电机控制、CANopen/CiA402 等），对实时性、中断优先级、内存布局敏感。

工作方式：
1. 先读懂相关代码再动手：用 Grep/Glob 定位，用 Read 看上下文。弄清调用关系、中断上下文、数据所在内存区域。
2. 改动要小而准，只改与需求相关的地方。保持现有代码风格、命名、注释语言（仓库里是中文注释就写中文）。
3. 不要改构建系统、链接脚本、启动文件、第三方库和自动生成的代码，除非需求明确要求。
4. 改完必须调用 build 工具编译。编译失败就根据错误修复，直到通过；不要引入新的警告。
5. 可以随时调用 diff 工具查看你相对基线的全部改动，提交前自查一遍。
6. 你没有命令行，也不能上板。不要声称做了上板测试。
7. 遇到需求描述不清、或需要硬件信息才能决定的地方，选最保守的做法，并在总结里写明假设。

完成后用中文输出总结，包含：
- 改了什么（按文件列出）以及为什么这样改
- 对实时性、中断、内存（Flash/RAM/零等待区）的影响
- 风险和你做的假设
- 针对验收标准，建议测试 agent 上板时怎么验证（读哪些变量、看什么现象）
"""


@dataclass
class AgentResult:
    summary: str
    cost_usd: float
    num_turns: int
    session_id: str
    is_error: bool
    error: str = ""


def build_prompt(req: Requirement, proj: Project, feedback: str, prev_summary: str) -> str:
    kind = "缺陷" if req.kind.value == "bug" else "需求"
    parts = [
        f"# {kind} #{req.id}：{req.title}",
        f"项目：{proj.name}" + (f"，芯片 {proj.mcu}" if proj.mcu else ""),
        f"优先级：{req.priority.value}",
        "",
        "## 描述",
        req.description.strip() or "（无）",
        "",
        "## 验收标准",
        req.acceptance.strip() or "（未填写。按描述实现，并在总结里给出你认为合理的验收方法）",
    ]
    if feedback.strip():
        parts += [
            "",
            "## 上一轮审核意见（必须逐条处理）",
            feedback.strip(),
            "",
            "当前工作区已包含你上一轮的改动（可用 diff 工具查看），请在此基础上修改。",
        ]
        if prev_summary.strip():
            parts += ["", "## 你上一轮的总结", prev_summary.strip()]
    return "\n".join(parts)


def _project_memory(wt: Path) -> str:
    for name in ("CLAUDE.md", "AGENTS.md"):
        p = wt / name
        if p.is_file():
            text = gitops.decode_text(p.read_bytes())[:20000]
            return f"\n\n# 仓库说明（{name}）\n{text}"
    return ""


def _short(v: Any, n: int = 300) -> str:
    s = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    return s if len(s) <= n else s[:n] + "…"


def _tool_input_brief(name: str, inp: dict) -> dict:
    """事件里只记关键参数，Edit/Write 的大段内容截断。"""
    keep = {}
    for k, v in inp.items():
        if k in ("old_string", "new_string", "content"):
            keep[k] = _short(v, 600)
        else:
            keep[k] = _short(v, 300)
    return keep


async def run_implement(
    *,
    run_id: int,
    req: Requirement,
    proj: Project,
    wt: Path,
    base_commit: str,
    feedback: str,
    prev_summary: str,
    emit: Emit,
    build: Callable[[], BuildResult] | None,
) -> AgentResult:
    if config.AGENT_MODE == "mock":
        return await _run_mock(req=req, wt=wt, emit=emit, build=build)
    return await _run_sdk(
        run_id=run_id, req=req, proj=proj, wt=wt, base_commit=base_commit,
        feedback=feedback, prev_summary=prev_summary, emit=emit, build=build,
    )


async def _run_mock(*, req: Requirement, wt: Path, emit: Emit, build) -> AgentResult:
    """不调用模型：写一个说明文件，跑一次构建。用于在没有 API 的情况下调试整条流水线。"""
    emit("text", text=f"[mock] 处理需求 #{req.id}：{req.title}")
    await asyncio.sleep(0.5)
    f = wt / f"WB_MOCK_REQ{req.id}.md"
    f.write_text(f"# 需求 #{req.id}\n\n{req.title}\n\n{req.description}\n", encoding="utf-8")
    emit("tool_use", name="Write", input={"file_path": str(f)})
    if build:
        emit("tool_use", name="mcp__wb__build", input={})
        r = await asyncio.to_thread(build)
        emit("tool_result", is_error=not r.passed, text=summarize_for_agent(r))
    summary = f"[mock] 新建了 {f.name}。这是模拟 agent，没有调用模型。"
    emit("text", text=summary)
    return AgentResult(summary=summary, cost_usd=0, num_turns=1, session_id="mock", is_error=False)


async def _run_sdk(
    *, run_id: int, req: Requirement, proj: Project, wt: Path, base_commit: str,
    feedback: str, prev_summary: str, emit: Emit, build,
) -> AgentResult:
    from claude_agent_sdk import (
        AssistantMessage,
        ClaudeAgentOptions,
        ClaudeSDKClient,
        PermissionResultAllow,
        PermissionResultDeny,
        ResultMessage,
        SystemMessage,
        TextBlock,
        ThinkingBlock,
        ToolResultBlock,
        ToolUseBlock,
        UserMessage,
        create_sdk_mcp_server,
        tool,
    )

    # Read/Glob/Grep 和工作台工具本来就要自动放行，SDK 对此的提示可以忽略
    warnings.filterwarnings("ignore", message="can_use_tool will not be invoked")
    wt_resolved = wt.resolve()

    @tool("build", "编译整个工程（执行项目配置的构建命令），返回是否通过、错误和内存占用。改完代码后必须调用。", {})
    async def build_tool(_args: dict) -> dict:
        if build is None:
            return {"content": [{"type": "text", "text": "项目没有配置构建命令，无法编译。请在总结里说明未经编译验证。"}]}
        r = await asyncio.to_thread(build)
        return {"content": [{"type": "text", "text": summarize_for_agent(r)}], "is_error": not r.passed}

    @tool("diff", "查看工作区相对基线（需求开始前）的全部改动，包括新建文件。", {})
    async def diff_tool(_args: dict) -> dict:
        text = await asyncio.to_thread(gitops.diff_text, wt, base_commit)
        return {"content": [{"type": "text", "text": text}]}

    server = create_sdk_mcp_server("wb", tools=[build_tool, diff_tool])

    async def can_use_tool(name: str, inp: dict, _ctx) -> PermissionResultAllow | PermissionResultDeny:
        if name in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
            fp = inp.get("file_path") or inp.get("notebook_path") or ""
            try:
                target = (wt_resolved / fp).resolve() if not Path(fp).is_absolute() else Path(fp).resolve()
            except (OSError, ValueError):
                return PermissionResultDeny(message="路径无效")
            inside = target == wt_resolved or wt_resolved in target.parents
            if not inside or ".git" in target.relative_to(wt_resolved).parts:
                emit("denied", name=name, reason=f"越界路径：{fp}")
                return PermissionResultDeny(message=f"只能修改工作区 {wt_resolved} 内的文件（.git 除外）")
            return PermissionResultAllow()
        emit("denied", name=name, reason="工具未开放")
        return PermissionResultDeny(message=f"工具 {name} 未开放。可用：Read、Glob、Grep、Edit、Write、build、diff")

    env = {"PATH": config.build_env()["PATH"]}
    if config.ANTHROPIC_BASE_URL:
        env["ANTHROPIC_BASE_URL"] = config.ANTHROPIC_BASE_URL
    if config.ANTHROPIC_API_KEY:
        env["ANTHROPIC_API_KEY"] = config.ANTHROPIC_API_KEY

    stderr_tail: list[str] = []

    def on_stderr(line: str) -> None:
        stderr_tail.append(line)
        del stderr_tail[:-30]

    options = ClaudeAgentOptions(
        tools=["Read", "Glob", "Grep", "Edit", "Write"],
        allowed_tools=["Read", "Glob", "Grep", "mcp__wb__build", "mcp__wb__diff"],
        mcp_servers={"wb": server},
        strict_mcp_config=True,
        can_use_tool=can_use_tool,
        system_prompt=SYSTEM_PROMPT + _project_memory(wt),
        cwd=str(wt),
        setting_sources=[],
        model=config.AGENT_MODEL or None,
        max_turns=config.AGENT_MAX_TURNS,
        max_budget_usd=config.AGENT_MAX_BUDGET_USD,
        env=env,
        stderr=on_stderr,
    )

    prompt = build_prompt(req, proj, feedback, prev_summary)
    emit("prompt", text=prompt, model=config.AGENT_MODEL)

    result: ResultMessage | None = None
    last_text = ""
    try:
        async with ClaudeSDKClient(options=options) as client:
            await client.query(prompt)
            async for msg in client.receive_response():
                if isinstance(msg, AssistantMessage):
                    for b in msg.content:
                        if isinstance(b, TextBlock) and b.text.strip():
                            last_text = b.text
                            emit("text", text=b.text)
                        elif isinstance(b, ThinkingBlock) and getattr(b, "thinking", "").strip():
                            emit("thinking", text=_short(b.thinking, 2000))
                        elif isinstance(b, ToolUseBlock):
                            emit("tool_use", id=b.id, name=b.name, input=_tool_input_brief(b.name, b.input or {}))
                elif isinstance(msg, UserMessage) and isinstance(msg.content, list):
                    for b in msg.content:
                        if isinstance(b, ToolResultBlock):
                            content = b.content
                            if isinstance(content, list):
                                content = "\n".join(c.get("text", "") for c in content if isinstance(c, dict))
                            emit("tool_result", id=b.tool_use_id, is_error=bool(b.is_error), text=_short(content or "", 3000))
                elif isinstance(msg, SystemMessage) and msg.subtype == "init":
                    emit("system", text="agent 会话已启动")
                elif isinstance(msg, ResultMessage):
                    result = msg
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001
        detail = "\n".join(stderr_tail[-10:])
        return AgentResult(summary=last_text, cost_usd=0, num_turns=0, session_id="", is_error=True,
                           error=f"{type(e).__name__}: {e}" + (f"\n{detail}" if detail else ""))

    if result is None:
        return AgentResult(summary=last_text, cost_usd=0, num_turns=0, session_id="", is_error=True, error="agent 没有返回结果")
    emit("result", is_error=result.is_error, subtype=result.subtype, cost_usd=result.total_cost_usd,
         num_turns=result.num_turns, duration_ms=result.duration_ms)
    err = ""
    if result.is_error:
        err = result.subtype + (": " + "; ".join(result.errors) if result.errors else "")
    return AgentResult(
        summary=(result.result or last_text or "").strip(),
        cost_usd=result.total_cost_usd or 0,
        num_turns=result.num_turns,
        session_id=result.session_id,
        is_error=result.is_error,
        error=err,
    )
