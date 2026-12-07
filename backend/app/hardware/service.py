"""硬件服务：每个项目一个会话，工作台里唯一持有硬件连接的地方。

- 变量按名字读写（ELF 解析），写入受项目安全规则约束：
  * hw_writable：agent 可写变量白名单（通配符）
  * hw_power_vars：命中的写入必须人工确认（由调用方处理确认流程）
  * hw_safe_state：测试结束 / 出错时写入的安全状态
- 所有硬件操作串行（同一把锁），agent 和页面不会同时访问 J-Link。
"""
from __future__ import annotations

import codecs
import fnmatch
import statistics
import threading
import time
from pathlib import Path
from typing import Any

from ..models import Project
from . import elfsyms
from .backends import Backend, HardwareError, JLinkBackend, SimBackend


def _patterns(text: str) -> list[str]:
    return [ln.split("#", 1)[0].strip() for ln in (text or "").splitlines() if ln.split("#", 1)[0].strip()]


def _match(path: str, patterns: list[str]) -> bool:
    for p in patterns:
        if fnmatch.fnmatchcase(path, p):
            return True
        # 规则写了结构体名（如 g_ctrl），其成员都算命中
        if not any(c in p for c in "*?[") and (path.startswith(p + ".") or path.startswith(p + "[")):
            return True
    return False


def parse_safe_state(text: str) -> list[tuple[str, str]]:
    out = []
    for ln in _patterns(text):
        if "=" in ln:
            k, v = ln.split("=", 1)
            out.append((k.strip(), v.strip()))
    return out


