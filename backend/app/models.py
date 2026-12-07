"""数据模型：项目、需求/缺陷。后续阶段会加 AgentRun、Build、TestReport、Release。"""
from __future__ import annotations

from datetime import date, datetime
from enum import Enum
from typing import Optional

from sqlmodel import Field, SQLModel


def now() -> datetime:
    return datetime.now().astimezone()  # 带本地时区


class ProjectStatus(str, Enum):
    active = "active"
    paused = "paused"
    archived = "archived"


class ProjectBase(SQLModel):
    name: str
    description: str = ""
    local_path: str = ""              # Windows 主机上的仓库路径
    repo_url: str = ""                # GitHub 仓库
    default_branch: str = "main"
    mcu: str = ""                     # 芯片型号，如 STM32F407VG
    jlink_device: str = ""            # J-Link 设备名，第三期烧录用
    build_command: str = ""           # 构建命令，第二期 agent 用
    artifact_path: str = ""           # 产物 elf/hex 相对路径
    status: ProjectStatus = ProjectStatus.active
    focus: bool = False               # 总览里的“当前重点”
    due_date: Optional[date] = None
    # 第三期：硬件与安全规则
    hw_backend: str = "sim"           # sim：模拟目标板；jlink：真实 J-Link
    jlink_serial: str = ""            # 多个 J-Link 时指定序列号
    jlink_speed: int = 4000           # SWD 速率 kHz
    hw_writable: str = ""             # agent 可写的变量（通配符，一行一个）
    hw_power_vars: str = ""           # 写入前必须人工确认的变量（使能功率级相关）
    hw_safe_state: str = ""           # 测试结束/出错时写入的安全状态，一行一个：变量 = 值
    hw_sim_overrides: str = ""        # 模拟后端：变量 = 随时间变化的表达式
    # 第四期：发布
    version_file: str = ""            # 版本号所在文件（如 src/version.h）
    version_bump: str = ""            # 发布时默认 +1 的宏（如 REVISION_VERSION）
    tag_template: str = ""            # tag 模板，用宏名占位，如 v{MAJOR_VERSION}.{MINOR_VERSION}.{REVISION_VERSION}
    # 远程终端：快捷命令，一行一个  名称 = 命令（支持 \r \n \t \xNN；hex: 开头按十六进制发送）
    term_macros: str = ""
    # 数据分析
    mem_regions: str = ""             # 内存区域，一行一个：名称 起始 结束|大小(K/M 结尾或 + 开头) [fast]
    mem_hot_rules: str = ""           # 热路径检查，一行一个：函数通配符 @ 区域名
    exp_switches: str = ""            # 实验开关来源，一行一个：头文件相对路径 [: 宏通配符]


class Project(ProjectBase, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)
    # 数据同步（VPS）：uid 全局唯一；rev 是本地这份对应的服务器版本；hash 是上次同步时的内容摘要（不同 = 本机改过）
    sync_uid: str = Field(default="", index=True)
    sync_rev: int = 0
    sync_hash: str = ""
    sync_conflict: str = ""       # 冲突时服务器上的版本（JSON），解决后清空


class ProjectCreate(ProjectBase):
    pass


class ProjectUpdate(SQLModel):
    name: Optional[str] = None
    description: Optional[str] = None
    local_path: Optional[str] = None
    repo_url: Optional[str] = None
    default_branch: Optional[str] = None
    mcu: Optional[str] = None
    jlink_device: Optional[str] = None
    build_command: Optional[str] = None
    artifact_path: Optional[str] = None
    status: Optional[ProjectStatus] = None
    focus: Optional[bool] = None
    due_date: Optional[date] = None
    hw_backend: Optional[str] = None
    jlink_serial: Optional[str] = None
    jlink_speed: Optional[int] = None
    hw_writable: Optional[str] = None
    hw_power_vars: Optional[str] = None
    hw_safe_state: Optional[str] = None
    hw_sim_overrides: Optional[str] = None
    version_file: Optional[str] = None
    version_bump: Optional[str] = None
    tag_template: Optional[str] = None
    term_macros: Optional[str] = None
    mem_regions: Optional[str] = None
    mem_hot_rules: Optional[str] = None
    exp_switches: Optional[str] = None


