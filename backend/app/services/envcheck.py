"""环境检测：这台电脑上有没有工作台要用的工具，装在哪、什么版本；找不到时去哪里找。

查找顺序：网页上指定的路径 → 系统 PATH → 常见安装目录 → 项目构建缓存（CMakeCache.txt 里记着
上次构建用的 cmake / ninja / 编译器）→ 全盘浅层搜索（手动触发，结果会记住）。
只检测和指定路径，不安装任何东西（适合不能装软件的电脑）。
"""
from __future__ import annotations

import glob
import importlib.util
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .. import config

WIN = sys.platform == "win32"
EXE = ".exe" if WIN else ""


def _no_window() -> dict:
    """Windows 上跑子进程不弹黑框。"""
    if WIN:
        return {"creationflags": 0x08000000}   # CREATE_NO_WINDOW
    return {}


# ---------------------------------------------------------------- 工具定义

TOOLS: dict[str, dict] = {
    "git": {"name": "Git", "group": "build", "file": "git" + EXE, "required": True,
            "why": "拉代码、agent 的 worktree、提交、发布都要用"},
    "arm_gcc": {"name": "ARM GCC 编译器", "group": "build", "file": "arm-none-eabi-gcc" + EXE, "required": True,
                "why": "编译固件（arm-none-eabi-gcc）"},
    "cmake": {"name": "CMake", "group": "build", "file": "cmake" + EXE, "required": True, "why": "CMake 工程生成构建用"},
    "ninja": {"name": "Ninja", "group": "build", "file": "ninja" + EXE, "required": True, "why": "配合 CMake 编译"},
    "jlink_lib": {"name": "J-Link 驱动库", "group": "hw",
                  "file": ("JLink_x64.dll" if sys.maxsize > 2**32 else "JLinkARM.dll") if WIN else
                  ("libjlinkarm.dylib" if sys.platform == "darwin" else "libjlinkarm.so"),
                  "required": False, "why": "烧录、读写变量、RTT（SEGGER J-Link 软件里带的）"},
    "zlg_lib": {"name": "ZLG CAN 驱动库", "group": "hw", "file": "zlgcan.dll", "required": False,
                "why": "用 ZLG 的 CAN 卡时需要（仅 Windows）"},
    "gh": {"name": "GitHub CLI", "group": "build", "file": "gh" + EXE, "required": False,
           "why": "只有发布到 GitHub 时用；用内网 Git 服务器时不需要"},
}


def _win_roots() -> list[str]:
    roots = []
    for k in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA", "USERPROFILE", "APPDATA"):
        v = os.environ.get(k)
        if v and v not in roots:
            roots.append(v)
    la = os.environ.get("LOCALAPPDATA")
    if la:
        roots.append(os.path.join(la, "Programs"))
    for d in "CDEFGH":
        r = f"{d}:\\"
        if os.path.isdir(r):
            roots.append(r)
    return roots


