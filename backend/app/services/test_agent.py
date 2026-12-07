"""测试 agent：固件已由流水线烧录，agent 通过硬件工具读写变量、观察数据，对照验收标准逐条判定并提交报告。

权限：
- 代码只读（Read / Glob / Grep），不能改代码。
- 硬件只能通过 hw 工具访问；write_var 只允许白名单变量，命中“功率级变量”的写入会暂停等你确认。
"""
from __future__ import annotations

import asyncio
import json
import time
import warnings
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .. import config
from ..hardware.backends import HardwareError
from ..hardware.service import HardwareSession
from ..models import Project, Requirement
from .agent import _project_memory, _short, _tool_input_brief

Emit = Callable[..., None]
Confirm = Callable[[str, str, str], tuple[bool, str]]   # (变量, 值, 理由) -> (是否允许, 你的回复)

SYSTEM_PROMPT = """你是一名嵌入式测试工程师，负责在目标板上验证一个需求/缺陷修复是否达到验收标准。目标板是电机控制器（Cortex-M），可能连着真实电机。

已完成：固件已由工作台编译并烧录、复位运行。你可以按变量名（全局变量、结构体成员、数组元素，如 g_stats.isr_latency_us、buf[3]）读写内存。

工作方式：
1. 先读验收标准，结合实现 agent 的总结和代码（Read/Grep，只读），弄清每条标准该看哪些变量、需要什么激励。
2. 用 list_symbols 确认变量名，read_vars / watch_vars 读取和统计。需要持续观察的指标用 watch_vars，给出合理的时长和间隔。
3. 只有确实需要时才 write_var。只能写白名单变量；命中“功率级变量”的写入会暂停等人工确认，必须在 reason 里写清楚为什么要写、预期现象、风险和如何恢复。被拒绝后不要换个变量绕过，把相关条目判为无法验证。
4. 不要做可能损坏硬件的操作：不要尝试使能功率级来“看看会怎样”，不要写超出合理范围的值。
5. 只能通过读写变量验证的才判 pass/fail。需要示波器、万用表、外部设备或人工观察的，判 unknown，并写清楚人工该怎么测。
6. 如果当前是模拟后端（sim），变量值是 ELF 初值或模拟表达式，不代表真实硬件行为：可以验证流程和变量是否存在，但对时序/性能类结论要标注“模拟环境”，倾向判 unknown。
7. 最后必须调用 submit_report：每条验收标准一项，给出 result（pass / fail / unknown）和证据（读到的数值、统计、步骤）。verdict：全部 pass 才是 pass；有任何 fail 是 fail；否则 inconclusive。

用中文写报告，证据要具体到变量名和数值。
"""


@dataclass
class TestOutcome:
    __test__ = False   # 不是 pytest 测试类
    report: dict | None
    summary: str
    cost_usd: float
    num_turns: int
    session_id: str
    is_error: bool
    error: str = ""
    writes: list[str] = field(default_factory=list)


def build_prompt(req: Requirement, proj: Project, impl_summary: str, hw: HardwareSession, changed: list[str], build_info: str = "") -> str:
    st = hw.status()
    parts = [
        f"# 测试：{'缺陷' if req.kind.value == 'bug' else '需求'} #{req.id}：{req.title}",
        f"项目：{proj.name}" + (f"，芯片 {proj.mcu}" if proj.mcu else ""),
        f"硬件后端：{st['kind']}" + ("（模拟，不是真实硬件）" if st["kind"] == "sim" else "（真实 J-Link）"),
        f"固件：{st.get('elf') or '（未知）'}，分支 {req.branch} @ {req.head_commit[:10]}",
        "",
        "## 验收标准",
        req.acceptance.strip() or "（未填写，按描述给出你认为合理的验证）",
        "",
        "## 需求描述",
        req.description.strip() or "（无）",
        "",
        "## 改动的文件",
        "\n".join(f"- {c}" for c in changed) or "（无）",
        "",
        "## 工作台记录的构建结果（可作为编译类验收项的证据）",
        build_info or "（无）",
        "",
        "## 安全规则",
        "可写变量（白名单）：" + (", ".join(st["writable"]) or "（无，只能读）"),
        "写入前需人工确认的功率级变量：" + (", ".join(st["power"]) or "（无）"),
        "测试结束后工作台会自动写入安全状态：" + ("; ".join(st["safe_state"]) or "（未配置）"),
    ]
    if impl_summary.strip():
        parts += ["", "## 实现 agent 的总结（含建议的验证方法）", impl_summary.strip()[:6000]]
    return "\n".join(parts)


