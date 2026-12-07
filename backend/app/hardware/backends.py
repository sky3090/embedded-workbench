"""硬件后端：模拟（sim）和 J-Link（pylink）。只负责原始的连接/烧录/读写内存/RTT，
变量解析、安全规则在 service.py 里统一处理。"""
from __future__ import annotations

import ast
import math
import random
import struct
import time
from abc import ABC, abstractmethod
from pathlib import Path

from .elfsyms import ElfSymbols


class HardwareError(RuntimeError):
    pass


class Backend(ABC):
    kind = "base"

    @abstractmethod
    def connect(self) -> None: ...

    @abstractmethod
    def disconnect(self) -> None: ...

    @abstractmethod
    def is_connected(self) -> bool: ...

    @abstractmethod
    def flash(self, image: Path, syms: ElfSymbols | None) -> str: ...

    @abstractmethod
    def reset(self) -> None: ...

    @abstractmethod
    def read_mem(self, addr: int, size: int) -> bytes: ...

    @abstractmethod
    def write_mem(self, addr: int, data: bytes) -> None: ...

    def rtt_read(self, channel: int = 0, syms: ElfSymbols | None = None) -> bytes:
        """读 RTT 上行缓冲（目标 → 主机），没有数据返回 b""。"""
        return b""

    def rtt_write(self, channel: int, data: bytes, syms: ElfSymbols | None = None) -> int:
        """写 RTT 下行缓冲（主机 → 目标），返回实际写入的字节数（缓冲满时可能少于 len(data)）。"""
        raise HardwareError("这个硬件后端不支持 RTT 写入")

    def rtt_channels(self, syms: ElfSymbols | None = None) -> list[dict]:
        return [{"index": 0, "name": "Terminal"}]

    def info(self) -> dict:
        return {"kind": self.kind, "connected": self.is_connected()}


# ---------------------------------------------------------------- 模拟后端


_ALLOWED_FUNCS = {"sin": math.sin, "cos": math.cos, "abs": abs, "min": min, "max": max,
                  "rand": random.random, "gauss": random.gauss}


def _safe_eval(expr: str, t: float) -> float:
    """模拟覆盖表达式：只允许数字、t、+-*/、几个数学函数。"""
    tree = ast.parse(expr, mode="eval")
    for node in ast.walk(tree):
        if isinstance(node, (ast.Expression, ast.BinOp, ast.UnaryOp, ast.Constant, ast.Load,
                             ast.Add, ast.Sub, ast.Mult, ast.Div, ast.Mod, ast.Pow, ast.USub, ast.UAdd)):
            continue
        if isinstance(node, ast.Name) and (node.id == "t" or node.id in _ALLOWED_FUNCS):
            continue
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _ALLOWED_FUNCS:
            continue
        raise HardwareError(f"模拟表达式不允许：{ast.dump(node)[:60]}")
    return eval(compile(tree, "<sim>", "eval"), {"__builtins__": {}}, {"t": t, **_ALLOWED_FUNCS})  # noqa: S307