# 常见安装位置（相对每个根目录的通配符）
_WIN_PATTERNS = {
    "git": ["Git/cmd/git.exe", "Git/bin/git.exe", "PortableGit*/cmd/git.exe", "*/PortableGit*/cmd/git.exe",
            "*/Git/cmd/git.exe", "*/*/Git/cmd/git.exe", "Programs/Git/cmd/git.exe"],
    "arm_gcc": ["Arm GNU Toolchain arm-none-eabi/*/bin/arm-none-eabi-gcc.exe",
                "GNU Arm Embedded Toolchain/*/bin/arm-none-eabi-gcc.exe",
                "GNU Tools ARM Embedded/*/bin/arm-none-eabi-gcc.exe", "Arm/GNU Toolchain*/bin/arm-none-eabi-gcc.exe",
                "*/arm-gnu-toolchain*/bin/arm-none-eabi-gcc.exe", "*/gcc-arm-none-eabi*/bin/arm-none-eabi-gcc.exe",
                "*/*/arm-gnu-toolchain*/bin/arm-none-eabi-gcc.exe", "*/*/gcc-arm-none-eabi*/bin/arm-none-eabi-gcc.exe",
                "*/Arm GNU Toolchain*/*/bin/arm-none-eabi-gcc.exe", "*/*/Arm GNU Toolchain*/*/bin/arm-none-eabi-gcc.exe",
                "ST/STM32CubeCLT*/GNU-tools-for-STM32/bin/arm-none-eabi-gcc.exe",
                "ST/STM32CubeIDE*/STM32CubeIDE/plugins/*gnu-tools-for-stm32*/tools/bin/arm-none-eabi-gcc.exe",
                ".eide/tools/gcc_arm/bin/arm-none-eabi-gcc.exe"],
    "cmake": ["CMake/bin/cmake.exe", "*/cmake*/bin/cmake.exe", "*/*/cmake*/bin/cmake.exe",
              "JetBrains/CLion*/bin/cmake/win/x64/bin/cmake.exe", "ST/STM32CubeCLT*/CMake/bin/cmake.exe",
              "Microsoft Visual Studio/*/*/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe"],
    "ninja": ["*/ninja.exe", "*/ninja*/ninja.exe", "*/*/ninja.exe", "*/*/ninja*/ninja.exe", "*/*/ninja/bin/ninja.exe",
              "JetBrains/CLion*/bin/ninja/win/x64/ninja.exe", "ST/STM32CubeCLT*/Ninja/bin/ninja.exe",
              "Microsoft Visual Studio/*/*/Common7/IDE/CommonExtensions/Microsoft/CMake/Ninja/ninja.exe"],
    "jlink_lib": ["SEGGER/JLink*/{f}", "*/SEGGER/JLink*/{f}", "*/JLink*/{f}"],
    "zlg_lib": ["*/zlgcan*/{f}", "*/*/zlgcan*/{f}", "*/ZLG*/{f}", "*/*/ZLG*/{f}", "*/library/{f}", "*/*/library/{f}"],
    "gh": ["GitHub CLI/gh.exe"],
}
_UNIX_DIRS = {
    "arm_gcc": ["~/.local/arm-gnu-toolchain/bin", "/Applications/ArmGNUToolchain/*/arm-none-eabi/bin",
                "/opt/*arm*/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"],
    "jlink_lib": ["/Applications/SEGGER/JLink*", "/opt/SEGGER/JLink*", "/usr/lib"],
}
_COMMON_UNIX = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "~/.local/bin"]


def _known_locations(key: str) -> list[str]:
    t = TOOLS[key]
    out: list[str] = []
    if WIN:
        for root in _win_roots():
            for pat in _WIN_PATTERNS.get(key, []):
                out += glob.glob(os.path.join(root, pat.format(f=t["file"])))
                if len(out) > 40:
                    return out
    else:
        for d in _UNIX_DIRS.get(key, []) + _COMMON_UNIX:
            for dd in glob.glob(os.path.expanduser(d)):
                f = os.path.join(dd, t["file"])
                if os.path.isfile(f):
                    out.append(f)
    if key == "jlink_lib":   # pylink 自己的查找逻辑
        try:
            import pylink.library as L

            finder = L.Library.find_library_windows if WIN else (
                L.Library.find_library_darwin if sys.platform == "darwin" else L.Library.find_library_linux)
            out += [p for p in finder() if p and os.path.isfile(p)][:10]
        except Exception:  # noqa: BLE001
            pass
    return out


_CACHE_KEYS = {"cmake": ["CMAKE_COMMAND"], "ninja": ["CMAKE_MAKE_PROGRAM"], "arm_gcc": ["CMAKE_C_COMPILER"]}


