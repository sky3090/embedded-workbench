"""从 ELF 的 DWARF 调试信息里解析全局变量：地址、类型、结构体成员、数组。

支持的路径写法：var、var.member、var[3]、var.arr[2].x
只处理全局/静态变量（有固定地址的），局部变量没有意义。
"""
from __future__ import annotations

import fnmatch
import re
import struct
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from elftools.elf.elffile import ELFFile

# DW_ATE 编码
ATE_BOOLEAN, ATE_FLOAT, ATE_SIGNED, ATE_SIGNED_CHAR, ATE_UNSIGNED, ATE_UNSIGNED_CHAR = 0x2, 0x4, 0x5, 0x6, 0x8, 0x8 + 0


@dataclass
class TypeInfo:
    kind: str                    # base / struct / union / array / enum / pointer / unknown
    name: str = ""
    size: int = 0
    encoding: str = ""           # 基本类型：int / uint / float / bool
    members: list[tuple[str, int, "TypeInfo"]] = field(default_factory=list)  # 结构体：(名, 偏移, 类型)
    elem: "TypeInfo | None" = None   # 数组元素
    count: int = 0                   # 数组长度
    enumerators: dict[int, str] = field(default_factory=dict)

    def describe(self) -> str:
        if self.kind == "array" and self.elem:
            return f"{self.elem.describe()}[{self.count}]"
        if self.kind in ("struct", "union"):
            return f"{self.kind} {self.name or '(匿名)'}"
        return self.name or self.kind


@dataclass
class Leaf:
    path: str
    addr: int
    type: TypeInfo


@dataclass
class VarInfo:
    name: str
    addr: int
    type: TypeInfo
    file: str = ""


_PATH_TOKEN = re.compile(r"\.?([A-Za-z_]\w*)|\[(\d+)\]")


def parse_path(path: str) -> list[str | int]:
    out: list[str | int] = []
    pos = 0
    path = path.strip()
    while pos < len(path):
        m = _PATH_TOKEN.match(path, pos)
        if not m or m.end() == pos:
            raise ValueError(f"变量路径写法不对：{path}")
        out.append(m.group(1) if m.group(1) is not None else int(m.group(2)))
        pos = m.end()
    if not out or not isinstance(out[0], str):
        raise ValueError(f"变量路径写法不对：{path}")
    return out


