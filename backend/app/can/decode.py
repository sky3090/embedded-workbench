"""CANopen（CiA 301 / CiA 402）报文解码：按 COB-ID 判断类型，有 EDS 时把 SDO / PDO 翻译成对象名和数值。纯函数。"""
from __future__ import annotations

import struct
from typing import Any

NMT_CMD = {0x01: "启动（Operational）", 0x02: "停止（Stopped）", 0x80: "进入预操作", 0x81: "复位节点", 0x82: "复位通信"}
HB_STATE = {0x00: "上线（Boot-up）", 0x04: "停止", 0x05: "运行（Operational）", 0x7F: "预操作（Pre-operational）"}
SDO_ABORT = {
    0x05030000: "触发位没有交替", 0x05040000: "SDO 超时", 0x05040001: "命令字无效",
    0x06010000: "不支持访问该对象", 0x06010001: "试图读只写对象", 0x06010002: "试图写只读对象",
    0x06020000: "对象字典里没有这个对象", 0x06040041: "对象不能映射到 PDO", 0x06040042: "映射长度超出 PDO 长度",
    0x06070010: "数据类型不匹配（长度不对）", 0x06090011: "子索引不存在", 0x06090030: "超出取值范围",
    0x06090031: "值太大", 0x06090032: "值太小", 0x08000000: "一般错误", 0x08000020: "数据无法传输或保存",
    0x08000021: "本地控制导致无法传输", 0x08000022: "设备当前状态不允许",
}
EMCY_CLASS = [
    (0x0000, 0x00FF, "无错误 / 复位"), (0x1000, 0x1FFF, "通用错误"), (0x2000, 0x2FFF, "电流"),
    (0x3000, 0x3FFF, "电压"), (0x4000, 0x4FFF, "温度"), (0x5000, 0x5FFF, "设备硬件"), (0x6000, 0x6FFF, "设备软件"),
    (0x7000, 0x7FFF, "附加模块"), (0x8000, 0x8FFF, "监控（通信 / 跟随误差等）"), (0x9000, 0x9FFF, "外部错误"),
    (0xF000, 0xFFFF, "附加功能 / 厂家自定义"),
]
MODES = {1: "PP 轮廓位置", 3: "PV 轮廓速度", 4: "PT 轮廓力矩", 6: "回零", 7: "插补位置", 8: "CSP 周期同步位置",
         9: "CSV 周期同步速度", 10: "CST 周期同步力矩"}
SW_BITS = ["Ready to switch on", "Switched on", "Operation enabled", "Fault", "Voltage enabled", "Quick stop",
           "Switch on disabled", "Warning", "厂家自定义", "Remote", "Target reached", "Internal limit active",
           "模式相关 12", "模式相关 13", "厂家自定义 14", "厂家自定义 15"]

# 写入后可能让电机动作的对象：界面要二次确认
POWER_OBJECTS = {0x6040: "控制字", 0x6060: "运行模式", 0x607A: "目标位置", 0x60FF: "目标速度", 0x6071: "目标力矩",
                 0x6081: "轮廓速度", 0x6083: "轮廓加速度", 0x6084: "轮廓减速度", 0x60B0: "位置偏置", 0x60B1: "速度偏置",
                 0x60B2: "力矩偏置", 0x6098: "回零方式", 0x6072: "最大力矩"}


def cia402_state(sw: int) -> str:
    if sw & 0x4F == 0x00:
        return "Not ready to switch on"
    if sw & 0x4F == 0x40:
        return "Switch on disabled"
    if sw & 0x6F == 0x21:
        return "Ready to switch on"
    if sw & 0x6F == 0x23:
        return "Switched on"
    if sw & 0x6F == 0x27:
        return "Operation enabled"
    if sw & 0x6F == 0x07:
        return "Quick stop active"
    if sw & 0x4F == 0x0F:
        return "Fault reaction active"
    if sw & 0x4F == 0x08:
        return "Fault"
    return "未知"


def cia402_command(cw: int) -> str:
    if cw & 0x80:
        return "故障复位（bit7）"
    if cw & 0x87 == 0x06:
        return "Shutdown（→ Ready to switch on）"
    if cw & 0x8F == 0x0F:
        return "Enable operation（→ Operation enabled）"
    if cw & 0x8F == 0x07:
        return "Switch on（→ Switched on）"
    if cw & 0x82 == 0x00:
        return "Disable voltage（→ Switch on disabled）"
    if cw & 0x86 == 0x02:
        return "Quick stop"
    return "未知命令"


def emcy_class(code: int) -> str:
    for lo, hi, name in EMCY_CLASS:
        if lo <= code <= hi:
            return name
    return "未知"


# ------------------------------------------------------------------ 对象字典辅助


def _var(od, index: int, sub: int):
    if od is None or index not in od:
        return None
    obj = od[index]
    try:
        return obj[sub] if hasattr(obj, "subindices") or type(obj).__name__ in ("ODRecord", "ODArray") else (obj if sub == 0 else None)
    except (KeyError, IndexError):
        return None