def _from_cmake_caches(project_paths: list[str]) -> dict[str, list[tuple[str, str]]]:
    """从项目构建目录的 CMakeCache.txt 读上次构建用的工具路径。返回 {工具: [(路径, 来源)]}。"""
    out: dict[str, list[tuple[str, str]]] = {}
    for root in project_paths:
        r = Path(root).expanduser()
        if not r.is_dir():
            continue
        caches = []
        for pat in ("build/CMakeCache.txt", "build/*/CMakeCache.txt", "cmake-build-*/CMakeCache.txt", "out/build/*/CMakeCache.txt"):
            caches += list(r.glob(pat))
        for c in caches[:12]:
            try:
                text = c.read_text("utf-8", "replace")
            except OSError:
                continue
            for key, names in _CACHE_KEYS.items():
                for n in names:
                    m = re.search(rf"^{n}:[A-Z]+=(.+)$", text, re.M)
                    if not m:
                        continue
                    p = m.group(1).strip()
                    if key == "arm_gcc" and "arm-none-eabi-gcc" not in Path(p).name:
                        continue
                    if os.path.isfile(p) or os.path.isfile(p + EXE):
                        p = p if os.path.isfile(p) else p + EXE
                        out.setdefault(key, []).append((p, f"{r.name} 的构建缓存（{c.parent.name}）"))
    return out


# ---------------------------------------------------------------- 版本

_ver_cache: dict[tuple[str, float], str] = {}


def tool_version(key: str, path: str) -> str:
    """跑一下 --version 拿第一行；驱动库读文件版本。失败返回空串。"""
    try:
        mt = os.path.getmtime(path)
    except OSError:
        return ""
    ck = (path, mt)
    if ck in _ver_cache:
        return _ver_cache[ck]
    v = ""
    if key == "jlink_lib":
        v = _jlink_version(path)
    elif key == "zlg_lib":
        v = "找到"
    else:
        try:
            r = subprocess.run([path, "--version"], capture_output=True, timeout=8, **_no_window())
            text = (r.stdout or r.stderr).decode("utf-8", "replace")
            v = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
            if key == "arm_gcc":   # arm-none-eabi-gcc (Arm GNU Toolchain 15.2.Rel1 (Build arm-15.86)) 15.2.1 20251203
                m = re.search(r"\)\s*(\d+\.\d+\.\d+)", v)
                v = (m.group(1) + "  " + v[: v.rfind(")") + 1]) if m else v
        except (OSError, subprocess.SubprocessError):
            v = ""
    _ver_cache[ck] = v[:160]
    return _ver_cache[ck]


def _jlink_version(path: str) -> str:
    try:
        import pylink

        lib = pylink.Library(dllpath=path)
        return f"J-Link DLL {pylink.JLink(lib=lib).version}"
    except Exception as e:  # noqa: BLE001
        return f"无法加载：{str(e)[:80]}"


# ---------------------------------------------------------------- 全盘浅层搜索

_SKIP = {"windows", "$recycle.bin", "system volume information", "programdata", "node_modules", ".git", "temp", "tmp",
         "library", "system", "private", "proc", "dev", "sys", "cache", "caches", "__pycache__", ".venv", "site-packages",
         "winsxs", "recovery", "msocache", "$windows.~bt", "$windows.~ws"}