class ReqKind(str, Enum):
    feature = "feature"   # 需求
    bug = "bug"           # 缺陷


class ReqStatus(str, Enum):
    pending = "pending"            # 待处理
    implementing = "implementing"  # 实现中（agent）
    review = "review"              # 待审核（人工看 diff）
    testing = "testing"            # 测试中（agent 上板）
    ready = "ready"                # 待发布（人工看报告）
    released = "released"          # 已发布
    failed = "failed"              # 失败，等人处理
    closed = "closed"              # 关闭/不做


class Priority(str, Enum):
    p0 = "P0"
    p1 = "P1"
    p2 = "P2"
    p3 = "P3"


class RequirementBase(SQLModel):
    project_id: int = Field(foreign_key="project.id", index=True)
    kind: ReqKind = ReqKind.feature
    title: str
    description: str = ""
    acceptance: str = ""          # 验收标准：测试 agent 照这个判定
    priority: Priority = Priority.p2
    status: ReqStatus = ReqStatus.pending
    branch: str = ""              # agent 工作分支 wb/req-<id>
    base_commit: str = ""         # 分支起点
    head_commit: str = ""         # agent 最新提交


class Requirement(RequirementBase, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)
    # 数据同步（VPS）：uid 全局唯一；rev 是本地这份对应的服务器版本；hash 是上次同步时的内容摘要（不同 = 本机改过）
    sync_uid: str = Field(default="", index=True)
    sync_rev: int = 0
    sync_hash: str = ""
    sync_conflict: str = ""       # 冲突时服务器上的版本（JSON），解决后清空


class RequirementCreate(SQLModel):
    project_id: int
    kind: ReqKind = ReqKind.feature
    title: str
    description: str = ""
    acceptance: str = ""
    priority: Priority = Priority.p2


class RequirementUpdate(SQLModel):
    kind: Optional[ReqKind] = None
    title: Optional[str] = None
    description: Optional[str] = None
    acceptance: Optional[str] = None
    priority: Optional[Priority] = None
    status: Optional[ReqStatus] = None


# ---------------------------------------------------------------- 第二期：agent 与构建


class RunStatus(str, Enum):
    queued = "queued"
    running = "running"
    succeeded = "succeeded"
    failed = "failed"
    cancelled = "cancelled"