class ElfSymbols:
    """解析一次后缓存。DWARF 很大时首次解析要几秒。"""

    def __init__(self, path: Path):
        self.path = Path(path)
        self.mtime = self.path.stat().st_mtime
        self.vars: dict[str, VarInfo] = {}
        self.sections: list[tuple[int, bytes]] = []   # (地址, 初始内容)，模拟后端用
        self._types: dict[int, TypeInfo] = {}
        self._load()

    # ------------------------------------------------------------ 解析
    def _load(self) -> None:
        with open(self.path, "rb") as f:
            elf = ELFFile(f)
            for sec in elf.iter_sections():
                if not (sec["sh_flags"] & 0x2) or sec["sh_size"] == 0:   # SHF_ALLOC
                    continue
                if sec["sh_type"] == "SHT_NOBITS":
                    self.sections.append((sec["sh_addr"], bytes(sec["sh_size"])))
                elif sec["sh_type"] == "SHT_PROGBITS":
                    self.sections.append((sec["sh_addr"], sec.data()))
            symtab_sizes: dict[str, tuple[int, int]] = {}
            symtab = elf.get_section_by_name(".symtab")
            if symtab is not None:
                for s in symtab.iter_symbols():
                    if s["st_info"]["type"] == "STT_OBJECT" and s.name:
                        symtab_sizes[s.name] = (s["st_value"], s["st_size"])
            if elf.has_dwarf_info():
                self._load_dwarf(elf.get_dwarf_info())
            # 没有调试信息的符号：只知道地址和大小，按字节数组处理
            for name, (addr, size) in symtab_sizes.items():
                if name not in self.vars and size:
                    t = TypeInfo("array", size=size, elem=TypeInfo("base", "uint8_t", 1, "uint"), count=size)
                    self.vars[name] = VarInfo(name, addr, t)

    def _load_dwarf(self, dwarf) -> None:
        for cu in dwarf.iter_CUs():
            top = cu.get_top_DIE()
            cu_file = top.attributes["DW_AT_name"].value.decode("utf-8", "replace") if "DW_AT_name" in top.attributes else ""
            for die in top.iter_children():
                if die.tag != "DW_TAG_variable":
                    continue
                loc = die.attributes.get("DW_AT_location")
                if loc is None or loc.form not in ("DW_FORM_exprloc", "DW_FORM_block1"):
                    continue
                expr = loc.value
                if not expr or expr[0] != 0x03 or len(expr) < 5:   # DW_OP_addr
                    continue
                addr = int.from_bytes(bytes(expr[1:5]), "little")
                decl = die
                if "DW_AT_specification" in die.attributes:
                    decl = die.get_DIE_from_attribute("DW_AT_specification")
                elif "DW_AT_abstract_origin" in die.attributes:
                    decl = die.get_DIE_from_attribute("DW_AT_abstract_origin")
                name_attr = decl.attributes.get("DW_AT_name")
                if name_attr is None:
                    continue
                name = name_attr.value.decode("utf-8", "replace")
                tdie = decl if "DW_AT_type" in decl.attributes else die
                t = self._type(tdie.get_DIE_from_attribute("DW_AT_type")) if "DW_AT_type" in tdie.attributes else TypeInfo("unknown")
                # 同名 static 变量出现在多个文件：后来者用 文件名::变量名
                key = name if name not in self.vars else f"{Path(cu_file).name}::{name}"
                self.vars[key] = VarInfo(name, addr, t, cu_file)

    def _type(self, die, depth: int = 0) -> TypeInfo:
        if die.offset in self._types:
            return self._types[die.offset]
        if depth > 40:
            return TypeInfo("unknown")
        tag = die.tag
        name = die.attributes["DW_AT_name"].value.decode("utf-8", "replace") if "DW_AT_name" in die.attributes else ""
        size = die.attributes["DW_AT_byte_size"].value if "DW_AT_byte_size" in die.attributes else 0
        if tag in ("DW_TAG_typedef", "DW_TAG_volatile_type", "DW_TAG_const_type", "DW_TAG_restrict_type", "DW_TAG_atomic_type"):
            if "DW_AT_type" not in die.attributes:
                t = TypeInfo("unknown", name)
            else:
                inner = self._type(die.get_DIE_from_attribute("DW_AT_type"), depth + 1)
                t = inner
                if tag == "DW_TAG_typedef" and inner.kind in ("base", "enum", "struct", "union"):
                    t = TypeInfo(**{**inner.__dict__, "name": name})
            self._types[die.offset] = t
            return t
        if tag == "DW_TAG_base_type":
            enc = die.attributes["DW_AT_encoding"].value if "DW_AT_encoding" in die.attributes else ATE_UNSIGNED
            e = {ATE_FLOAT: "float", ATE_BOOLEAN: "bool", ATE_SIGNED: "int", ATE_SIGNED_CHAR: "int"}.get(enc, "uint")
            t = TypeInfo("base", name, size, e)
        elif tag == "DW_TAG_pointer_type":
            t = TypeInfo("pointer", "pointer", size or 4, "uint")
        elif tag == "DW_TAG_enumeration_type":
            t = TypeInfo("enum", name, size or 4, "int")
            for c in die.iter_children():
                if c.tag == "DW_TAG_enumerator" and "DW_AT_name" in c.attributes:
                    t.enumerators[int(c.attributes["DW_AT_const_value"].value)] = c.attributes["DW_AT_name"].value.decode()
        elif tag in ("DW_TAG_structure_type", "DW_TAG_union_type"):
            t = TypeInfo("struct" if tag == "DW_TAG_structure_type" else "union", name, size)
            self._types[die.offset] = t   # 先占位，防止自引用结构体死循环
            for m in die.iter_children():
                if m.tag != "DW_TAG_member" or "DW_AT_type" not in m.attributes:
                    continue
                mname = m.attributes["DW_AT_name"].value.decode("utf-8", "replace") if "DW_AT_name" in m.attributes else ""
                off = 0
                if "DW_AT_data_member_location" in m.attributes:
                    v = m.attributes["DW_AT_data_member_location"].value
                    if isinstance(v, int):
                        off = v
                    elif isinstance(v, list) and v and v[0] == 0x23:   # DW_OP_plus_uconst
                        off = _uleb(v[1:])
                if "DW_AT_bit_size" in m.attributes:
                    continue   # 位域暂不支持
                t.members.append((mname, off, self._type(m.get_DIE_from_attribute("DW_AT_type"), depth + 1)))
            return t
        elif tag == "DW_TAG_array_type":
            elem = self._type(die.get_DIE_from_attribute("DW_AT_type"), depth + 1) if "DW_AT_type" in die.attributes else TypeInfo("unknown")
            dims = []
            for c in die.iter_children():
                if c.tag == "DW_TAG_subrange_type":
                    if "DW_AT_count" in c.attributes:
                        dims.append(int(c.attributes["DW_AT_count"].value))
                    elif "DW_AT_upper_bound" in c.attributes and isinstance(c.attributes["DW_AT_upper_bound"].value, int):
                        dims.append(int(c.attributes["DW_AT_upper_bound"].value) + 1)
                    else:
                        dims.append(0)
            # 多维数组：从最内层往外包
            t = elem
            for n in reversed(dims or [0]):
                t = TypeInfo("array", size=n * (t.size or 0), elem=t, count=n)
        else:
            t = TypeInfo("unknown", name, size)
        self._types[die.offset] = t
        return t

    # ------------------------------------------------------------ 查询
    def search(self, pattern: str, limit: int = 100) -> list[dict]:
        pat = pattern if any(c in pattern for c in "*?[") else f"*{pattern}*"
        out = []
        for key, v in self.vars.items():
            if fnmatch.fnmatchcase(key.lower(), pat.lower()):
                out.append({"name": key, "addr": f"0x{v.addr:08X}", "type": v.type.describe(), "size": v.type.size, "file": Path(v.file).name})
                if len(out) >= limit:
                    break
        return out

    def resolve(self, path: str) -> Leaf:
        toks = parse_path(path)
        head = str(toks[0])
        # 支持 文件名::变量名
        if "::" in path.split(".")[0].split("[")[0]:
            head = path.split(".")[0].split("[")[0]
            toks[0] = head
        v = self.vars.get(head)
        if v is None:
            raise KeyError(f"ELF 里找不到变量 {head}")
        addr, t = v.addr, v.type
        for tok in toks[1:]:
            if isinstance(tok, int):
                if t.kind != "array" or t.elem is None:
                    raise KeyError(f"{path}：{t.describe()} 不是数组")
                if t.count and tok >= t.count:
                    raise KeyError(f"{path}：下标 {tok} 越界（长度 {t.count}）")
                addr += tok * (t.elem.size or 0)
                t = t.elem
            else:
                if t.kind not in ("struct", "union"):
                    raise KeyError(f"{path}：{t.describe()} 没有成员 {tok}")
                found = next(((o, mt) for n, o, mt in t.members if n == tok), None)
                if found is None:
                    names = ", ".join(n for n, _, _ in t.members[:30])
                    raise KeyError(f"{path}：没有成员 {tok}（可用：{names}）")
                addr += found[0]
                t = found[1]
        return Leaf(path, addr, t)

    def leaves(self, path: str, limit: int = 64) -> list[Leaf]:
        """把结构体/数组展开成可读的基本类型叶子。"""
        root = self.resolve(path)
        out: list[Leaf] = []

        def walk(p: str, addr: int, t: TypeInfo) -> None:
            if len(out) >= limit:
                return
            if t.kind in ("base", "enum", "pointer"):
                out.append(Leaf(p, addr, t))
            elif t.kind in ("struct", "union"):
                for n, o, mt in t.members:
                    walk(f"{p}.{n}", addr + o, mt)
            elif t.kind == "array" and t.elem is not None:
                for i in range(min(t.count, limit)):
                    walk(f"{p}[{i}]", addr + i * (t.elem.size or 0), t.elem)

        walk(root.path, root.addr, root.type)
        return out