class Scanner:
    def __init__(self) -> None:
        self.state = "idle"
        self.dirs = 0
        self.found: dict[str, list[str]] = {}
        self.started = 0.0
        self.elapsed = 0.0
        self.current = ""
        self._lock = threading.Lock()

    def start(self, max_depth: int = 6, limit_s: float = 60) -> None:
        with self._lock:
            if self.state == "running":
                return
            self.state, self.dirs, self.found, self.started = "running", 0, {}, time.time()
        threading.Thread(target=self._run, args=(max_depth, limit_s), daemon=True, name="env-scan").start()

    def _roots(self) -> list[str]:
        if WIN:
            return [f"{d}:\\" for d in "CDEFGHIJ" if os.path.isdir(f"{d}:\\")]
        return [os.path.expanduser("~"), "/Applications", "/opt", "/usr/local"]

    def _run(self, max_depth: int, limit_s: float) -> None:
        targets = {t["file"].lower(): k for k, t in TOOLS.items()}
        deadline = time.time() + limit_s
        try:
            for root in self._roots():
                stack = [(root, 0)]
                while stack:
                    if time.time() > deadline:
                        self.state = "timeout"
                        return
                    d, depth = stack.pop()
                    self.current = d
                    try:
                        with os.scandir(d) as it:
                            for e in it:
                                name = e.name.lower()
                                try:
                                    if e.is_dir(follow_symlinks=False):
                                        if depth < max_depth and name not in _SKIP and (not name.startswith(".") or name in _DOT_OK):
                                            stack.append((e.path, depth + 1))
                                    elif name in targets:
                                        k = targets[name]
                                        # Mac / Linux 上同名的不一定是程序（比如 bash 补全脚本）：要求可执行
                                        if WIN or k in ("jlink_lib", "zlg_lib") or os.access(e.path, os.X_OK):
                                            self.found.setdefault(k, []).append(e.path)
                                except OSError:
                                    continue
                    except OSError:
                        continue
                    self.dirs += 1
            self.state = "done"
        finally:
            self.elapsed = round(time.time() - self.started, 1)
            if self.state == "running":
                self.state = "done"
            # 记住结果，下次打开环境页直接作为候选
            s = config.load_settings()
            s["scan"] = {k: sorted(set(v))[:30] for k, v in self.found.items()}
            s["scan_at"] = time.time()
            config.save_settings(s)

    def status(self) -> dict:
        return {"state": self.state, "dirs": self.dirs, "found": {k: len(v) for k, v in self.found.items()},
                "elapsed": round(time.time() - self.started, 1) if self.state == "running" else self.elapsed,
                "current": self.current if self.state == "running" else ""}


scanner = Scanner()
_DOT_OK = {".local", ".eide", ".platformio", ".espressif", ".stm32cubeclt"}


# ---------------------------------------------------------------- 检测


def _norm(p: str) -> str:
    return os.path.normcase(os.path.realpath(p))   # 同一个程序的符号链接 / 别名算一个


def check_tool(key: str, project_paths: list[str], with_candidates: bool = True) -> dict:
    t = TOOLS[key]
    s = config.load_settings()
    chosen = (s.get("tools") or {}).get(key, "")
    active, source = "", ""
    if chosen and os.path.isfile(chosen):
        active, source = chosen, "已指定"
    elif key not in ("jlink_lib", "zlg_lib"):
        w = shutil.which(t["file"]) or shutil.which(t["file"].removesuffix(EXE))
        if w:
            active, source = w, "系统 PATH"
    cands: list[tuple[str, str]] = []
    if with_candidates:
        cands += [(p, "常见安装目录") for p in _known_locations(key)]
        cands += _from_cmake_caches(project_paths).get(key, [])
        cands += [(p, "全盘搜索") for p in (s.get("scan") or {}).get(key, [])]
    if not active and key == "jlink_lib" and cands:
        active, source = cands[0][0], "自动找到（pylink 默认会用这个）"
    seen = {_norm(active)} if active else set()
    uniq = []
    for p, src in cands:
        n = _norm(p)
        if n not in seen and os.path.isfile(p):
            seen.add(n)
            uniq.append((p, src))
    uniq = uniq[:10]
    with ThreadPoolExecutor(max_workers=6) as ex:
        vers = list(ex.map(lambda p: tool_version(key, p), [active] + [p for p, _ in uniq] if active else [p for p, _ in uniq]))
    av = vers.pop(0) if active else ""
    if key not in ("jlink_lib", "zlg_lib"):   # 跑不出版本号的不是能用的程序，不列出来
        keep = [i for i, v in enumerate(vers) if v]
        uniq, vers = [uniq[i] for i in keep], [vers[i] for i in keep]
    if active and key == "jlink_lib" and av.startswith("无法加载"):
        status = "warn"
    else:
        status = "ok" if active else ("found" if uniq else "missing")
    return {
        "key": key, "name": t["name"], "group": t["group"], "required": t["required"], "why": t["why"],
        "file": t["file"], "status": status, "path": active, "version": av, "source": source, "chosen": bool(chosen),
        "chosen_missing": bool(chosen) and not os.path.isfile(chosen),
        "candidates": [{"path": p, "source": src, "version": v} for (p, src), v in zip(uniq, vers)],
    }