def obj_name(od, index: int, sub: int) -> str:
    v = _var(od, index, sub)
    if v is None:
        if od is not None and index in od:
            return f"{od[index].name}[{sub}]"
        return f"0x{index:04X}:{sub}"
    parent = od[index]
    return v.name if v is parent or type(parent).__name__ == "ODVariable" else f"{parent.name}.{v.name}"


def decode_value(od, index: int, sub: int, data: bytes) -> Any:
    v = _var(od, index, sub)
    if v is not None:
        try:
            return v.decode_raw(data)
        except Exception:  # noqa: BLE001
            pass
    if len(data) in (1, 2, 4):
        return int.from_bytes(data, "little")
    return data.hex(" ").upper()


def explain(index: int, value: Any) -> str:
    """对 CiA402 常用对象给出人话解释。"""
    if not isinstance(value, int):
        return ""
    if index == 0x6041:
        return f"状态：{cia402_state(value)}"
    if index == 0x6040:
        return f"命令：{cia402_command(value)}"
    if index in (0x6060, 0x6061):
        v = value - 256 if value > 127 else value
        return MODES.get(v, f"模式 {v}（厂家自定义）" if v < 0 else f"模式 {v}")
    return ""


def pdo_mapping(od, mapping_index: int) -> list[tuple[int, int, int]]:
    """默认 PDO 映射：[(index, sub, bits)]。"""
    if od is None or mapping_index not in od:
        return []
    rec = od[mapping_index]
    try:
        n = rec[0].default or 0
    except (KeyError, IndexError):
        return []
    out = []
    for i in range(1, n + 1):
        try:
            m = rec[i].default
        except (KeyError, IndexError):
            break
        out.append(((m >> 16) & 0xFFFF, (m >> 8) & 0xFF, m & 0xFF))
    return out


def pdo_cob_id(od, comm_index: int, node_id: int, default_base: int) -> int:
    if od is not None and comm_index in od:
        try:
            v = od[comm_index][1].default
            if v is not None:
                return (v & 0x7FF) if (v & 0x7FF) != default_base else default_base + node_id
        except (KeyError, IndexError):
            pass
    return default_base + node_id


def decode_pdo(od, mapping_index: int, data: bytes) -> list[dict]:
    fields = []
    bit = 0
    for index, sub, bits in pdo_mapping(od, mapping_index):
        nbytes = (bits + 7) // 8
        start = bit // 8
        raw = data[start:start + nbytes]
        if len(raw) < nbytes:
            break
        val = decode_value(od, index, sub, raw)
        fields.append({"index": index, "sub": sub, "name": obj_name(od, index, sub), "value": val, "note": explain(index, val)})
        bit += bits
    return fields


# ------------------------------------------------------------------ 主入口


def decode(can_id: int, data: bytes, od=None, extended: bool = False) -> dict:
    """返回 {kind, node, text, fields?}。"""
    if extended:
        return {"kind": "其他", "node": None, "text": "扩展帧（非 CANopen）"}
    fc, node = can_id & 0x780, can_id & 0x7F
    n = len(data)
    if can_id == 0x000:
        if n >= 2:
            tgt = "全部节点" if data[1] == 0 else f"节点 {data[1]}"
            return {"kind": "NMT", "node": data[1] or None, "text": f"{NMT_CMD.get(data[0], f'命令 0x{data[0]:02X}')} → {tgt}"}
        return {"kind": "NMT", "node": None, "text": "长度不对"}
    if can_id == 0x080:
        return {"kind": "SYNC", "node": None, "text": "SYNC" + (f"（计数 {data[0]}）" if n else "")}
    if fc == 0x080 and node:
        if n >= 3:
            code = data[0] | (data[1] << 8)
            if code == 0:
                return {"kind": "EMCY", "node": node, "text": "错误已清除", "fields": [{"name": "error_code", "value": 0}]}
            return {"kind": "EMCY", "node": node, "text": f"紧急报文 0x{code:04X}（{emcy_class(code)}），错误寄存器 0x{data[2]:02X}，厂家数据 {data[3:].hex(' ').upper()}",
                    "fields": [{"name": "error_code", "value": code}, {"name": "error_register", "value": data[2]}]}
    if can_id == 0x100:
        return {"kind": "TIME", "node": None, "text": "时间戳"}
    pdo = {0x180: ("TPDO1", 0x1A00), 0x280: ("TPDO2", 0x1A01), 0x380: ("TPDO3", 0x1A02), 0x480: ("TPDO4", 0x1A03),
           0x200: ("RPDO1", 0x1600), 0x300: ("RPDO2", 0x1601), 0x400: ("RPDO3", 0x1602), 0x500: ("RPDO4", 0x1603)}
    if fc in pdo and node:
        name, mi = pdo[fc]
        fields = decode_pdo(od, mi, data)
        text = "，".join(f"{f['name']} = {f['value']}" + (f"（{f['note']}）" if f["note"] else "") for f in fields) or data.hex(" ").upper()
        return {"kind": name, "node": node, "text": text, "fields": fields}
    if fc in (0x580, 0x600) and node:
        return _decode_sdo(fc == 0x600, node, data, od)
    if fc == 0x700 and node:
        st = data[0] & 0x7F if n else None
        return {"kind": "心跳", "node": node, "text": HB_STATE.get(st, f"状态 0x{st:02X}") if st is not None else "长度不对",
                "fields": [{"name": "nmt_state", "value": st}]}
    if can_id in (0x7E4, 0x7E5):
        return {"kind": "LSS", "node": None, "text": "LSS " + ("应答" if can_id == 0x7E4 else "请求")}
    return {"kind": "其他", "node": None, "text": ""}


