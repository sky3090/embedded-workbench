"""内存布局：从 ELF 读段、符号（函数/变量的地址和大小）、所属源文件，按项目配置的内存区域统计占用，
检查热路径函数是否落在指定区域，按地址反查函数（定位被打断的 PC），以及两次构建之间的对比。

每个不同的 ELF（按内容哈希）分析一次，结果存成快照 data/memmaps/p<项目>/<哈希>.json，
以后就算构建目录被覆盖，也能拿旧快照和新构建对比。
"""
from __future__ import annotations

import bisect
import fnmatch
import hashlib
import json
import re
import threading
import time
from pathlib import Path

from elftools.elf.elffile import ELFFile

from ..config import DATA_DIR

SNAP_DIR = DATA_DIR / "memmaps"
_SIZE_RE = re.compile(r"^\+?(0x[0-9a-fA-F]+|\d+)\s*([kKmM]?)$")


class MemmapError(RuntimeError):
    pass


# ---------------------------------------------------------------- ELF 分析


def file_sha(path: Path) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:12]


def analyze_elf(path: Path) -> dict:
    """返回 {sections, symbols, files, markers}。符号：{n 名, a 地址, s 大小, t F/O, f 文件下标}。"""
    with open(path, "rb") as fh:
        elf = ELFFile(fh)
        segs = [s for s in elf.iter_segments() if s["p_type"] == "PT_LOAD"]
        sections = []
        for sec in elf.iter_sections():
            if not (sec["sh_flags"] & 0x2) or sec["sh_size"] == 0:
                continue
            addr, size, off = sec["sh_addr"], sec["sh_size"], sec["sh_offset"]
            nobits = sec["sh_type"] == "SHT_NOBITS"
            lma = addr
            for sg in segs:
                if sg["p_vaddr"] <= addr < sg["p_vaddr"] + max(sg["p_memsz"], 1):
                    lma = sg["p_paddr"] + (addr - sg["p_vaddr"])
                    break
            sections.append({"name": sec.name, "addr": addr, "size": size, "lma": lma, "nobits": nobits,
                             "write": bool(sec["sh_flags"] & 0x1), "exec": bool(sec["sh_flags"] & 0x4)})

        # 源文件归属：DWARF aranges（地址 → 编译单元）；没有调试信息时退回 STT_FILE（只对 static 符号准确）
        cu_name: dict[int, str] = {}
        aranges = None
        dwarf = elf.get_dwarf_info() if elf.has_dwarf_info() else None
        if dwarf is not None:
            try:
                aranges = dwarf.get_aranges()
            except Exception:  # noqa: BLE001
                aranges = None

        def cu_of(addr: int) -> str:
            if aranges is None or dwarf is None:
                return ""
            try:
                off = aranges.cu_offset_at_addr(addr)
            except Exception:  # noqa: BLE001
                return ""
            if off is None:
                return ""
            if off not in cu_name:
                try:
                    top = dwarf.get_CU_at(off).get_top_DIE()
                    cu_name[off] = top.attributes["DW_AT_name"].value.decode("utf-8", "replace") if "DW_AT_name" in top.attributes else ""
                except Exception:  # noqa: BLE001
                    cu_name[off] = ""
            return cu_name[off]

        files: list[str] = []
        file_idx: dict[str, int] = {}

        def fidx(name: str) -> int:
            name = name.replace("\\", "/")
            if name not in file_idx:
                file_idx[name] = len(files)
                files.append(name)
            return file_idx[name]

        symbols = []
        markers = []
        symtab = elf.get_section_by_name(".symtab")
        if symtab is None:
            raise MemmapError("ELF 里没有符号表（被 strip 过？）")
        cur_file = ""
        sec_ranges = [(s["addr"], s["addr"] + s["size"]) for s in sections]
        for s in symtab.iter_symbols():
            typ = s["st_info"]["type"]
            if typ == "STT_FILE":
                cur_file = s.name
                continue
            if not s.name or s["st_shndx"] == "SHN_UNDEF":
                continue
            val = s["st_value"]
            if typ in ("STT_FUNC", "STT_OBJECT") and s["st_size"] > 0:
                addr = val & ~1 if typ == "STT_FUNC" else val
                local = s["st_info"]["bind"] == "STB_LOCAL"
                src = cu_of(addr) or (cur_file if local else "")
                symbols.append({"n": s.name, "a": addr, "s": s["st_size"], "t": "F" if typ == "STT_FUNC" else "O",
                                "f": fidx(src) if src else -1, "l": local})
            elif typ == "STT_NOTYPE" and s.name.startswith("_") and not re.search(r"size|length", s.name, re.I):
                # 链接脚本定义的边界符号（_sdata、_ebss、_sp…）；绝对符号只要像地址的
                if s["st_shndx"] == "SHN_ABS" and not any(a <= val <= b for a, b in sec_ranges) and val < 0x1000_0000:
                    continue
                markers.append({"name": s.name, "addr": val})
        # aranges 只覆盖代码；变量用 DWARF 变量表（elfsyms 已经解析并缓存）补上所属文件
        if any(s["f"] < 0 and s["t"] == "O" for s in symbols) and dwarf is not None:
            from ..hardware import elfsyms

            try:
                by_addr = {v.addr: v.file for v in elfsyms.load(path).vars.values() if v.file}
            except Exception:  # noqa: BLE001
                by_addr = {}
            for s in symbols:
                if s["f"] < 0 and s["t"] == "O" and s["a"] in by_addr:
                    s["f"] = fidx(by_addr[s["a"]])
        symbols.sort(key=lambda x: x["a"])
        markers.sort(key=lambda x: x["addr"])
        # 去重：同一地址同名的（别名）只留一个
        seen = set()
        uniq = []
        for m in markers:
            if (m["name"], m["addr"]) not in seen:
                seen.add((m["name"], m["addr"]))
                uniq.append(m)
        return {"sections": sections, "symbols": symbols, "files": files, "markers": uniq}