def validate_tool(key: str, path: str) -> tuple[str, str]:
    """检查用户指定的路径：可以是可执行文件，也可以是它所在目录。返回 (规范化后的文件路径, 版本)。"""
    t = TOOLS[key]
    p = os.path.expanduser(path.strip().strip('"'))
    if os.path.isdir(p):
        f = os.path.join(p, t["file"])
        if not os.path.isfile(f) and os.path.isdir(os.path.join(p, "bin")):
            f = os.path.join(p, "bin", t["file"])
        p = f
    if not os.path.isfile(p):
        raise ValueError(f"找不到文件：{p}（要找的是 {t['file']}）")
    v = tool_version(key, p)
    if key not in ("jlink_lib", "zlg_lib") and not v:
        raise ValueError(f"{p} 运行 --version 没有输出，可能不是 {t['name']}")
    if key == "jlink_lib" and v.startswith("无法加载"):
        raise ValueError(f"{p}：{v}（32 位 / 64 位不匹配时也会这样，64 位 Python 要用 JLink_x64.dll）")
    return p, v


def git_identity() -> dict:
    def get(k: str) -> str:
        try:
            r = subprocess.run(["git", "config", "--global", k], capture_output=True, timeout=5, **_no_window())
            return r.stdout.decode("utf-8", "replace").strip()
        except (OSError, subprocess.SubprocessError):
            return ""
    name, email = get("user.name"), get("user.email")
    return {"key": "git_identity", "name": "Git 用户名和邮箱", "group": "build", "required": False,
            "status": "ok" if name and email else "warn", "version": f"{name} <{email}>" if name or email else "",
            "why": "agent 和发布提交代码时用作作者", "hint": "" if name and email else
            "在命令行执行：git config --global user.name \"你的名字\"；git config --global user.email \"邮箱\""}


def python_deps() -> dict:
    mods = {"pylink": "J-Link", "can": "CAN", "canopen": "CANopen", "serial": "串口", "elftools": "ELF 解析",
            "claude_agent_sdk": "Agent"}
    missing = [f"{m}（{d}）" for m, d in mods.items() if importlib.util.find_spec(m) is None]
    zlg = importlib.util.find_spec("zlgcan") is not None
    return {"key": "python", "name": "工作台运行环境", "group": "base", "required": True,
            "status": "ok" if not missing else "missing",
            "version": f"Python {platform.python_version()} · {sys.executable}",
            "why": "工作台自己（打包版里已经自带）",
            "hint": ("缺少：" + "、".join(missing)) if missing else ("" if zlg or not WIN else "没装 zlgcan 插件：用 ZLG CAN 卡时需要")}


def claude_cli() -> dict:
    p = ""
    try:
        spec = importlib.util.find_spec("claude_agent_sdk")
        if spec and spec.origin:
            b = Path(spec.origin).parent / "_bundled" / ("claude.exe" if WIN else "claude")
            p = str(b) if b.is_file() else ""
    except Exception:  # noqa: BLE001
        pass
    p = p or shutil.which("claude") or ""
    return {"key": "claude_cli", "name": "Agent 运行程序", "group": "ai", "required": False,
            "status": "ok" if p else "missing", "path": p, "why": "AI 助手和实现 / 测试 agent 靠它运行（Agent SDK 自带）",
            "hint": "" if p else "Agent SDK 里没有自带的 claude 程序：重新安装依赖，或把 claude 加到 PATH"}


def ai_status() -> dict:
    return {"key": "ai", "name": "AI 中转", "group": "ai", "required": False,
            "status": "ok" if config.ANTHROPIC_BASE_URL and config.ANTHROPIC_API_KEY else "missing",
            "base_url": config.ANTHROPIC_BASE_URL, "api_key_set": bool(config.ANTHROPIC_API_KEY),
            "api_key_tail": config.ANTHROPIC_API_KEY[-4:] if config.ANTHROPIC_API_KEY else "",
            "model": config.AGENT_MODEL, "mode": config.AGENT_MODE,
            "why": "AI 助手、实现 agent、测试 agent 都通过它调用模型",
            "hint": "" if config.ANTHROPIC_BASE_URL and config.ANTHROPIC_API_KEY else "填中转地址和 API Key"}


