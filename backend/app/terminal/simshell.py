"""模拟调试控制台：没有板子时调终端页面用（模拟串口和模拟 RTT 通道 0 共用）。

行为尽量像一个真实的 MCU shell：开机横幅、提示符、逐字符回显、退格、Tab 补全、Ctrl-C、
ANSI 彩色的周期日志，偶尔出现警告和错误。内容是编的，只为演示界面。
"""
from __future__ import annotations

import random
import threading
import time

PROMPT = b"\x1b[1;32mdemo>\x1b[0m "
RESET = "\x1b[0m"
LEVEL = {"I": "\x1b[32m", "W": "\x1b[33m", "E": "\x1b[31m", "D": "\x1b[36m"}

COMMANDS = {
    "help": "列出命令",
    "ver": "固件版本",
    "status": "运行状态（CiA402、母线电压、温度）",
    "jitter": "电流环周期抖动统计",
    "log": "log on|off|level <I|W|E|D>：周期日志开关 / 级别",
    "fault": "注入一个模拟故障",
    "clear": "清除故障",
    "reboot": "重启",
    "echo": "回显参数",
    "gbk": "输出一行 GBK 编码的中文（测试编码选择）",
}


class SimShell:
    def __init__(self, source: str = "UART"):
        self.source = source
        self.lock = threading.RLock()
        self._skip_prompt = False
        self._last_cr = False
        self.out = bytearray()
        self.line = bytearray()
        self.t0 = time.monotonic()
        self.next_log = self.t0 + 0.5
        self.log_on = True
        self.level = "I"
        self.fault = 0
        self.esc = b""
        self.reboot()

    # ------------------------------------------------------------ 输出
    def _w(self, s: str | bytes) -> None:
        self.out += s.encode("utf-8") if isinstance(s, str) else s

    def _ts(self) -> str:
        return f"{(time.monotonic() - self.t0):10.3f}"

    def _log(self, lv: str, tag: str, msg: str) -> None:
        if "DIWE".index(lv) < "DIWE".index(self.level):
            return
        # 有未输入完的命令行时，先擦掉提示符行，日志打完再重画（很多 shell 的做法）
        redraw = bool(self.line)
        self._w("\r\x1b[K")
        self._w(f"{LEVEL[lv]}[{lv}] {self._ts()} {tag}: {msg}{RESET}\r\n")
        self._w(PROMPT + bytes(self.line) if redraw else PROMPT)

    def reboot(self) -> None:
        with self.lock:
            self.t0 = time.monotonic()
            self.line.clear()
            self.fault = 0
            self._w("\r\n\x1b[1mDemo board\x1b[0m  v1.2.3.0 (sim)   Cortex-M4  @168MHz\r\n")
            self._w(f"build Dec  4 2026 08:30:00  console={self.source}\r\n")
            self._w("flashdb: 12 keys loaded, crc ok\r\n")
            self._w("canopen: node 1, 1M/5M FD, pre-operational\r\n\r\n")
            self._w(PROMPT)

    # ------------------------------------------------------------ 输入
    def feed(self, data: bytes) -> None:
        with self.lock:
            for b in data:
                c = bytes([b])
                if self.esc or c == b"\x1b":       # 方向键等转义序列：吞掉
                    self.esc += c
                    if len(self.esc) >= 3 or (len(self.esc) == 2 and c != b"["):
                        self.esc = b""
                    continue
                if c in (b"\r", b"\n"):
                    if c == b"\n" and self._last_cr:
                        self._last_cr = False
                        continue
                    self._last_cr = c == b"\r"
                    cmd = bytes(self.line).decode("utf-8", "replace").strip()
                    self.line.clear()
                    self._w("\r\n")
                    self._run(cmd)
                    if not self._skip_prompt:
                        self._w(PROMPT)
                    self._skip_prompt = False
                    continue
                self._last_cr = False
                if c in (b"\x7f", b"\x08"):
                    if self.line:
                        self.line = self.line[:-1]
                        self._w(b"\b \b")
                elif c == b"\x03":
                    self.line.clear()
                    self._w("^C\r\n")
                    self._w(PROMPT)
                elif c == b"\t":
                    self._complete()
                elif b >= 0x20:
                    self.line += c
                    self._w(c)

    def _complete(self) -> None:
        pre = bytes(self.line).decode("utf-8", "replace")
        hits = [k for k in COMMANDS if k.startswith(pre)]
        if len(hits) == 1:
            rest = hits[0][len(pre):] + " "
            self.line += rest.encode()
            self._w(rest)
        elif hits:
            self._w("\r\n" + "  ".join(hits) + "\r\n")
            self._w(PROMPT + bytes(self.line))

    def _run(self, cmd: str) -> None:
        if not cmd:
            return
        name, _, arg = cmd.partition(" ")
        arg = arg.strip()
        if name == "help":
            for k, v in COMMANDS.items():
                self._w(f"  {k:<8}{v}\r\n")
        elif name == "ver":
            self._w("v1.2.3.0  MAJOR=1 MINOR=2 REVISION=3 BUILD=0  (sim)\r\n")
        elif name == "status":
            st = "Fault" if self.fault else "Switch on disabled"
            self._w(f"cia402   : {st}\r\n")
            self._w(f"vbus     : {47.8 + random.random() * 0.4:.2f} V\r\n")
            self._w(f"temp     : mos {41 + random.random():.1f} C, motor {35 + random.random():.1f} C\r\n")
            self._w(f"error    : 0x{self.fault:04X}\r\n")
            self._w(f"uptime   : {time.monotonic() - self.t0:.1f} s\r\n")
        elif name == "jitter":
            self._w(f"period   : 50.000 us (20 kHz)\r\nlat_max  : {1.0 + random.random() * 0.2:.3f} us\r\n"
                    f"jitter σ : {0.03 + random.random() * 0.02:.3f} us\r\noverrun  : 0\r\n")
        elif name == "log":
            if arg in ("on", "off"):
                self.log_on = arg == "on"
                self._w(f"periodic log {arg}\r\n")
            elif arg.startswith("level") and arg[-1:].upper() in LEVEL:
                self.level = arg[-1].upper()
                self._w(f"log level = {self.level}\r\n")
            else:
                self._w("usage: log on|off|level <D|I|W|E>\r\n")
        elif name == "fault":
            self.fault = 0x2310
            self._w(f"{LEVEL['E']}[E] {self._ts()} cia402: fault 0x2310 (over current, injected){RESET}\r\n")
        elif name == "clear":
            self.fault = 0
            self._w("fault cleared\r\n")
        elif name == "reboot":
            self._w("rebooting...\r\n")
            self.reboot()
            self._skip_prompt = True
        elif name == "echo":
            self._w(arg + "\r\n")
        elif name == "gbk":
            self.out += "电流环：零漂校准完成，偏置 = 2048\r\n".encode("gbk")
        else:
            self._w(f"unknown command: {name}  (try 'help')\r\n")

    # ------------------------------------------------------------ 周期输出
    def poll(self) -> bytes:
        with self.lock:
            now = time.monotonic()
            if self.log_on and now >= self.next_log:
                self.next_log = now + 1.0
                r = random.random()
                if self.fault:
                    self._log("E", "cia402", f"fault 0x{self.fault:04X} active, power stage off")
                elif r < 0.08:
                    self._log("W", "adc", f"phase offset drift {12 + random.random() * 4:.1f} LSB")
                elif r < 0.10:
                    self._log("E", "canopen", "heartbeat consumer timeout (node 0x7F)")
                elif r < 0.30:
                    self._log("D", "loop", f"isr {9.8 + random.random():.2f} us / 50 us")
                else:
                    self._log("I", "loop", f"lat_max={1.0 + random.random() * 0.2:.3f}us vbus={47.8 + random.random() * 0.4:.2f}V")
            out = bytes(self.out)
            self.out.clear()
            return out