def _decode_sdo(is_req: bool, node: int, d: bytes, od) -> dict:
    kind = "SDO 请求" if is_req else "SDO 应答"
    if len(d) < 1:
        return {"kind": kind, "node": node, "text": "长度不对"}
    cs = d[0] >> 5
    idx = d[1] | (d[2] << 8) if len(d) >= 3 else 0
    sub = d[3] if len(d) >= 4 else 0
    name = obj_name(od, idx, sub)
    tag = f"0x{idx:04X}:{sub:02X} {name}"
    if cs == 4:  # abort（两个方向相同）
        code = struct.unpack_from("<I", d, 4)[0] if len(d) >= 8 else 0
        return {"kind": kind, "node": node, "text": f"中止 {tag}：0x{code:08X} {SDO_ABORT.get(code, '')}", "index": idx, "sub": sub, "abort": code}
    if is_req:
        if cs == 1:  # 启动下载（写）
            e, s = d[0] & 0x02, d[0] & 0x01
            if e:
                size = 4 - ((d[0] >> 2) & 0x03) if s else 4
                raw = bytes(d[4:4 + size])
                val = decode_value(od, idx, sub, raw)
                note = explain(idx, val)
                return {"kind": kind, "node": node, "text": f"写 {tag} = {val}" + (f"（{note}）" if note else ""),
                        "index": idx, "sub": sub, "value": val, "write": True}
            size = struct.unpack_from("<I", d, 4)[0] if s and len(d) >= 8 else None
            return {"kind": kind, "node": node, "text": f"写 {tag}（分段，{size} 字节）", "index": idx, "sub": sub, "write": True}
        if cs == 2:
            return {"kind": kind, "node": node, "text": f"读 {tag}", "index": idx, "sub": sub}
        if cs == 0:
            return {"kind": kind, "node": node, "text": f"下载分段 {d[1:8].hex(' ').upper()}"}
        if cs == 3:
            return {"kind": kind, "node": node, "text": "上传分段请求"}
        return {"kind": kind, "node": node, "text": f"命令 0x{d[0]:02X}"}
    # 应答
    if cs == 2:  # 启动上传应答
        e, s = d[0] & 0x02, d[0] & 0x01
        if e:
            size = 4 - ((d[0] >> 2) & 0x03) if s else 4
            raw = bytes(d[4:4 + size])
            val = decode_value(od, idx, sub, raw)
            note = explain(idx, val)
            return {"kind": kind, "node": node, "text": f"{tag} = {val}" + (f"（{note}）" if note else ""), "index": idx, "sub": sub, "value": val}
        size = struct.unpack_from("<I", d, 4)[0] if s and len(d) >= 8 else None
        return {"kind": kind, "node": node, "text": f"{tag}（分段上传，{size} 字节）", "index": idx, "sub": sub}
    if cs == 3:
        return {"kind": kind, "node": node, "text": f"写入成功 {tag}", "index": idx, "sub": sub}
    if cs == 0:
        return {"kind": kind, "node": node, "text": f"上传分段 {d[1:8].hex(' ').upper()}"}
    if cs == 1:
        return {"kind": kind, "node": node, "text": "下载分段确认"}
    return {"kind": kind, "node": node, "text": f"命令 0x{d[0]:02X}"}


def risky_frame(can_id: int, data: bytes, od=None) -> str:
    """原始报文是否可能让电机动作：返回原因，空串表示无风险。"""
    fc = can_id & 0x780
    if can_id == 0x000 and data[:1] in (b"\x01", b"\x81"):
        return "NMT 启动/复位节点：节点进入运行状态后 PDO 会生效"
    if fc in (0x200, 0x300, 0x400, 0x500) and can_id & 0x7F:
        return "RPDO：可能直接写控制字或目标值"
    if fc == 0x600 and can_id & 0x7F and data[:1] and data[0] >> 5 == 1 and len(data) >= 3:
        idx = data[1] | (data[2] << 8)
        if idx in POWER_OBJECTS:
            return f"SDO 写 0x{idx:04X} {POWER_OBJECTS[idx]}"
    return ""