class SimBackend(Backend):
    """模拟目标板：内存初值来自 ELF 的各个段，写入会保留；可以用“模拟覆盖”让某些变量随时间变化。

    覆盖规则一行一个：  变量路径 = 表达式      例如  g_stats.isr_latency_us = 1.05 + 0.1*rand()
    """

    kind = "sim"

    def __init__(self, overrides: str = ""):
        self._connected = False
        self._mem: list[tuple[int, bytearray]] = []
        self._t0 = time.monotonic()
        self._rtt = bytearray()
        self._shell = None          # 通道 0：模拟调试控制台
        self._jscope_t = 0.0        # 通道 1：模拟 J-Scope 二进制帧
        self._jscope_tick = 0
        self.image = ""
        self.overrides: dict[str, str] = {}
        for line in overrides.splitlines():
            line = line.split("#", 1)[0].strip()
            if "=" in line:
                k, v = line.split("=", 1)
                self.overrides[k.strip()] = v.strip()

    def connect(self) -> None:
        self._connected = True
        self._rtt += "[sim] 已连接模拟目标板\r\n".encode()

    def disconnect(self) -> None:
        self._connected = False

    def is_connected(self) -> bool:
        return self._connected

    def flash(self, image: Path, syms: ElfSymbols | None) -> str:
        if not image.is_file():
            raise HardwareError(f"固件不存在：{image}")
        self.image = str(image)
        self._mem = [(a, bytearray(d)) for a, d in (syms.sections if syms else [])]
        self.reset()
        return f"[sim] 已“烧录” {image.name}（{image.stat().st_size} 字节），内存按 ELF 初值重置"

    def reset(self) -> None:
        self._t0 = time.monotonic()
        self._rtt += "[sim] 复位，固件开始运行\r\n".encode()
        if self._shell is not None:
            self._shell.reboot()

    def _find(self, addr: int, size: int) -> tuple[bytearray, int]:
        for base, buf in self._mem:
            if base <= addr and addr + size <= base + len(buf):
                return buf, addr - base
        raise HardwareError(f"[sim] 地址 0x{addr:08X} 不在已知内存段里（模拟后端只有 ELF 里的段）")

    def read_mem(self, addr: int, size: int) -> bytes:
        buf, off = self._find(addr, size)
        return bytes(buf[off: off + size])

    def write_mem(self, addr: int, data: bytes) -> None:
        buf, off = self._find(addr, len(data))
        buf[off: off + len(data)] = data

    def override_value(self, path: str) -> float | None:
        expr = self.overrides.get(path)
        if expr is None:
            return None
        try:
            return _safe_eval(expr, time.monotonic() - self._t0)
        except HardwareError:
            raise
        except Exception as e:  # noqa: BLE001  语法错、除零等
            raise HardwareError(f"模拟表达式 {path} = {expr} 出错：{e}") from e

    def rtt_read(self, channel: int = 0, syms: ElfSymbols | None = None) -> bytes:
        if not self._connected:
            raise HardwareError("[sim] 未连接")
        if channel == 0:
            from ..terminal.simshell import SimShell

            if self._shell is None:
                self._shell = SimShell(source="RTT")
            out = bytes(self._rtt) + self._shell.poll()
            self._rtt.clear()
            return out
        if channel == 1:   # J-Scope：t4f4f4f4（时间戳 + iq、ia、ib），1 kHz、50 Hz 电角度，每次读最多 200 帧
            now = time.monotonic()
            if not self._jscope_t:
                self._jscope_t = now
                return b""
            n = int((now - self._jscope_t) * 1000)
            self._jscope_t += n / 1000          # 保留不足 1 ms 的余数，模拟时钟不漂
            lost = max(0, n - 200)              # 读得太慢：缓冲溢出丢帧，时间戳照样往前走
            self._jscope_tick += lost * 1000
            n -= lost
            out = bytearray()
            for _ in range(n):
                self._jscope_tick += 1000   # 1 kHz 出帧，时间戳单位 us
                th = self._jscope_tick * 1e-6 * math.tau * 50
                iq = 1.5 + 0.08 * random.random()
                out += self._jscope_tick.to_bytes(4, "little")
                out += struct.pack("<fff", iq, iq * math.cos(th), iq * math.cos(th - 2.0944))
            return bytes(out)
        return b""

    def rtt_write(self, channel: int, data: bytes, syms: ElfSymbols | None = None) -> int:
        if not self._connected:
            raise HardwareError("[sim] 未连接")
        if channel != 0:
            return len(data)   # 没有下行缓冲的通道：丢弃
        self.rtt_read(0)       # 确保控制台已创建
        self._shell.feed(data)  # type: ignore[union-attr]
        return len(data)

    def rtt_channels(self, syms: ElfSymbols | None = None) -> list[dict]:
        return [{"index": 0, "name": "Terminal"}, {"index": 1, "name": "JScope_t4f4f4f4"}]

    def info(self) -> dict:
        return {"kind": self.kind, "connected": self._connected, "image": Path(self.image).name if self.image else "",
                "overrides": len(self.overrides)}


# ---------------------------------------------------------------- J-Link 后端