def _text(obj: Any) -> str:
    return obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, default=str, indent=1)


REPORT_SCHEMA = {
    "type": "object",
    "properties": {
        "verdict": {"type": "string", "enum": ["pass", "fail", "inconclusive"]},
        "summary": {"type": "string", "description": "一段话总结测试结论"},
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "criterion": {"type": "string", "description": "验收标准原文"},
                    "result": {"type": "string", "enum": ["pass", "fail", "unknown"]},
                    "evidence": {"type": "string", "description": "证据：变量、数值、步骤；unknown 时写人工如何验证"},
                },
                "required": ["criterion", "result", "evidence"],
            },
        },
    },
    "required": ["verdict", "summary", "items"],
}


class HwTools:
    """测试 agent 的硬件工具实现（同步函数，放线程里跑）。"""

    def __init__(self, hw: HardwareSession, emit: Emit, confirm: Confirm, cancelled: Callable[[], bool]):
        self.hw, self.emit, self.confirm, self.cancelled = hw, emit, confirm, cancelled
        self.report: dict | None = None
        self.writes: list[str] = []

    def list_symbols(self, pattern: str) -> str:
        res = self.hw._syms().search(pattern or "*", limit=60)
        return _text(res) if res else f"没有匹配 {pattern} 的全局变量"

    def read_vars(self, names: list[str]) -> str:
        return _text(self.hw.read_vars(names))

    def watch_vars(self, names: list[str], duration_s: float, interval_ms: int) -> str:
        if self.cancelled():
            return "已取消"
        return _text(self.hw.watch(names, duration_s, interval_ms))

    def write_var(self, name: str, value: str, reason: str) -> str:
        if not self.hw.is_writable(name):
            self.emit("denied", name="write_var", reason=f"{name} 不在可写白名单")
            return f"拒绝：{name} 不在可写白名单（{', '.join(self.hw.writable) or '白名单为空'}）。不要换变量绕过。"
        if self.hw.needs_confirm(name):
            self.emit("confirm_request", target=name, value=str(value), reason=reason)
            ok, note = self.confirm(name, str(value), reason)
            if not ok:
                self.emit("denied", name="write_var", reason=f"人工拒绝 {name} = {value}：{note}")
                return f"人工拒绝了这次写入（{note or '无说明'}）。相关验收项判为 unknown，不要再尝试。"
            self.emit("info", text=f"人工已允许 {name} = {value}" + (f"（{note}）" if note else ""))
        got = self.hw.write_var(name, value)
        self.writes.append(f"{name} = {value}")
        return f"已写入 {name} = {value}，读回 {got}"

    def reset_target(self) -> str:
        self.hw.reset()
        return "已复位，固件重新运行"

    def rtt_read(self, seconds: float) -> str:
        end = time.monotonic() + max(0.0, min(seconds, 60))
        buf = self.hw.rtt_read()
        while time.monotonic() < end and not self.cancelled():
            time.sleep(0.2)
            buf += self.hw.rtt_read()
        return buf[-8000:] or "（RTT 没有输出）"

    def wait(self, seconds: float) -> str:
        end = time.monotonic() + max(0.0, min(seconds, 120))
        while time.monotonic() < end and not self.cancelled():
            time.sleep(0.2)
        return f"等待了 {seconds} 秒"

    def submit_report(self, verdict: str, summary: str, items: list[dict]) -> str:
        items = [i for i in items if isinstance(i, dict)]
        results = [i.get("result") for i in items]
        # 保守：verdict 和逐项结果不一致时按逐项结果算
        if "fail" in results:
            verdict = "fail"
        elif verdict == "pass" and (not results or any(r != "pass" for r in results)):
            verdict = "inconclusive"
        self.report = {"verdict": verdict, "summary": summary, "items": items}
        return f"报告已提交，结论 {verdict}"


