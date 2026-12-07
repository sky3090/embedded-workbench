"""J-Scope RTT 二进制流：通道名 JScope_<格式>，例如 JScope_t4i2i2f4。

格式由类型说明符拼成：b1（bool）、i1/i2/i4（有符号）、u1/u2/u4（无符号）、f4（float）、
t4（时间戳，单位 us，uint32）。每帧按顺序小端排列，没有帧头帧尾，所以必须从帧边界开始读。
"""
from __future__ import annotations

import re
import struct

_TOKEN = re.compile(r"([bfiut])([1248])")
_STRUCT = {("b", 1): "?", ("i", 1): "b", ("i", 2): "h", ("i", 4): "i", ("u", 1): "B", ("u", 2): "H",
           ("u", 4): "I", ("f", 4): "f", ("t", 4): "I"}


class JScopeFormat:
    def __init__(self, spec: str):
        """spec 可以是通道名（JScope_t4i2...）或者只有格式部分（t4i2...）。"""
        fmt = spec.split("_", 1)[1] if spec.lower().startswith("jscope_") else spec
        pos = 0
        self.fields: list[tuple[str, int]] = []
        while pos < len(fmt):
            m = _TOKEN.match(fmt, pos)
            if not m:
                raise ValueError(f"J-Scope 格式不认识：{spec}（位置 {pos}）")
            key = (m.group(1), int(m.group(2)))
            if key not in _STRUCT:
                raise ValueError(f"J-Scope 不支持 {m.group(0)}")
            self.fields.append(key)
            pos = m.end()
        if not self.fields:
            raise ValueError(f"J-Scope 格式为空：{spec}")
        self.ts_index = next((i for i, f in enumerate(self.fields) if f[0] == "t"), -1)
        self.struct = struct.Struct("<" + "".join(_STRUCT[f] for f in self.fields))
        self.frame = self.struct.size
        self.spec = fmt

    @property
    def value_count(self) -> int:
        return len(self.fields) - (1 if self.ts_index >= 0 else 0)


class JScopeDecoder:
    """增量解码：喂任意长度的字节，返回 [(时间戳us或None, [值...])]。半帧留到下一次。"""

    def __init__(self, fmt: JScopeFormat):
        self.fmt = fmt
        self._rest = b""
        self._last_ts: int | None = None
        self._wrap = 0

    def feed(self, data: bytes) -> list[tuple[int | None, list[float]]]:
        buf = self._rest + data
        n = len(buf) // self.fmt.frame
        self._rest = buf[n * self.fmt.frame:]
        out = []
        ti = self.fmt.ts_index
        for vals in self.fmt.struct.iter_unpack(buf[: n * self.fmt.frame]):
            ts = None
            if ti >= 0:
                raw = vals[ti]
                # uint32 微秒约 71 分钟回绕一次：展开成单调递增
                if self._last_ts is not None and raw + self._wrap < self._last_ts - (1 << 31):
                    self._wrap += 1 << 32
                ts = raw + self._wrap
                self._last_ts = ts
                vals = vals[:ti] + vals[ti + 1:]
            out.append((ts, [float(v) for v in vals]))
        return out