def _uleb(data) -> int:
    result = shift = 0
    for b in data:
        result |= (b & 0x7F) << shift
        if not b & 0x80:
            break
        shift += 7
    return result


def decode(t: TypeInfo, raw: bytes) -> Any:
    n = t.size
    if t.encoding == "float":
        return struct.unpack("<f" if n == 4 else "<d", raw[:n])[0]
    signed = t.encoding == "int"
    v = int.from_bytes(raw[:n], "little", signed=signed)
    if t.encoding == "bool":
        return bool(v)
    if t.kind == "enum" and v in t.enumerators:
        return f"{v} ({t.enumerators[v]})"
    return v


def encode(t: TypeInfo, value: Any) -> bytes:
    n = t.size
    if t.encoding == "float":
        return struct.pack("<f" if n == 4 else "<d", float(value))
    if isinstance(value, str):
        s = value.strip()
        if t.kind == "enum":
            for k, name in t.enumerators.items():
                if name == s:
                    value = k
                    break
        if isinstance(value, str):
            value = int(s, 0) if s.lstrip("-").isalnum() else int(float(s))
    if isinstance(value, bool):
        value = int(value)
    if isinstance(value, float):
        value = int(value)
    signed = t.encoding == "int" and value < 0
    return int(value).to_bytes(n, "little", signed=signed)


_cache: dict[str, ElfSymbols] = {}
_cache_lock = threading.Lock()


def load(path: Path) -> ElfSymbols:
    key = str(Path(path).resolve())
    with _cache_lock:
        cached = _cache.get(key)
        if cached and cached.mtime == Path(path).stat().st_mtime:
            return cached
    syms = ElfSymbols(Path(path))
    with _cache_lock:
        _cache[key] = syms
    return syms