async def run_test(
    *, req: Requirement, proj: Project, wt: Path, hw: HardwareSession, impl_summary: str, changed: list[str],
    emit: Emit, confirm: Confirm, cancelled: Callable[[], bool], build_info: str = "",
) -> TestOutcome:
    tools = HwTools(hw, emit, confirm, cancelled)
    if config.AGENT_MODE == "mock":
        return await _run_mock(tools, req, emit)
    return await _run_sdk(tools, req, proj, wt, hw, impl_summary, changed, emit, build_info)


async def _run_mock(tools: HwTools, req: Requirement, emit: Emit) -> TestOutcome:
    """不调用模型：读一个变量；有功率级规则就请求一次确认；提交报告。"""
    syms = tools.hw._syms()
    name = next(iter(syms.vars), "")
    emit("tool_use", name="mcp__hw__read_vars", input={"names": name})
    r = await asyncio.to_thread(tools.read_vars, [name])
    emit("tool_result", is_error=False, text=r)
    if tools.hw.power:
        target = next((n for n in syms.vars if tools.hw.needs_confirm(n) and tools.hw.is_writable(n)), "")
        if target:
            emit("tool_use", name="mcp__hw__write_var", input={"name": target, "value": "1"})
            res = await asyncio.to_thread(tools.write_var, target, "1", "[mock] 演示功率级确认")
            emit("tool_result", is_error=False, text=res)
    items = [{"criterion": c.strip("- ").strip(), "result": "unknown", "evidence": "[mock] 模拟 agent 不做判断"}
             for c in (req.acceptance or "").splitlines() if c.strip()] or [{"criterion": "（无）", "result": "unknown", "evidence": "[mock]"}]
    tools.submit_report("inconclusive", "[mock] 模拟测试 agent，未做真实判断。", items)
    emit("tool_use", name="mcp__hw__submit_report", input={"verdict": "inconclusive"})
    return TestOutcome(tools.report, "[mock] 完成", 0, 1, "mock", False, writes=tools.writes)