def test_ai() -> dict:
    """请求中转的 /v1/models：200 = 地址和 Key 都对；401/403 = Key 不对；连不上 = 网络或地址问题。"""
    import json
    import urllib.error
    import urllib.request

    base = (config.ANTHROPIC_BASE_URL or "").rstrip("/")
    if not base:
        return {"ok": False, "message": "没有填中转地址"}
    req = urllib.request.Request(f"{base}/v1/models", headers={
        "x-api-key": config.ANTHROPIC_API_KEY, "authorization": f"Bearer {config.ANTHROPIC_API_KEY}",
        "anthropic-version": "2023-06-01", "user-agent": "workbench"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            body = r.read(200_000)
        ms = round((time.time() - t0) * 1000)
        try:
            models = [m.get("id") for m in json.loads(body).get("data", [])][:50]
        except ValueError:
            models = []
        has = config.AGENT_MODEL in models if models else None
        msg = f"连通（{ms} ms）" + (f"，中转里{'有' if has else '没有'}模型 {config.AGENT_MODEL}" if has is not None else "")
        return {"ok": has is not False, "message": msg, "ms": ms, "models": models}
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            return {"ok": False, "message": f"中转能连上，但 API Key 不对（HTTP {e.code}）"}
        if e.code >= 500:
            return {"ok": False, "message": f"连接失败：HTTP {e.code}（中转服务出错，或者经过的代理连不上它）"}
        return {"ok": e.code == 404, "message": f"中转能连上，HTTP {e.code}" + ("（没有模型列表接口，不影响使用）" if e.code == 404 else "")}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "message": f"连不上 {base}：{e}"}


def jlink_probes() -> dict:
    """列出插着的 J-Link（只查 USB，不连接目标板）。"""
    try:
        import pylink

        dll = config.tool_setting("jlink_lib")
        jl = pylink.JLink(lib=pylink.Library(dllpath=dll)) if dll else pylink.JLink()
        out = [{"serial": e.SerialNumber, "product": getattr(e, "acProduct", b"").decode("ascii", "replace") if isinstance(getattr(e, "acProduct", b""), bytes) else str(getattr(e, "acProduct", ""))}
               for e in jl.connected_emulators()]
        return {"ok": bool(out), "probes": out, "message": f"找到 {len(out)} 个 J-Link" if out else "J-Link 驱动正常，但没有检测到插着的 J-Link"}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "probes": [], "message": f"J-Link 驱动库加载失败：{e}"}


def project_check(p, quick: bool = True) -> dict:
    """项目仓库：路径在不在、是不是 git 仓库、远程地址、构建命令用的工具、固件产物。"""
    from . import gitops

    root = Path(p.local_path).expanduser() if p.local_path else None
    items = []
    if not root or not root.is_dir():
        items.append(("missing", "仓库路径", f"{p.local_path or '（没填）'} 不存在：在项目设置里改成这台电脑上的路径，或先克隆"))
    else:
        items.append(("ok", "仓库路径", str(root)))
        if gitops.is_repo(root):
            remote = gitops.git(root, "remote", "get-url", "origin", check=False).strip()
            branch = gitops.git(root, "rev-parse", "--abbrev-ref", "HEAD", check=False).strip()
            items.append(("ok" if remote else "warn", "Git 远程", f"{remote}（当前分支 {branch}）" if remote else f"没有 origin 远程（当前分支 {branch}）"))
        else:
            items.append(("warn", "Git", "不是 git 仓库：agent 和发布需要 git"))
        cmd = (p.build_command or "").strip()
        if cmd:
            first = re.split(r"\s+|&&|;", cmd.replace('"', " "))[0]
            tools = [t for t in ("cmake", "ninja", "make", "arm-none-eabi-gcc", first) if t and t in cmd]
            miss = [t for t in dict.fromkeys(tools) if t not in ("cd", "mkdir") and not shutil.which(t)]
            items.append(("ok" if not miss else "missing", "构建命令", cmd if not miss else f"找不到：{'、'.join(miss)}"))
        else:
            items.append(("warn", "构建命令", "没填：agent 编译不了"))
        from .runner import _find_artifact

        elf, img = _find_artifact(root, p.artifact_path)
        items.append(("ok" if elf else "warn", "固件产物", str(elf) if elf else "还没有构建产物（构建一次后再看）"))
    worst = "missing" if any(s == "missing" for s, _, _ in items) else "warn" if any(s == "warn" for s, _, _ in items) else "ok"
    return {"id": p.id, "name": p.name, "status": worst, "hw_backend": p.hw_backend,
            "items": [{"status": s, "name": n, "detail": d} for s, n, d in items]}