class JLinkBackend(Backend):
    """基于 pylink 的 J-Link 后端。需要安装 SEGGER J-Link 软件（提供 JLinkARM 动态库）。

    注意：尚未在真实硬件上验证，接上板子后按 README 的验证清单逐项确认。
    """

    kind = "jlink"

    def __init__(self, device: str, serial: str = "", speed_khz: int = 4000):
        if not device:
            raise HardwareError("项目没有配置 J-Link 设备名")
        self.device = device
        self.serial = serial
        self.speed = speed_khz
        self._jl = None
        self._rtt_started = False

    def connect(self) -> None:
        try:
            import pylink
        except ImportError as e:  # pragma: no cover
            raise HardwareError("没有安装 pylink-square") from e
        try:
            from .. import config

            dll = config.tool_setting("jlink_lib")   # 「环境」页指定的 J-Link 驱动库；空 = pylink 自己找
            jl = pylink.JLink(lib=pylink.Library(dllpath=dll)) if dll else pylink.JLink()
            jl.open(serial_no=int(self.serial) if self.serial else None)
            jl.set_tif(pylink.enums.JLinkInterfaces.SWD)
            jl.connect(self.device, speed=self.speed)
        except Exception as e:  # noqa: BLE001
            hint = "（没找到 J-Link 驱动库：请在后端主机上安装 SEGGER J-Link Software）" if "DLL" in str(e) else ""
            raise HardwareError(f"J-Link 连接失败：{e}{hint}") from e
        self._jl = jl

    def _j(self):
        if self._jl is None or not self._jl.connected():
            raise HardwareError("J-Link 未连接")
        return self._jl

    def disconnect(self) -> None:
        if self._jl is not None:
            try:
                if self._rtt_started:
                    self._jl.rtt_stop()
                self._jl.close()
            finally:
                self._jl = None
                self._rtt_started = False

    def is_connected(self) -> bool:
        try:
            return self._jl is not None and self._jl.connected() and self._jl.target_connected()
        except Exception:  # noqa: BLE001
            return False

    def flash(self, image: Path, syms: ElfSymbols | None) -> str:
        # J-Link 对 hex 支持最稳；有同名 .hex 就用 hex
        img = image
        if image.suffix.lower() == ".elf" and image.with_suffix(".hex").is_file():
            img = image.with_suffix(".hex")
        jl = self._j()
        jl.halt()
        addr = 0 if img.suffix.lower() in (".hex", ".elf", ".srec", ".mot") else 0x08000000
        jl.flash_file(str(img), addr)
        self.reset()
        self._rtt_started = False
        return f"已烧录 {img.name}"

    def reset(self) -> None:
        jl = self._j()
        jl.reset(ms=10, halt=False)   # pylink 默认 halt=True，这里要让它跑起来

    def read_mem(self, addr: int, size: int) -> bytes:
        return bytes(self._j().memory_read8(addr, size))

    def write_mem(self, addr: int, data: bytes) -> None:
        self._j().memory_write8(addr, list(data))

    def _rtt(self, syms: ElfSymbols | None = None):
        jl = self._j()
        if not self._rtt_started:
            # 有 ELF 就直接给控制块地址，省去 J-Link 在 RAM 里搜索
            addr = None
            if syms is not None and "_SEGGER_RTT" in syms.vars:
                addr = syms.vars["_SEGGER_RTT"].addr
            jl.rtt_start(addr)
            self._rtt_started = True
            time.sleep(0.1)
        return jl

    def rtt_read(self, channel: int = 0, syms: ElfSymbols | None = None) -> bytes:
        jl = self._rtt(syms)
        try:
            return bytes(jl.rtt_read(channel, 4096))
        except Exception:  # noqa: BLE001  RTT 控制块还没找到 / 通道不存在
            return b""

    def rtt_write(self, channel: int, data: bytes, syms: ElfSymbols | None = None) -> int:
        jl = self._rtt(syms)
        try:
            return int(jl.rtt_write(channel, list(data)))
        except Exception as e:  # noqa: BLE001
            raise HardwareError(f"RTT 写入失败：{e}") from e

    def rtt_channels(self, syms: ElfSymbols | None = None) -> list[dict]:
        jl = self._rtt(syms)
        out = []
        try:
            for i in range(jl.rtt_get_num_up_buffers()):
                try:
                    name = jl.rtt_get_buf_descriptor(i, True).name
                except Exception:  # noqa: BLE001
                    name = ""
                out.append({"index": i, "name": name})
        except Exception:  # noqa: BLE001  控制块还没找到
            pass
        return out or [{"index": 0, "name": "Terminal"}]

    def info(self) -> dict:
        return {"kind": self.kind, "connected": self.is_connected(), "device": self.device, "serial": self.serial}
