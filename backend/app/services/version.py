"""版本号宏：解析 / 修改 C 头文件里的 #define，生成 tag。保留十六进制写法、括号、注释、换行和编码。"""
from __future__ import annotations

import re
from pathlib import Path

from . import gitops

DEFINE_RE = re.compile(
    r"^(?P<pre>[ \t]*#[ \t]*define[ \t]+)(?P<name>[A-Za-z_]\w*)(?P<sp>[ \t]+)"
    r"(?P<lp>\(?[ \t]*)(?P<val>0[xX][0-9a-fA-F]+|\d+|[A-Za-z_]\w*)(?P<suf>[uUlL]*)(?P<rp>[ \t]*\)?)(?P<rest>.*)$"
)


def _num(lit: str) -> int | None:
    try:
        return int(lit, 16) if lit.lower().startswith("0x") else int(lit) if lit.isdigit() else None
    except ValueError:
        return None


def parse_macros(text: str) -> list[dict]:
    """返回文件里所有 #define 的数值：[{name, value, literal, editable}]。引用其他宏的会解析一层到底。"""
    raw: dict[str, str] = {}
    order: list[str] = []
    for line in text.splitlines():
        m = DEFINE_RE.match(line)
        if m and m.group("name") not in raw:
            raw[m.group("name")] = m.group("val")
            order.append(m.group("name"))

    def resolve(name: str, depth: int = 0) -> int | None:
        if depth > 10 or name not in raw:
            return None
        v = _num(raw[name])
        return v if v is not None else resolve(raw[name], depth + 1)

    out = []
    for n in order:
        v = resolve(n)
        if v is not None:
            out.append({"name": n, "value": v, "literal": raw[n], "editable": _num(raw[n]) is not None})
    return out


def apply_changes(text: str, changes: dict[str, int]) -> tuple[str, list[str]]:
    """把 changes 里的宏改成新值。只改直接写数字的宏；保持原来的进制和位宽。"""
    lines = text.splitlines(keepends=True)
    done: list[str] = []
    for i, line in enumerate(lines):
        body = line.rstrip("\r\n")
        eol = line[len(body):]
        m = DEFINE_RE.match(body)
        if not m or m.group("name") not in changes or m.group("name") in done:
            continue
        old = m.group("val")
        if _num(old) is None:
            raise ValueError(f"{m.group('name')} 的值是 {old}，不是数字，不能自动修改")
        new = int(changes[m.group("name")])
        if old.lower().startswith("0x"):
            digits = old[2:]
            case = "x" if any(c.islower() for c in digits) else "X"   # 保持原来的大小写
            lit = old[:2] + format(new, f"0{len(digits)}{case}")
        else:
            lit = str(new)
        lines[i] = body[: m.start("val")] + lit + body[m.end("val"):] + eol
        done.append(m.group("name"))
    missing = set(changes) - set(done)
    if missing:
        raise ValueError(f"文件里找不到这些宏：{', '.join(sorted(missing))}")
    return "".join(lines), done


def read_text(path: Path) -> tuple[str, str]:
    data = path.read_bytes()
    try:
        return data.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        return data.decode("gb18030"), "gb18030"


def render_tag(template: str, values: dict[str, int]) -> str:
    class D(dict):
        def __missing__(self, k):
            return "{" + k + "}"
    return template.format_map(D(values))


def next_semver(tags: list[str]) -> str:
    """没有版本文件时：取最新的 vX.Y.Z，修订号 +1；没有 tag 时从 v0.1.0 开始。"""
    best = None
    for t in tags:
        m = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", t.strip())
        if m:
            v = tuple(int(x) for x in m.groups())
            best = max(best, v) if best else v
    if not best:
        return "v0.1.0"
    return f"v{best[0]}.{best[1]}.{best[2] + 1}"


def version_info(repo: Path, ref: str, version_file: str, bump: str, template: str) -> dict:
    """从 ref 上的版本文件读宏，给出建议的新值和 tag。"""
    tags = gitops.git(repo, "tag", "--list", check=False).split()
    if not version_file.strip():
        return {"file": "", "macros": [], "suggested": {}, "tag": next_semver(tags), "template": "", "existing_tags": tags[-20:]}
    data = gitops.file_at(repo, ref, version_file.strip())
    if data is None:
        return {"file": version_file, "error": f"{ref[:10]} 上没有 {version_file}", "macros": [], "suggested": {},
                "tag": next_semver(tags), "template": "", "existing_tags": tags[-20:]}
    macros = parse_macros(gitops.decode_text(data))
    values = {m["name"]: m["value"] for m in macros}
    suggested = {}
    if bump.strip() and bump.strip() in values:
        suggested[bump.strip()] = values[bump.strip()] + 1
    tag = render_tag(template, {**values, **suggested}) if template.strip() else next_semver(tags)
    return {"file": version_file, "macros": macros, "suggested": suggested, "tag": tag, "template": template.strip(),
            "existing_tags": tags[-20:]}
