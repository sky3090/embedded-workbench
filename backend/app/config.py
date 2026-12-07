"""运行配置。全部可用环境变量覆盖，也可写在仓库根目录的 workbench.env 里（KEY=VALUE，一行一个）。"""
from __future__ import annotations

import os
import sys
from pathlib import Path

# 免安装版（PyInstaller 打包）：workbench.env、data 目录放在 exe 旁边；网页在包里面
FROZEN = bool(getattr(sys, "frozen", False))
BACKEND_DIR = Path(__file__).resolve().parent.parent
REPO_DIR = Path(sys.executable).resolve().parent if FROZEN else BACKEND_DIR.parent
BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", REPO_DIR))


def _app_version() -> str:
    f = BUNDLE_DIR / "version.txt"
    if FROZEN and f.is_file():
        return f.read_text("utf-8").strip()
    try:
        import subprocess

        r = subprocess.run(["git", "describe", "--tags", "--always", "--dirty"], cwd=BACKEND_DIR, capture_output=True, timeout=5)
        return r.stdout.decode().strip() or "dev"
    except Exception:  # noqa: BLE001
        return "dev"


APP_VERSION = _app_version()


def _load_env_file(path: Path) -> None:
    """读取 workbench.env。已存在的环境变量优先，不覆盖。"""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k, v = k.strip(), v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


_load_env_file(Path(os.environ.get("WB_ENV_FILE", REPO_DIR / "workbench.env")))


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


# 数据目录：SQLite 数据库、日志、agent 工作区等都放这里
DATA_DIR = Path(_env("WB_DATA_DIR") or REPO_DIR / "data").expanduser().resolve()
DATA_DIR.mkdir(parents=True, exist_ok=True)
RUNS_DIR = DATA_DIR / "runs"          # agent 事件日志 <run_id>.jsonl
BUILDS_DIR = DATA_DIR / "builds"      # 构建日志 <build_id>.log
WORKTREES_DIR = DATA_DIR / "worktrees"  # 每个需求一个 git worktree
for _d in (RUNS_DIR, BUILDS_DIR, WORKTREES_DIR):
    _d.mkdir(parents=True, exist_ok=True)

DB_URL = _env("WB_DB_URL") or f"sqlite:///{(DATA_DIR / 'workbench.db').as_posix()}"

# 前端构建产物，生产模式下由后端直接托管
FRONTEND_DIST = Path(_env("WB_FRONTEND_DIST") or (BUNDLE_DIR / "frontend_dist" if FROZEN else REPO_DIR / "frontend" / "dist")).resolve()

# 访问令牌。设置后所有 /api 请求都要带上（Authorization: Bearer <token> 或 ?token=）
TOKEN = _env("WB_TOKEN")

# 源码浏览：单个文件最大读取字节数
MAX_FILE_BYTES = int(_env("WB_MAX_FILE_BYTES") or 2 * 1024 * 1024)

# 源码浏览时隐藏的目录
HIDDEN_DIRS = {".git", "node_modules", "__pycache__", ".venv", ".idea", ".vs", ".DS_Store"}

# 构建：额外加到 PATH 前面的目录（如 ARM 工具链 bin），多个用系统路径分隔符隔开
EXTRA_PATH = [p for p in _env("WB_EXTRA_PATH").split(os.pathsep) if p]
BUILD_TIMEOUT_S = int(_env("WB_BUILD_TIMEOUT") or 1800)

# Agent
AGENT_MODE = _env("WB_AGENT_MODE", "sdk")            # sdk：真实 agent；mock：不调模型，做固定改动，用于调试流水线
AGENT_MODEL = _env("WB_AGENT_MODEL", "claude-opus-5-5")
AGENT_MAX_TURNS = int(_env("WB_AGENT_MAX_TURNS") or 150)
AGENT_MAX_BUDGET_USD = float(_env("WB_AGENT_MAX_BUDGET_USD") or 0) or None
ANTHROPIC_BASE_URL = _env("ANTHROPIC_BASE_URL")
ANTHROPIC_API_KEY = _env("ANTHROPIC_API_KEY")


# ---------------------------------------------------------------- 网页上改的设置（data/settings.json）
# 「环境」页指定的工具路径、AI 中转配置存在这里，优先于环境变量 / workbench.env。
SETTINGS_FILE = DATA_DIR / "settings.json"
_ENV_EXTRA_PATH = list(EXTRA_PATH)
_ORIG_PATH = os.environ.get("PATH", "")
_ENV_AI = {"base_url": ANTHROPIC_BASE_URL, "api_key": ANTHROPIC_API_KEY, "model": AGENT_MODEL}


def load_settings() -> dict:
    import json

    try:
        return json.loads(SETTINGS_FILE.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def save_settings(data: dict) -> None:
    import json

    tmp = SETTINGS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
    tmp.replace(SETTINGS_FILE)
    apply_settings()


def tool_setting(key: str) -> str:
    return (load_settings().get("tools") or {}).get(key, "")


def apply_settings() -> None:
    """把设置生效：工具所在目录加到本进程 PATH 最前面（所有子进程、git 调用都能找到），AI 配置覆盖环境变量。"""
    global EXTRA_PATH, ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, AGENT_MODEL
    s = load_settings()
    dirs: list[str] = []
    for key, p in (s.get("tools") or {}).items():
        if not p or key in ("jlink_lib", "zlg_lib"):
            continue
        d = p if os.path.isdir(p) else os.path.dirname(p)
        if d and d not in dirs:
            dirs.append(d)
    EXTRA_PATH = [*dirs, *[p for p in _ENV_EXTRA_PATH if p not in dirs]]
    os.environ["PATH"] = os.pathsep.join([*EXTRA_PATH, _ORIG_PATH]) if EXTRA_PATH else _ORIG_PATH
    ai = s.get("ai") or {}
    ANTHROPIC_BASE_URL = ai.get("base_url") or _ENV_AI["base_url"]
    ANTHROPIC_API_KEY = ai.get("api_key") or _ENV_AI["api_key"]
    AGENT_MODEL = ai.get("model") or _ENV_AI["model"]


apply_settings()


def build_env() -> dict[str, str]:
    """构建和 agent 子进程用的环境变量：PATH 最前面是 EXTRA_PATH（环境页指定的工具目录 + WB_EXTRA_PATH）。
    apply_settings 已经把它们加进了本进程 PATH；这里再显式放到最前面，保证优先级（测试也靠它注入假工具）。"""
    env = dict(os.environ)
    if EXTRA_PATH:
        rest = [p for p in env.get("PATH", "").split(os.pathsep) if p not in EXTRA_PATH]
        env["PATH"] = os.pathsep.join([*EXTRA_PATH, *rest])
    return env