class HardwareSession:
    def __init__(self, project: Project):
        self.project_id = project.id
        self.signature = self._sig(project)
        self.writable = _patterns(project.hw_writable)
        self.power = _patterns(project.hw_power_vars)
        self.safe_state = parse_safe_state(project.hw_safe_state)
        self.lock = threading.RLock()
        self.syms: elfsyms.ElfSymbols | None = None
        self.elf_path: Path | None = None
        self._rtt_lock = threading.Lock()
        self._rtt_subs: list = []
        self._rtt_agent = bytearray()
        self._rtt_dec = codecs.getincrementaldecoder("utf-8")("replace")
        self.owner = ""          # 当前占用者（如 "run 12"），页面上显示
        self.backend: Backend
        if project.hw_backend == "jlink":
            self.backend = JLinkBackend(project.jlink_device, project.jlink_serial, project.jlink_speed or 4000)
        else:
            self.backend = SimBackend(project.hw_sim_overrides)

    @staticmethod
    def _sig(p: Project) -> tuple:
        return (p.hw_backend, p.jlink_device, p.jlink_serial, p.jlink_speed, p.hw_writable, p.hw_power_vars,
                p.hw_safe_state, p.hw_sim_overrides)

    # ------------------------------------------------------------ 规则
    def is_writable(self, path: str) -> bool:
        return _match(path, self.writable)

    def needs_confirm(self, path: str) -> bool:
        return _match(path, self.power)

    # ------------------------------------------------------------ 连接与烧录
    def ensure_connected(self) -> None:
        with self.lock:
            if not self.backend.is_connected():
                self.backend.connect()

    def disconnect(self) -> None:
        with self.lock:
            self.backend.disconnect()

    def load_elf(self, elf: Path) -> None:
        self.syms = elfsyms.load(elf)
        self.elf_path = elf
        # 模拟目标板还没“烧录”过：内存先按 ELF 初值准备好，否则读变量会报地址不在内存段里
        if isinstance(self.backend, SimBackend) and not self.backend._mem:
            self.backend._mem = [(a, bytearray(d)) for a, d in self.syms.sections]

    def flash(self, image: Path, elf: Path | None) -> str:
        with self.lock:
            self.ensure_connected()
            if elf and elf.is_file():
                self.load_elf(elf)
            return self.backend.flash(image, self.syms)

    def reset(self) -> None:
        with self.lock:
            self.ensure_connected()
            self.backend.reset()

    def _syms(self) -> elfsyms.ElfSymbols:
        if self.syms is None:
            raise HardwareError("还没有加载 ELF（先烧录或指定固件）")
        return self.syms

    # ------------------------------------------------------------ 变量
    def _read_leaf(self, leaf: elfsyms.Leaf) -> Any:
        if isinstance(self.backend, SimBackend):
            v = self.backend.override_value(leaf.path)
            if v is not None:
                return v if leaf.type.encoding == "float" else int(v)
        raw = self.backend.read_mem(leaf.addr, leaf.type.size)
        return elfsyms.decode(leaf.type, raw)

    def read_vars(self, paths: list[str], expand_limit: int = 64) -> dict[str, Any]:
        """读变量。结构体/数组会展开成成员。读不到的返回 {"error": ...}。"""
        syms = self._syms()
        out: dict[str, Any] = {}
        with self.lock:
            self.ensure_connected()
            for p in paths:
                try:
                    leaves = syms.leaves(p, limit=expand_limit)
                    if not leaves:
                        out[p] = {"error": "没有可读的基本类型成员（位域暂不支持）"}
                    for leaf in leaves:
                        out[leaf.path] = self._read_leaf(leaf)
                except (KeyError, ValueError, HardwareError) as e:
                    out[p] = {"error": str(e).strip("'\"")}
        return out

    def read_leaves(self, leaves: list[elfsyms.Leaf], gap: int = 64, max_block: int = 2048) -> list[Any]:
        """批量读：地址相近的叶子合并成一次内存读（J-Link 每次读都是一个 USB 往返，合并后快得多）。
        返回和 leaves 一一对应的值，读失败的位置是 HardwareError 实例。"""
        order = sorted(range(len(leaves)), key=lambda i: leaves[i].addr)
        blocks: list[tuple[int, int, list[int]]] = []   # (起始, 结束, 叶子下标)
        for i in order:
            lf = leaves[i]
            end = lf.addr + (lf.type.size or 1)
            if blocks and lf.addr - blocks[-1][1] <= gap and end - blocks[-1][0] <= max_block:
                s0, e0, idx = blocks[-1]
                blocks[-1] = (s0, max(e0, end), idx + [i])
            else:
                blocks.append((lf.addr, end, [i]))
        out: list[Any] = [None] * len(leaves)
        sim = self.backend if isinstance(self.backend, SimBackend) else None
        with self.lock:
            self.ensure_connected()
            for s0, e0, idx in blocks:
                try:
                    raw = self.backend.read_mem(s0, e0 - s0)
                except HardwareError as e:
                    if len(idx) == 1:
                        out[idx[0]] = e
                        continue
                    # 合并块里有一段读不了（例如跨了不存在的内存）：退回逐个读
                    for i in idx:
                        try:
                            out[i] = self._read_leaf(leaves[i])
                        except HardwareError as e2:
                            out[i] = e2
                    continue
                for i in idx:
                    lf = leaves[i]
                    try:
                        v = sim.override_value(lf.path) if sim else None
                    except HardwareError as e:   # 某条模拟覆盖表达式写错：只影响这一个变量
                        out[i] = e
                        continue
                    if v is not None:
                        out[i] = v if lf.type.encoding == "float" else int(v)
                    else:
                        off = lf.addr - s0
                        out[i] = elfsyms.decode(lf.type, raw[off: off + lf.type.size])
        return out

    def write_var(self, path: str, value: Any) -> Any:
        """直接写入，不检查规则（调用方负责白名单和人工确认）。返回写后读回的值。"""
        syms = self._syms()
        leaf = syms.resolve(path)
        if leaf.type.kind not in ("base", "enum", "pointer"):
            raise HardwareError(f"{path} 是 {leaf.type.describe()}，只能写基本类型成员")
        data = elfsyms.encode(leaf.type, value)
        with self.lock:
            self.ensure_connected()
            self.backend.write_mem(leaf.addr, data)
            return self._read_leaf(leaf)

    def watch(self, paths: list[str], duration_s: float, interval_ms: int) -> dict:
        """按间隔采样，返回每个变量的统计和少量样本。"""
        duration_s = max(0.1, min(duration_s, 600))
        interval = max(0.01, interval_ms / 1000)
        samples: dict[str, list] = {}
        errors: dict[str, str] = {}
        t0 = time.monotonic()
        n = 0
        while time.monotonic() - t0 < duration_s:
            vals = self.read_vars(paths)
            for k, v in vals.items():
                if isinstance(v, dict) and "error" in v:
                    errors[k] = v["error"]
                else:
                    samples.setdefault(k, []).append(v)
            n += 1
            time.sleep(interval)
        stats = {}
        for k, vs in samples.items():
            nums = [float(v) for v in vs if isinstance(v, (int, float)) and not isinstance(v, bool)]
            st: dict[str, Any] = {"count": len(vs), "last": vs[-1]}
            if nums:
                st.update(min=min(nums), max=max(nums), mean=statistics.fmean(nums),
                          stdev=statistics.pstdev(nums) if len(nums) > 1 else 0.0)
            step = max(1, len(vs) // 10)
            st["samples"] = vs[::step][:10]
            stats[k] = st
        return {"duration_s": round(time.monotonic() - t0, 2), "rounds": n, "stats": stats, "errors": errors}

    def apply_safe_state(self) -> list[str]:
        """写入安全状态。出错也继续写后面的，返回每条结果。"""
        out = []
        if not self.safe_state:
            return ["（未配置安全状态）"]
        for path, value in self.safe_state:
            try:
                got = self.write_var(path, value)
                out.append(f"{path} = {value} → 读回 {got}")
            except Exception as e:  # noqa: BLE001
                out.append(f"{path} = {value} 失败：{e}")
        return out

    # ------------------------------------------------------------ RTT
    # 终端页和测试 agent 可能同时要通道 0 的数据：RTT 读出来就没了，所以统一从这里读，
    # 读到的数据分发给所有订阅者（终端），通道 0 另外留一份给 agent。
    def rtt_subscribe(self, fn) -> None:
        with self._rtt_lock:
            self._rtt_subs.append(fn)

    def rtt_unsubscribe(self, fn) -> None:
        with self._rtt_lock:
            if fn in self._rtt_subs:
                self._rtt_subs.remove(fn)

    def rtt_pull(self, channel: int = 0) -> bytes:
        with self.lock:
            self.ensure_connected()
            data = self.backend.rtt_read(channel, self.syms)
        if data:
            with self._rtt_lock:
                subs = list(self._rtt_subs)
                if channel == 0:
                    self._rtt_agent += data
                    del self._rtt_agent[: max(0, len(self._rtt_agent) - 65536)]
            for fn in subs:
                try:
                    fn(channel, data)
                except Exception:  # noqa: BLE001
                    pass
        return data

    def rtt_write(self, channel: int, data: bytes, timeout: float = 2.0) -> int:
        """下行缓冲通常很小（有的固件只有 16 字节），分块写，满了就等目标读走。"""
        sent = 0
        end = time.monotonic() + timeout
        while sent < len(data):
            with self.lock:
                self.ensure_connected()
                n = self.backend.rtt_write(channel, data[sent:], self.syms)
            sent += n
            if sent < len(data):
                if time.monotonic() > end:
                    raise HardwareError(f"RTT 下行缓冲一直是满的（已写 {sent}/{len(data)} 字节）：固件没有读取通道 {channel}？")
                time.sleep(0.005)
        return sent

    def rtt_channels(self) -> list[dict]:
        with self.lock:
            self.ensure_connected()
            return self.backend.rtt_channels(self.syms)

    def rtt_read(self) -> str:
        """给测试 agent：返回通道 0 自上次调用以来的输出（终端同时在读也不会丢）。"""
        self.rtt_pull(0)
        with self._rtt_lock:
            data = bytes(self._rtt_agent)
            self._rtt_agent.clear()
        return self._rtt_dec.decode(data)

    def status(self) -> dict:
        info = self.backend.info()
        info.update(owner=self.owner, elf=self.elf_path.name if self.elf_path else "",
                    writable=self.writable, power=self.power, safe_state=[f"{k} = {v}" for k, v in self.safe_state])
        return info


class HardwareManager:
    def __init__(self) -> None:
        self._sessions: dict[int, HardwareSession] = {}
        self._lock = threading.Lock()

    def get(self, project: Project) -> HardwareSession:
        """项目的硬件配置变了就重建会话（先断开旧连接）。"""
        with self._lock:
            s = self._sessions.get(project.id)  # type: ignore[arg-type]
            if s is not None and s.signature != HardwareSession._sig(project):
                try:
                    s.disconnect()
                except Exception:  # noqa: BLE001
                    pass
                s = None
            if s is None:
                s = HardwareSession(project)
                self._sessions[project.id] = s  # type: ignore[index]
            return s

    def peek(self, project_id: int) -> HardwareSession | None:
        return self._sessions.get(project_id)


hardware = HardwareManager()