# ---------------------------------------------------------------- 区域配置


def _parse_num(tok: str) -> tuple[int, bool]:
    """返回 (数值, 是否是大小)。K/M 结尾或 + 开头的是大小，其余是地址。"""
    m = _SIZE_RE.match(tok.strip())
    if not m:
        raise MemmapError(f"看不懂的数：{tok}")
    v = int(m.group(1), 0)
    unit = m.group(2).lower()
    v *= {"": 1, "k": 1024, "m": 1024 * 1024}[unit]
    return v, bool(unit) or tok.strip().startswith("+")


def parse_regions(text: str) -> list[dict]:
    """一行一个：名称 起始 结束|大小 [fast]。例：Flash 0x08000000 512K；RAM 0x20000000 128K；CCM 0x10000000 64K fast"""
    out = []
    for n, raw in enumerate((text or "").splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 3:
            raise MemmapError(f"内存区域第 {n} 行要写：名称 起始 结束或大小")
        flags = [p.lower() for p in parts[3:]]
        start, _ = _parse_num(parts[1])
        v, is_size = _parse_num(parts[2])
        end = start + v if is_size else v
        if end <= start:
            raise MemmapError(f"内存区域第 {n} 行：结束地址要大于起始地址")
        out.append({"name": parts[0], "start": start, "end": end, "fast": "fast" in flags})
    return out


def default_regions(sections: list[dict]) -> list[dict]:
    """没配置时按地址高位粗分（只能看分布，算不出占用率）。"""
    names = {0x08: "Flash", 0x20: "RAM", 0x10: "CCM/TCM", 0x00: "ITCM/Flash", 0x24: "RAM_D1", 0x30: "RAM_D2", 0x38: "RAM_D3"}
    groups: dict[int, list[int]] = {}
    for s in sections:
        for a, sz in ((s["addr"], s["size"]), (s["lma"], 0 if s["nobits"] else s["size"])):
            if sz:
                hi = a >> 24
                lo, up = groups.get(hi, [a, a + sz])
                groups[hi] = [min(lo, a), max(up, a + sz)]
    return [{"name": names.get(hi, f"0x{hi:02X}xxxxxx"), "start": lo, "end": up, "fast": False, "auto": True}
            for hi, (lo, up) in sorted(groups.items())]


def parse_hot_rules(text: str) -> list[tuple[str, str]]:
    out = []
    for n, raw in enumerate((text or "").splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if "@" not in line:
            raise MemmapError(f"热路径规则第 {n} 行要写成：函数通配符 @ 区域名")
        pat, region = line.split("@", 1)
        out.append((pat.strip(), region.strip()))
    return out


# ---------------------------------------------------------------- 视图


def _overlap(a0: int, a1: int, b0: int, b1: int) -> int:
    return max(0, min(a1, b1) - max(a0, b0))


def _used(occ: list[tuple[int, int, str]], start: int, end: int) -> int:
    """区域里被占用的字节数（重叠的区间只算一次）。"""
    iv = sorted((max(a0, start), min(a1, end)) for a0, a1, _ in occ if _overlap(a0, a1, start, end))
    used = 0
    cur0 = cur1 = None
    for p0, p1 in iv:
        if cur1 is None or p0 > cur1:
            if cur1 is not None:
                used += cur1 - cur0  # type: ignore[operator]
            cur0, cur1 = p0, p1
        else:
            cur1 = max(cur1, p1)
    if cur1 is not None:
        used += cur1 - cur0  # type: ignore[operator]
    return used


def _occupancy(sections: list[dict]) -> list[tuple[int, int, str]]:
    """所有占地址的区间：运行地址（VMA），以及 .data 这类在 Flash 里的初值副本（LMA）。"""
    out = []
    for s in sections:
        out.append((s["addr"], s["addr"] + s["size"], s["name"]))
        if not s["nobits"] and s["lma"] != s["addr"]:
            out.append((s["lma"], s["lma"] + s["size"], s["name"] + "（初值）"))
    return out


def region_of(addr: int, regions: list[dict]) -> str:
    for r in regions:
        if r["start"] <= addr < r["end"]:
            return r["name"]
    return ""


def layout(snap: dict, regions_text: str, hot_text: str, top: int = 40) -> dict:
    secs = snap["sections"]
    syms = snap["symbols"]
    files = snap["files"]
    configured = bool((regions_text or "").strip())
    regions = parse_regions(regions_text) if configured else default_regions(secs)
    occ = _occupancy(secs)
    out_regions = []
    for r in regions:
        size = r["end"] - r["start"]
        parts = []
        for a0, a1, name in occ:
            ov = _overlap(a0, a1, r["start"], r["end"])
            if ov:
                parts.append({"name": name, "start": max(a0, r["start"]), "size": ov})
        parts.sort(key=lambda p: p["start"])
        used = _used(occ, r["start"], r["end"])
        in_r = [s for s in syms if r["start"] <= s["a"] < r["end"]]
        by_file: dict[str, list[int]] = {}
        for s in in_r:
            k = files[s["f"]] if s["f"] >= 0 else "（未知文件）"
            agg = by_file.setdefault(k, [0, 0, 0])
            agg[0 if s["t"] == "F" else 1] += s["s"]
            agg[2] += 1
        top_files = sorted(({"file": k, "code": v[0], "data": v[1], "count": v[2]} for k, v in by_file.items()),
                           key=lambda x: -(x["code"] + x["data"]))[:top]
        top_syms = sorted(in_r, key=lambda s: -s["s"])[:top]
        markers = [m for m in snap["markers"] if r["start"] <= m["addr"] < r["end"]]
        out_regions.append({
            "name": r["name"], "start": r["start"], "end": r["end"], "size": size, "fast": r["fast"],
            "auto": r.get("auto", False), "used": used, "free": size - used,
            "high": max((p["start"] + p["size"] for p in parts), default=r["start"]),
            "parts": parts, "markers": markers,
            "top_files": top_files,
            "top_symbols": [_sym_out(s, files) for s in top_syms],
            "func_count": sum(1 for s in in_r if s["t"] == "F"),
        })

    hot = []
    if (hot_text or "").strip():
        rnames = {r["name"]: r for r in regions}
        for pat, rname in parse_hot_rules(hot_text):
            reg = rnames.get(rname)
            matched = [s for s in syms if s["t"] == "F" and fnmatch.fnmatchcase(s["n"], pat)]
            bad = []
            for s in matched:
                if reg is None or not (reg["start"] <= s["a"] < reg["end"]):
                    bad.append({**_sym_out(s, files), "region": region_of(s["a"], regions)})
            hot.append({"pattern": pat, "region": rname, "region_missing": reg is None, "matched": len(matched),
                        "outside": bad, "ok": reg is not None and bool(matched) and not bad})

    totals = {"text": 0, "data": 0, "bss": 0}
    for s in secs:
        if s["nobits"]:
            totals["bss"] += s["size"]
        elif s["write"]:
            totals["data"] += s["size"]
        else:
            totals["text"] += s["size"]
    return {
        "configured": configured,
        "regions": out_regions,
        "sections": secs,
        "hot": hot,
        "totals": totals,
        "symbol_count": len(syms),
        "func_count": sum(1 for s in syms if s["t"] == "F"),
    }


def _sym_out(s: dict, files: list[str]) -> dict:
    return {"name": s["n"], "addr": s["a"], "size": s["s"], "kind": "func" if s["t"] == "F" else "var",
            "file": files[s["f"]] if s["f"] >= 0 else ""}


def lookup(snap: dict, addrs: list[int], regions_text: str) -> list[dict]:
    """地址反查：落在哪个函数/变量里（+偏移），属于哪个区域。PC 的最低位（Thumb）会被忽略。"""
    syms = snap["symbols"]
    starts = [s["a"] for s in syms]
    try:
        regions = parse_regions(regions_text) if (regions_text or "").strip() else default_regions(snap["sections"])
    except MemmapError:
        regions = default_regions(snap["sections"])
    out = []
    for a in addrs:
        a2 = a & ~1
        i = bisect.bisect_right(starts, a2) - 1
        hit = None
        # 同地址可能有多个符号（别名）；往前找第一个覆盖它的
        for j in range(i, max(-1, i - 8), -1):
            s = syms[j]
            if s["a"] <= a2 < s["a"] + s["s"]:
                hit = s
                break
        out.append({"addr": a, "symbol": hit["n"] if hit else "", "offset": a2 - hit["a"] if hit else 0,
                    "kind": ("func" if hit["t"] == "F" else "var") if hit else "",
                    "file": (snap["files"][hit["f"]] if hit and hit["f"] >= 0 else ""),
                    "region": region_of(a2, regions)})
    return out


def diff(a: dict, b: dict, regions_text: str, top: int = 60) -> dict:
    """a = 基准（旧），b = 对比（新）。"""
    try:
        regions = parse_regions(regions_text) if (regions_text or "").strip() else default_regions(b["sections"])
    except MemmapError:
        regions = default_regions(b["sections"])

    def keyed(snap: dict) -> dict[str, dict]:
        out: dict[str, dict] = {}
        for s in snap["symbols"]:
            k = s["n"]
            if k in out:   # 同名 static：带上文件名区分
                f = snap["files"][s["f"]] if s["f"] >= 0 else "?"
                k = f"{Path(f).name}:{s['n']}"
            out[k] = s
        return out

    ka, kb = keyed(a), keyed(b)
    changed, moved = [], []
    for k in ka.keys() & kb.keys():
        sa, sb = ka[k], kb[k]
        ra, rb = region_of(sa["a"], regions), region_of(sb["a"], regions)
        if sa["s"] != sb["s"]:
            changed.append({"name": k, "kind": "func" if sb["t"] == "F" else "var", "old": sa["s"], "new": sb["s"],
                            "delta": sb["s"] - sa["s"], "region": rb})
        if ra != rb:
            moved.append({"name": k, "kind": "func" if sb["t"] == "F" else "var", "size": sb["s"], "from": ra or "区域外",
                          "to": rb or "区域外", "old_addr": sa["a"], "new_addr": sb["a"]})
    added = [{"name": k, "kind": "func" if kb[k]["t"] == "F" else "var", "size": kb[k]["s"],
              "region": region_of(kb[k]["a"], regions)} for k in kb.keys() - ka.keys()]
    removed = [{"name": k, "kind": "func" if ka[k]["t"] == "F" else "var", "size": ka[k]["s"],
                "region": region_of(ka[k]["a"], regions)} for k in ka.keys() - kb.keys()]

    secs_a = {s["name"]: s for s in a["sections"]}
    secs_b = {s["name"]: s for s in b["sections"]}
    sections = []
    for n in list(secs_a) + [x for x in secs_b if x not in secs_a]:
        sa, sb = secs_a.get(n), secs_b.get(n)
        sections.append({"name": n, "old": sa["size"] if sa else None, "new": sb["size"] if sb else None,
                         "old_addr": sa["addr"] if sa else None, "new_addr": sb["addr"] if sb else None,
                         "delta": (sb["size"] if sb else 0) - (sa["size"] if sa else 0)})

    occ_a, occ_b = _occupancy(a["sections"]), _occupancy(b["sections"])
    reg = []
    for r in regions:
        ua = _used(occ_a, r["start"], r["end"])
        ub = _used(occ_b, r["start"], r["end"])
        reg.append({"name": r["name"], "size": r["end"] - r["start"], "old": ua, "new": ub, "delta": ub - ua})

    def by_abs(rows: list[dict], key: str) -> list[dict]:
        return sorted(rows, key=lambda x: -abs(x[key]))[:top]

    return {
        "sections": sections,
        "regions": reg,
        "changed": by_abs(changed, "delta"),
        "added": by_abs(added, "size"),
        "removed": by_abs(removed, "size"),
        "moved": sorted(moved, key=lambda x: -x["size"])[:top],
        "counts": {"changed": len(changed), "added": len(added), "removed": len(removed), "moved": len(moved)},
        "symbol_delta": sum(x["delta"] for x in changed) + sum(x["size"] for x in added) - sum(x["size"] for x in removed),
    }


# ---------------------------------------------------------------- 快照


class SnapshotStore:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._mem: dict[str, dict] = {}

    def _dir(self, pid: int) -> Path:
        d = SNAP_DIR / f"p{pid}"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def index(self, pid: int) -> list[dict]:
        f = self._dir(pid) / "index.json"
        if not f.is_file():
            return []
        try:
            return json.loads(f.read_text("utf-8"))
        except (OSError, json.JSONDecodeError):
            return []

    def _save_index(self, pid: int, items: list[dict]) -> None:
        f = self._dir(pid) / "index.json"
        tmp = f.with_suffix(".tmp")
        tmp.write_text(json.dumps(items, ensure_ascii=False, indent=1), "utf-8")
        tmp.replace(f)

    def ensure(self, pid: int, elf: Path, label: str, source: str, commit: str = "") -> dict:
        """ELF 的快照（没有就分析并保存）。返回索引条目。"""
        sha = file_sha(elf)
        with self._lock:
            items = self.index(pid)
            hit = next((x for x in items if x["sha"] == sha), None)
            if hit:
                if source == "release" and hit.get("source") != "release":   # 发布版的名字更好认
                    hit.update(label=label, source=source)
                    self._save_index(pid, items)
                return hit
        data = analyze_elf(elf)
        meta = {"sha": sha, "label": label, "source": source, "commit": commit, "elf": elf.name, "path": str(elf),
                "mtime": elf.stat().st_mtime, "created": time.time(), "size": elf.stat().st_size,
                "totals": {"text": sum(s["size"] for s in data["sections"] if not s["nobits"] and not s["write"]),
                           "data": sum(s["size"] for s in data["sections"] if not s["nobits"] and s["write"]),
                           "bss": sum(s["size"] for s in data["sections"] if s["nobits"])}}
        (self._dir(pid) / f"{sha}.json").write_text(json.dumps({**meta, **data}, ensure_ascii=False), "utf-8")
        with self._lock:
            items = [x for x in self.index(pid) if x["sha"] != sha]
            items.append(meta)
            items.sort(key=lambda x: x["mtime"], reverse=True)
            self._save_index(pid, items[:200])
            self._mem[f"{pid}/{sha}"] = {**meta, **data}
        return meta

    def load(self, pid: int, sha: str) -> dict:
        if not re.fullmatch(r"[0-9a-f]{6,40}", sha):
            raise MemmapError("快照编号不对")
        key = f"{pid}/{sha}"
        if key in self._mem:
            return self._mem[key]
        f = self._dir(pid) / f"{sha}.json"
        if not f.is_file():
            raise MemmapError(f"没有快照 {sha}")
        data = json.loads(f.read_text("utf-8"))
        with self._lock:
            if len(self._mem) > 16:
                self._mem.pop(next(iter(self._mem)))
            self._mem[key] = data
        return data

    def delete(self, pid: int, sha: str) -> None:
        if not re.fullmatch(r"[0-9a-f]{6,40}", sha):
            raise MemmapError("快照编号不对")
        with self._lock:
            items = [x for x in self.index(pid) if x["sha"] != sha]
            self._save_index(pid, items)
            (self._dir(pid) / f"{sha}.json").unlink(missing_ok=True)
            self._mem.pop(f"{pid}/{sha}", None)


snapshots = SnapshotStore()