async def _run_sdk(tools: HwTools, req, proj, wt: Path, hw: HardwareSession, impl_summary: str, changed, emit: Emit, build_info: str = "") -> TestOutcome:
    from claude_agent_sdk import (
        AssistantMessage, ClaudeAgentOptions, ClaudeSDKClient, PermissionResultDeny, ResultMessage, SystemMessage,
        TextBlock, ThinkingBlock, ToolResultBlock, ToolUseBlock, UserMessage, create_sdk_mcp_server, tool,
    )

    warnings.filterwarnings("ignore", message="can_use_tool will not be invoked")

    def wrap(fn, *argnames):
        async def handler(args: dict) -> dict:
            try:
                text = await asyncio.to_thread(fn, *[args.get(a) for a in argnames])
                return {"content": [{"type": "text", "text": text}]}
            except (HardwareError, KeyError, ValueError) as e:
                return {"content": [{"type": "text", "text": f"出错：{str(e).strip(chr(39))}"}], "is_error": True}
        return handler

    names_schema = {"type": "array", "items": {"type": "string"}, "description": "变量路径，如 g_stats.isr_latency_us、buf[3]、整个结构体名"}
    t_list = tool("list_symbols", "按名字搜索全局变量（支持通配符 *），返回地址、类型、所在文件。", {
        "type": "object", "properties": {"pattern": {"type": "string"}}, "required": ["pattern"]})(wrap(tools.list_symbols, "pattern"))
    t_read = tool("read_vars", "读取变量当前值。结构体/数组会展开成成员（最多 64 个）。", {
        "type": "object", "properties": {"names": names_schema}, "required": ["names"]})(wrap(tools.read_vars, "names"))
    t_watch = tool("watch_vars", "在一段时间内按间隔采样变量，返回 min/max/mean/stdev/last 和少量样本。用于观察统计量。", {
        "type": "object", "properties": {"names": names_schema,
                                         "duration_s": {"type": "number", "description": "采样时长，秒，≤600"},
                                         "interval_ms": {"type": "integer", "description": "采样间隔，毫秒，≥10"}},
        "required": ["names", "duration_s", "interval_ms"]})(wrap(tools.watch_vars, "names", "duration_s", "interval_ms"))
    t_write = tool("write_var", "写一个基本类型变量（只能写白名单内的）。功率级相关变量会暂停等人工确认，reason 必须写清目的、预期现象、风险和恢复方法。", {
        "type": "object", "properties": {"name": {"type": "string"}, "value": {"type": "string", "description": "数值，如 1、0x10、3.5 或枚举名"},
                                         "reason": {"type": "string"}},
        "required": ["name", "value", "reason"]})(wrap(tools.write_var, "name", "value", "reason"))
    t_reset = tool("reset_target", "复位目标板，固件重新运行。", {"type": "object", "properties": {}})(wrap(tools.reset_target))
    t_rtt = tool("rtt_read", "读取 SEGGER RTT 通道 0 的输出，持续 seconds 秒（≤60）。", {
        "type": "object", "properties": {"seconds": {"type": "number"}}, "required": ["seconds"]})(wrap(tools.rtt_read, "seconds"))
    t_wait = tool("wait", "等待一段时间（≤120 秒），让固件运行到稳定状态。", {
        "type": "object", "properties": {"seconds": {"type": "number"}}, "required": ["seconds"]})(wrap(tools.wait, "seconds"))
    t_report = tool("submit_report", "提交测试报告（最后一步，必须调用）。每条验收标准一项。", REPORT_SCHEMA)(
        wrap(tools.submit_report, "verdict", "summary", "items"))

    hw_tools = [t_list, t_read, t_watch, t_write, t_reset, t_rtt, t_wait, t_report]
    server = create_sdk_mcp_server("hw", tools=hw_tools)
    allowed = ["Read", "Glob", "Grep"] + [f"mcp__hw__{t.name}" for t in hw_tools]

    async def can_use_tool(name: str, _inp: dict, _ctx):
        emit("denied", name=name, reason="测试 agent 不能使用这个工具")
        return PermissionResultDeny(message="测试阶段只能读代码和使用 hw 工具，不能修改代码或执行命令。")

    env = {"PATH": config.build_env()["PATH"]}
    if config.ANTHROPIC_BASE_URL:
        env["ANTHROPIC_BASE_URL"] = config.ANTHROPIC_BASE_URL
    if config.ANTHROPIC_API_KEY:
        env["ANTHROPIC_API_KEY"] = config.ANTHROPIC_API_KEY
    stderr_tail: list[str] = []

    options = ClaudeAgentOptions(
        tools=["Read", "Glob", "Grep"],
        allowed_tools=allowed,
        mcp_servers={"hw": server},
        strict_mcp_config=True,
        can_use_tool=can_use_tool,
        system_prompt=SYSTEM_PROMPT + _project_memory(wt),
        cwd=str(wt),
        setting_sources=[],
        model=config.AGENT_MODEL or None,
        max_turns=config.AGENT_MAX_TURNS,
        max_budget_usd=config.AGENT_MAX_BUDGET_USD,
        env=env,
        stderr=lambda ln: (stderr_tail.append(ln), stderr_tail.__delitem__(slice(None, -30))),
    )
    prompt = build_prompt(req, proj, impl_summary, hw, changed, build_info)
    emit("prompt", text=prompt, model=config.AGENT_MODEL)

    result = None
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
                            c = b.content
                            if isinstance(c, list):
                                c = "\n".join(x.get("text", "") for x in c if isinstance(x, dict))
                            emit("tool_result", id=b.tool_use_id, is_error=bool(b.is_error), text=_short(c or "", 3000))
                elif isinstance(msg, SystemMessage) and msg.subtype == "init":
                    emit("system", text="测试 agent 会话已启动")
                elif isinstance(msg, ResultMessage):
                    result = msg
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001
        return TestOutcome(tools.report, last_text, 0, 0, "", True, f"{type(e).__name__}: {e}\n" + "\n".join(stderr_tail[-8:]), tools.writes)

    if result is None:
        return TestOutcome(tools.report, last_text, 0, 0, "", True, "agent 没有返回结果", tools.writes)
    emit("result", is_error=result.is_error, subtype=result.subtype, cost_usd=result.total_cost_usd,
         num_turns=result.num_turns, duration_ms=result.duration_ms)
    return TestOutcome(
        tools.report, (result.result or last_text or "").strip(), result.total_cost_usd or 0, result.num_turns,
        result.session_id, result.is_error,
        (result.subtype + (": " + "; ".join(result.errors) if result.errors else "")) if result.is_error else "",
        tools.writes,
    )