class AgentRun(SQLModel, table=True):
    """一次 agent 执行。kind=implement：按需求改代码并编译。"""

    id: Optional[int] = Field(default=None, primary_key=True)
    requirement_id: int = Field(foreign_key="requirement.id", index=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    kind: str = "implement"
    status: RunStatus = RunStatus.queued
    feedback: str = ""            # 驳回时你写的修改意见
    phase: str = ""               # 当前阶段：准备工作区 / 基线构建 / agent 修改 / 最终构建 / 提交
    model: str = ""
    session_id: str = ""
    summary: str = ""             # agent 最后的总结
    error: str = ""
    cost_usd: float = 0
    num_turns: int = 0
    commit: str = ""              # 本次提交
    created_at: datetime = Field(default_factory=now)
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None


class Build(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    requirement_id: Optional[int] = Field(default=None, foreign_key="requirement.id", index=True)
    run_id: Optional[int] = Field(default=None, foreign_key="agentrun.id", index=True)
    release_id: Optional[int] = Field(default=None, index=True)
    kind: str = "final"           # baseline：改动前；agent：agent 调用；final：改动后由工作台执行；release：发布构建
    commit: str = ""
    command: str = ""
    status: str = "running"       # running / passed / failed
    exit_code: Optional[int] = None
    duration_s: float = 0
    warnings: int = 0
    errors: int = 0
    changed_warnings: int = 0     # 落在本需求改动文件里的警告（增量编译时比总数更有意义）
    memory: str = ""              # JSON：[{region, used, size, percent}]
    created_at: datetime = Field(default_factory=now)


# ---------------------------------------------------------------- 第三期：上板测试


class HwConfirm(SQLModel, table=True):
    """agent 请求的危险操作（使能功率级等），等你在页面上允许或拒绝。"""

    id: Optional[int] = Field(default=None, primary_key=True)
    run_id: int = Field(foreign_key="agentrun.id", index=True)
    requirement_id: int = Field(foreign_key="requirement.id", index=True)
    project_id: int = Field(foreign_key="project.id")
    action: str = "write_var"
    target: str = ""              # 变量路径
    value: str = ""
    reason: str = ""              # agent 给出的理由
    status: str = "pending"       # pending / approved / rejected / expired
    note: str = ""                # 你的回复
    created_at: datetime = Field(default_factory=now)
    decided_at: Optional[datetime] = None


class TestReport(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    run_id: int = Field(foreign_key="agentrun.id", index=True)
    requirement_id: int = Field(foreign_key="requirement.id", index=True)
    project_id: int = Field(foreign_key="project.id")
    verdict: str = "inconclusive"   # pass / fail / inconclusive
    summary: str = ""
    items: str = "[]"               # JSON：[{criterion, result, evidence}]
    commit: str = ""
    hw_backend: str = ""
    firmware: str = ""
    created_at: datetime = Field(default_factory=now)


# ---------------------------------------------------------------- 第四期：发布


class Release(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    tag: str
    title: str = ""
    notes: str = ""
    requirement_ids: str = "[]"       # JSON
    version_changes: str = "{}"       # JSON：{宏名: 新值}
    status: str = "queued"            # queued / running / succeeded / failed
    phase: str = ""
    base_commit: str = ""
    commit: str = ""                  # 发布提交（tag 指向）
    pushed: bool = False
    url: str = ""                     # GitHub Release 地址
    archive_dir: str = ""             # 本地归档目录
    error: str = ""
    created_at: datetime = Field(default_factory=now)
    finished_at: Optional[datetime] = None


# ---------------------------------------------------------------- 知识库


class KbEntry(SQLModel, table=True):
    """知识点的学习进度和笔记。知识点本身（理论、交互图）在前端定义，用 key 关联。"""

    key: str = Field(primary_key=True)
    status: str = "todo"          # todo / learning / done
    notes: str = ""               # Markdown
    links: str = ""               # 我的代码位置，一行一个：标签 | 路径[:行号] [| 备注]（只存在本机）
    updated_at: datetime = Field(default_factory=now)


# ---------------------------------------------------------------- AI 助手


class ChatSession(SQLModel, table=True):
    """一次对话。消息和过程都记在事件日志 chat-<id>.jsonl 里；多轮靠 SDK 的 session 续接。"""

    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: Optional[int] = Field(default=None, foreign_key="project.id", index=True)
    title: str = "新对话"
    sdk_session_id: str = ""
    status: str = "idle"          # idle / running / error
    error: str = ""
    cost_usd: float = 0
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)


# ---------------------------------------------------------------- 数据分析


class Experiment(SQLModel, table=True):
    """一次实验：固件 + 开关组合 + 测量结果。用来对比“改了什么、结果变了多少”。"""

    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    title: str
    firmware: str = "{}"          # JSON：{commit, dirty, branch, version, elf, elf_sha, elf_mtime}
    switches: str = "{}"          # JSON：{宏名: 值}
    measurements: str = "[]"      # JSON：[{name, value, unit, note}]
    conclusion: str = ""
    notes: str = ""               # Markdown
    tags: str = ""
    watch_log: str = ""           # 关联的监视记录 CSV（data/watch_logs 下的文件名）
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)
    # 数据同步（VPS）：uid 全局唯一；rev 是本地这份对应的服务器版本；hash 是上次同步时的内容摘要（不同 = 本机改过）
    sync_uid: str = Field(default="", index=True)
    sync_rev: int = 0
    sync_hash: str = ""
    sync_conflict: str = ""       # 冲突时服务器上的版本（JSON），解决后清空


class SyncTombstone(SQLModel, table=True):
    """本机删掉的、已经同步过的数据：下次同步时告诉服务器删除。"""

    id: Optional[int] = Field(default=None, primary_key=True)
    kind: str
    uid: str
    rev: int = 0
    created_at: datetime = Field(default_factory=now)
