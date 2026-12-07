"""模拟 CiA402 驱动器节点（虚拟总线）：加载 EDS 的 canopen LocalNode，带心跳、NMT、SDO 服务、TPDO 周期发送和简化的 CiA402 状态机。

只用于在没有硬件时调界面。控制字可以通过 SDO 或 RPDO1 写入；可以注入故障（发 EMCY）。
"""
from __future__ import annotations

import threading
import time

import can
import canopen

from .decode import pdo_mapping


class SimDrive:
    def __init__(self, channel: str, od, node_id: int = 1):
        self.node_id = node_id
        self.od = od
        self.net = canopen.Network()
        self.net.connect(interface="virtual", channel=channel, receive_own_messages=False)
        self.node = canopen.LocalNode(node_id, od)
        self.net.add_node(self.node)
        self.sw = 0x0250  # Switch on disabled
        self.mode = 8
        self.pos = 0
        self.vel = 0
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._set(0x6041, self.sw)
        self._set(0x6061, self.mode)
        self.node.add_write_callback(self._on_write)
        self.net.subscribe(0x200 + node_id, self._on_rpdo1)
        # 上线：boot-up → 预操作 → 心跳
        self.node.nmt.state = "PRE-OPERATIONAL"
        self.net.send_message(0x700 + node_id, bytes([0x00]))
        self.node.nmt.start_heartbeat(500)
        self._thread = threading.Thread(target=self._loop, name="sim-drive", daemon=True)
        self._thread.start()

    # ------------------------------------------------------------ 数据
    def _set(self, index: int, value: int, sub: int = 0) -> None:
        try:
            var = self.od[index] if sub == 0 and type(self.od[index]).__name__ == "ODVariable" else self.od[index][sub]
            self.node.set_data(index, sub, var.encode_raw(value))
        except (KeyError, IndexError):
            pass

    def _get(self, index: int, sub: int = 0, default: int = 0) -> int:
        try:
            raw = self.node.get_data(index, sub)
            var = self.od[index] if sub == 0 and type(self.od[index]).__name__ == "ODVariable" else self.od[index][sub]
            return var.decode_raw(raw)
        except Exception:  # noqa: BLE001
            return default

    # ------------------------------------------------------------ CiA402 状态机（简化）
    def _controlword(self, cw: int) -> None:
        with self._lock:
            sw = self.sw
            fault = bool(sw & 0x08)
            if fault:
                if cw & 0x80:
                    self.sw = 0x0250
            elif cw & 0x82 == 0x00:
                self.sw = 0x0250  # Disable voltage
            elif cw & 0x86 == 0x02:
                self.sw = 0x0217 if sw & 0x6F == 0x27 else 0x0250  # Quick stop
            elif cw & 0x87 == 0x06:
                self.sw = 0x0231  # Ready to switch on
            elif cw & 0x8F == 0x07 and sw & 0x6F in (0x21, 0x23, 0x27):
                self.sw = 0x0233  # Switched on
            elif cw & 0x8F == 0x0F and sw & 0x6F in (0x23, 0x27):
                self.sw = 0x0237  # Operation enabled
            self._set(0x6041, self.sw)

    def _on_write(self, index: int, subindex: int, od, data: bytes) -> None:
        if index == 0x6040:
            self._controlword(int.from_bytes(data[:2], "little"))
        elif index == 0x6060:
            self.mode = int.from_bytes(data[:1], "little", signed=True)
            self._set(0x6061, self.mode & 0xFF if self.mode < 0 else self.mode)

    def _on_rpdo1(self, cob_id: int, data: bytearray, timestamp: float) -> None:
        bit = 0
        for index, sub, bits in pdo_mapping(self.od, 0x1600):
            nb = (bits + 7) // 8
            raw = bytes(data[bit // 8: bit // 8 + nb])
            if len(raw) < nb:
                break
            if index == 0x6040:
                self._controlword(int.from_bytes(raw, "little"))
            else:
                self.node.set_data(index, sub, raw)
            bit += bits

    def inject_fault(self, code: int = 0x2310) -> None:
        with self._lock:
            self.sw = 0x0218  # Fault
            self._set(0x6041, self.sw)
        self.net.send_message(0x80 + self.node_id, code.to_bytes(2, "little") + bytes([0x01, 0, 0, 0, 0, 0]))

    # ------------------------------------------------------------ 周期：运动学 + TPDO
    def _tpdo_payload(self, mapping_index: int) -> bytes:
        out = b""
        for index, sub, bits in pdo_mapping(self.od, mapping_index):
            try:
                out += bytes(self.node.get_data(index, sub))[: (bits + 7) // 8]
            except Exception:  # noqa: BLE001
                out += bytes((bits + 7) // 8)
        return out[:8]

    def _loop(self) -> None:
        dt = 0.05
        while not self._stop.wait(dt):
            enabled = self.sw & 0x6F == 0x27
            if enabled:
                if self.mode in (3, 9):
                    self.vel = self._get(0x60FF, default=0)
                elif self.mode in (1, 8):
                    tgt = self._get(0x607A, default=self.pos)
                    step = max(-2000, min(2000, tgt - self.pos))
                    self.vel = int(step / dt)
                else:
                    self.vel = 0
            else:
                self.vel = 0
            self.pos = int(self.pos + self.vel * dt) & 0xFFFFFFFF
            if self.pos >= 0x80000000:
                self.pos -= 0x100000000
            self._set(0x6064, self.pos)
            self._set(0x606C, self.vel)
            if self.node.nmt.state != "OPERATIONAL":
                continue
            for k, (base, mi) in enumerate([(0x180, 0x1A00), (0x280, 0x1A01), (0x380, 0x1A02), (0x480, 0x1A03)]):
                if pdo_mapping(self.od, mi):
                    try:
                        self.net.send_message(base + self.node_id, self._tpdo_payload(mi))
                    except can.CanError:
                        pass

    def close(self) -> None:
        self._stop.set()
        try:
            self.node.nmt.stop_heartbeat()
        except Exception:  # noqa: BLE001
            pass
        self.net.disconnect()