def test_remote(p) -> dict:
    from . import gitops

    root = Path(p.local_path).expanduser()
    if not gitops.is_repo(root):
        return {"ok": False, "message": "不是 git 仓库"}
    t0 = time.time()
    try:
        r = subprocess.run(["git", "ls-remote", "--heads", "origin"], cwd=root, capture_output=True, timeout=20,
                           env={**os.environ, "GIT_TERMINAL_PROMPT": "0"}, **_no_window())
    except subprocess.TimeoutExpired:
        return {"ok": False, "message": "20 秒没有响应：内部 Git 服务器连不上？"}
    ms = round((time.time() - t0) * 1000)
    if r.returncode == 0:
        n = len([ln for ln in r.stdout.decode().splitlines() if ln.strip()])
        return {"ok": True, "message": f"能连上远程（{ms} ms，{n} 个分支）"}
    err = r.stderr.decode("utf-8", "replace").strip().splitlines()
    return {"ok": False, "message": "连不上远程：" + (err[-1] if err else f"退出码 {r.returncode}")}


def full_report(projects: list) -> dict:
    paths = [p.local_path for p in projects if p.local_path]
    with ThreadPoolExecutor(max_workers=len(TOOLS)) as ex:
        tools = list(ex.map(lambda k: check_tool(k, paths), TOOLS))
    checks = [python_deps(), *tools, git_identity(), claude_cli(), ai_status()]
    data_free = shutil.disk_usage(config.DATA_DIR).free
    try:
        test = config.DATA_DIR / ".write_test"
        test.write_text("ok")
        test.unlink()
        writable = True
    except OSError:
        writable = False
    checks.insert(1, {"key": "data", "name": "数据目录", "group": "base", "required": True,
                      "status": "ok" if writable and data_free > 1 << 30 else ("warn" if writable else "missing"),
                      "path": str(config.DATA_DIR), "version": f"剩余 {data_free / (1 << 30):.1f} GB",
                      "why": "数据库、日志、构建记录、agent 工作区", "hint": "" if writable else "没有写权限"})
    try:
        from ..terminal.session import list_ports

        ports = list_ports()
    except Exception:  # noqa: BLE001
        ports = []
    checks.append({"key": "serial", "name": "串口", "group": "hw", "required": False, "status": "ok" if ports else "warn",
                   "version": "、".join(f"{x['device']}" + (f"（{x['description']}）" if x.get("description") and x['description'] != 'n/a' else "") for x in ports[:6]) or "没有检测到串口",
                   "why": "远程终端、串口示波器", "hint": "" if ports else "插上 USB 转串口后点重新检测；没有驱动时设备管理器里会显示黄色感叹号"})
    req_bad = [c["name"] for c in checks if c.get("required") and c["status"] not in ("ok",)]
    return {
        "host": platform.node(), "os": f"{platform.system()} {platform.release()}", "machine": platform.machine(),
        "frozen": bool(getattr(sys, "frozen", False)),
        "checks": checks,
        "projects": [project_check(p) for p in projects],
        "ready": not req_bad, "blocking": req_bad,
        "scan": scanner.status(), "scan_at": config.load_settings().get("scan_at"),
        "extra_path": config.EXTRA_PATH,
    }
