"""发布：在独立 worktree 里合并需求分支 → 改版本号 → 构建 → 打 tag → 本地归档 →（可选）推送并创建 GitHub Release。

不动你的工作区，也不移动本地默认分支（它通常检出在你的工作区里）。推送只允许快进。
"""
from __future__ import annotations

import asyncio
import json
import re
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

from sqlmodel import Session, select

from .. import config
from ..config import DATA_DIR
from ..db import engine
from ..models import Build, Project, Release, Requirement, ReqStatus, TestReport, now
from . import gitops, version
from .builder import run_build

RELEASES_DIR = DATA_DIR / "releases"
VERDICT = {"pass": "通过", "fail": "不通过", "inconclusive": "无法判定"}


# ------------------------------------------------------------------ 环境探测


def origin_url(repo: Path) -> str:
    return gitops.git(repo, "remote", "get-url", "origin", check=False).strip()


def gh_bin() -> str | None:
    return shutil.which("gh", path=config.build_env()["PATH"])


def gh_ready(repo_url: str) -> tuple[bool, str]:
    gh = gh_bin()
    if not gh:
        return False, "没有安装 gh 命令行"
    try:
        r = subprocess.run([gh, "auth", "status"], capture_output=True, timeout=15, env=config.build_env())
    except subprocess.TimeoutExpired:
        return False, "gh auth status 超时"
    if r.returncode != 0:
        return False, "gh 没有登录（在终端运行 gh auth login）"
    return True, "gh 已登录"


def merge_conflicts(repo: Path, base: str, head: str) -> list[str] | None:
    """不建工作区，预判 head 合入 base 是否冲突（需要 git ≥ 2.38）。返回冲突文件；None 表示无法判断。"""
    r = subprocess.run(["git", "merge-tree", "--write-tree", "--name-only", "--no-messages", base, head],
                       cwd=repo, capture_output=True, timeout=60)
    if r.returncode == 0:
        return []
    if r.returncode == 1:
        lines = r.stdout.decode("utf-8", "replace").splitlines()
        return [ln for ln in lines[1:] if ln.strip()]
    return None


# ------------------------------------------------------------------ 发布说明


def _latest_report(s: Session, rid: int) -> TestReport | None:
    return s.exec(select(TestReport).where(TestReport.requirement_id == rid).order_by(TestReport.id.desc())).first()  # type: ignore[union-attr]


def _final_mem(s: Session, rid: int) -> tuple[dict, dict]:
    builds = s.exec(select(Build).where(Build.requirement_id == rid).order_by(Build.id)).all()
    base = next((b for b in builds if b.kind == "baseline"), None)
    final = next((b for b in reversed(builds) if b.kind == "final" and b.memory not in ("", "[]")), None)
    to = lambda b: {m["region"]: m["used"] for m in json.loads(b.memory or "[]")} if b else {}  # noqa: E731
    return to(base), to(final)


def notes_template(s: Session, tag: str, reqs: list[Requirement]) -> str:
    lines = [f"## {tag}", "", "### 变更"]
    for r in reqs:
        lines.append(f"- 【{'缺陷' if r.kind.value == 'bug' else '需求'}】#{r.id} {r.title}")
    lines += ["", "### 测试"]
    for r in reqs:
        rep = _latest_report(s, r.id)  # type: ignore[arg-type]
        if rep is None:
            lines.append(f"- #{r.id}：没有测试报告")
            continue
        src = {"sim": "模拟后端", "jlink": "J-Link 上板", "manual": "人工判定"}.get(rep.hw_backend, rep.hw_backend)
        first = (rep.summary or "").strip().splitlines()[0] if rep.summary else ""
        lines.append(f"- #{r.id}：{VERDICT.get(rep.verdict, rep.verdict)}（{src}）{('— ' + first[:120]) if first else ''}")
    deltas = []
    for r in reqs:
        b, f = _final_mem(s, r.id)  # type: ignore[arg-type]
        for k, v in f.items():
            if k in b and v != b[k]:
                deltas.append(f"#{r.id} {k} {v - b[k]:+d} B")
    if deltas:
        lines += ["", "### 资源变化（各需求单独相对基线）", "- " + "；".join(deltas)]
    return "\n".join(lines) + "\n"


# ------------------------------------------------------------------ 预览


def draft(s: Session, proj: Project, req_ids: list[int]) -> dict:
    repo = Path(proj.local_path).expanduser()
    if not gitops.is_repo(repo):
        raise ValueError("项目本地路径不是 git 仓库")
    branch = proj.default_branch or "main"
    base = gitops.rev_parse(repo, branch)
    reqs = [s.get(Requirement, i) for i in req_ids]
    reqs = [r for r in reqs if r is not None and r.project_id == proj.id]
    problems: list[str] = []
    items = []
    for r in reqs:
        if r.status != ReqStatus.ready:
            problems.append(f"#{r.id} 不是待发布状态（{r.status.value}）")
        if not r.head_commit:
            problems.append(f"#{r.id} 没有提交")
            continue
        conflicts = merge_conflicts(repo, base, r.head_commit)
        commits = gitops.git(repo, "log", "--format=%h %s", f"{base}..{r.head_commit}", check=False).splitlines()
        rep = _latest_report(s, r.id)  # type: ignore[arg-type]
        items.append({"id": r.id, "title": r.title, "kind": r.kind.value, "branch": r.branch, "head": r.head_commit,
                      "commits": commits, "conflicts": conflicts,
                      "verdict": rep.verdict if rep else None, "report_source": rep.hw_backend if rep else None})
        if conflicts:
            problems.append(f"#{r.id} 与 {branch} 冲突：{', '.join(conflicts[:5])}")

    v = version.version_info(repo, base, proj.version_file, proj.version_bump, proj.tag_template)
    remote = origin_url(repo)
    unpushed: list[str] = []
    remote_note = ""
    if remote:
        ob = gitops.git(repo, "rev-parse", "--verify", f"origin/{branch}", check=False).strip()
        if ob:
            unpushed = gitops.git(repo, "log", "--format=%h %s", f"{ob}..{base}", check=False).splitlines()
            remote_note = "以本地记录的 origin 为准，发布时会先 fetch"
        else:
            remote_note = f"本地没有 origin/{branch}（可能从没 fetch 过）"
    gh_ok, gh_msg = gh_ready(proj.repo_url) if remote else (False, "没有远程仓库，只做本地发布")
    if v["tag"] in v.get("existing_tags", []):
        problems.append(f"tag {v['tag']} 已存在")
    return {
        "base": base, "branch": branch, "requirements": items, "version": v,
        "notes": notes_template(s, v["tag"], reqs),
        "remote": remote, "repo_url": proj.repo_url, "remote_note": remote_note, "unpushed": unpushed,
        "gh_ready": gh_ok, "gh_message": gh_msg,
        "artifact": proj.artifact_path, "problems": problems,
    }


# ------------------------------------------------------------------ 执行


def release_events_key(release_id: int) -> str:
    return f"release-{release_id}"


def _set(rid: int, **kw) -> None:
    with Session(engine) as s:
        r = s.get(Release, rid)
        if r:
            for k, v in kw.items():
                setattr(r, k, v)
            s.add(r)
            s.commit()


def _report_markdown(s: Session, tag: str, reqs: list[Requirement]) -> str:
    out = [f"# 测试报告 · {tag}", ""]
    for r in reqs:
        out.append(f"## #{r.id} {r.title}")
        rep = _latest_report(s, r.id)  # type: ignore[arg-type]
        if rep is None:
            out += ["没有测试报告", ""]
            continue
        out += [f"结论：**{VERDICT.get(rep.verdict, rep.verdict)}**（{rep.hw_backend}，提交 {rep.commit[:10]}）", "", rep.summary, ""]
        items = json.loads(rep.items or "[]")
        if items:
            out += ["| 验收标准 | 结果 | 证据 |", "|---|---|---|"]
            for it in items:
                cell = lambda x: str(x).replace("|", "\\|").replace("\n", "<br>")  # noqa: E731
                out.append(f"| {cell(it.get('criterion', ''))} | {it.get('result', '')} | {cell(it.get('evidence', ''))} |")
            out.append("")
    return "\n".join(out)


async def execute(release_id: int, emit: Callable[..., None], cancelled: Callable[[], bool]) -> None:
    with Session(engine) as s:
        rel = s.get(Release, release_id)
        if rel is None or rel.status != "queued":
            return
        proj = s.get(Project, rel.project_id)
        req_ids = json.loads(rel.requirement_ids)
        reqs = [s.get(Requirement, i) for i in req_ids]
        s.expunge_all()
    assert proj is not None
    reqs = [r for r in reqs if r is not None]
    repo = Path(proj.local_path).expanduser()
    branch = proj.default_branch or "main"
    wt = gitops.WORKTREES_DIR / f"p{proj.id}-release-{release_id}"
    tag_created = False

    def phase(name: str) -> None:
        _set(release_id, phase=name)
        emit("phase", text=name)

    def g(*args: str, cwd: Path = wt, timeout: float = 300) -> str:
        return gitops.git(cwd, *args, timeout=timeout)

    _set(release_id, status="running")
    emit("status", status="running", text=f"开始发布 {rel.tag}")
    try:
        for r in reqs:
            if r.status != ReqStatus.ready or not r.head_commit:
                raise RuntimeError(f"#{r.id} 不是待发布状态，或没有提交")
        if gitops.git(repo, "tag", "--list", rel.tag).strip():
            raise RuntimeError(f"tag {rel.tag} 已存在")

        remote = origin_url(repo)
        if remote:
            phase("获取远程最新状态")
            await asyncio.to_thread(gitops.git, repo, "fetch", "origin", "--tags", timeout=300)
            emit("info", text=f"已 fetch {remote}")

        phase("准备发布工作区")
        base = gitops.rev_parse(repo, branch)
        if remote:
            ob = gitops.git(repo, "rev-parse", "--verify", f"origin/{branch}", check=False).strip()
            if ob and subprocess.run(["git", "merge-base", "--is-ancestor", ob, base], cwd=repo).returncode != 0:
                raise RuntimeError(f"远程 {branch} 有本地没有的提交，先在你的工作区 git pull，再发布")
        _set(release_id, base_commit=base)
        if wt.exists():
            gitops.remove_worktree(repo, wt, "")
        await asyncio.to_thread(gitops.git, repo, "worktree", "add", "--detach", str(wt), base)
        emit("info", text=f"基于 {branch} @ {base[:10]}，工作区 {wt}")

        phase("合并需求分支")
        for r in reqs:
            msg = f"wb: 合并 #{r.id} {r.title[:60]}\n\nRequirement: #{r.id}"
            res = subprocess.run(["git", "-c", "user.name=Workbench", "-c", "user.email=agent@workbench.local",
                                  "merge", "--no-ff", "-m", msg, r.head_commit], cwd=wt, capture_output=True, timeout=300)
            if res.returncode != 0:
                conflicts = g("diff", "--name-only", "--diff-filter=U").splitlines()
                subprocess.run(["git", "merge", "--abort"], cwd=wt, capture_output=True)
                raise RuntimeError(f"合并 #{r.id} 冲突：{', '.join(conflicts) or res.stderr.decode('utf-8', 'replace')[:300]}")
            emit("info", text=f"已合并 #{r.id}（{r.head_commit[:10]}）")

        changes = json.loads(rel.version_changes or "{}")
        if changes and proj.version_file.strip():
            phase("更新版本号")
            vf = wt / proj.version_file.strip()
            text, enc = version.read_text(vf)
            new_text, done = version.apply_changes(text, {k: int(v) for k, v in changes.items()})
            vf.write_bytes(new_text.encode(enc))
            g("add", proj.version_file.strip())
            ident = [] if gitops.git(wt, "config", "user.name", check=False).strip() else ["-c", "user.name=Workbench"]
            ident += [] if gitops.git(wt, "config", "user.email", check=False).strip() else ["-c", "user.email=agent@workbench.local"]
            g(*ident, "commit", "-q", "-m", f"release: {rel.tag}\n\n" + "\n".join(f"{k} = {changes[k]}" for k in done))
            emit("info", text="版本号：" + "，".join(f"{k} → {changes[k]}" for k in done))

        commit = g("rev-parse", "HEAD").strip()
        _set(release_id, commit=commit)

        artifacts: list[Path] = []
        build_text = ""
        if proj.build_command.strip():
            phase("发布构建")
            br = await asyncio.to_thread(lambda: run_build(project_id=proj.id, cwd=wt, command=proj.build_command,
                                                           kind="release", commit=commit, cancelled=cancelled))
            with Session(engine) as s:
                b = s.get(Build, br.build_id)
                if b:
                    b.release_id = release_id
                    s.add(b)
                    s.commit()
            emit("build", build_id=br.build_id, kind="release", passed=br.passed, warnings=br.warnings,
                 errors=br.errors, duration_s=br.duration_s, memory=br.memory)
            if not br.passed:
                raise RuntimeError("发布构建失败")
            if br.memory:
                build_text = "\n### 构建信息\n- " + "；".join(f"{m['region']} {m['used']} B / {m['size']} B（{m['percent']}%）" for m in br.memory) + \
                             f"\n- 提交 {commit[:10]}，基于 {branch} @ {base[:10]}\n"
            from .runner import _find_artifact
            elf, image = _find_artifact(wt, proj.artifact_path)
            for p in {elf, image}:
                if p and p.is_file():
                    artifacts.append(p)
            if elf:
                for ext in (".hex", ".bin", ".map"):
                    q = elf.with_suffix(ext)
                    if q.is_file() and q not in artifacts:
                        artifacts.append(q)

        phase("本地归档")
        arch = RELEASES_DIR / f"p{proj.id}" / rel.tag
        if arch.exists():
            shutil.rmtree(arch)
        arch.mkdir(parents=True)
        notes = rel.notes.rstrip() + "\n" + build_text
        (arch / "RELEASE_NOTES.md").write_text(notes, encoding="utf-8")
        with Session(engine) as s:
            (arch / "TEST_REPORT.md").write_text(_report_markdown(s, rel.tag, reqs), encoding="utf-8")
        for a in artifacts:
            shutil.copy2(a, arch / a.name)
        _set(release_id, archive_dir=str(arch))
        emit("info", text=f"已归档到 {arch}（{', '.join(p.name for p in sorted(arch.iterdir()))}）")

        phase("打 tag")
        ident = [] if gitops.git(repo, "config", "user.name", check=False).strip() else ["-c", "user.name=Workbench"]
        ident += [] if gitops.git(repo, "config", "user.email", check=False).strip() else ["-c", "user.email=agent@workbench.local"]
        gitops.git(repo, *ident, "tag", "-a", rel.tag, commit, "-m", f"{rel.title or rel.tag}\n\n{notes}")
        tag_created = True
        emit("info", text=f"已创建 tag {rel.tag} → {commit[:10]}")

        url = ""
        pushed = False
        if remote:
            phase("推送到远程")
            # 只快进：远程分支必须是 commit 的祖先，否则 git 会拒绝
            await asyncio.to_thread(gitops.git, repo, "push", "origin", f"{commit}:refs/heads/{branch}", timeout=600)
            await asyncio.to_thread(gitops.git, repo, "push", "origin", f"refs/tags/{rel.tag}", timeout=600)
            pushed = True
            _set(release_id, pushed=True)
            emit("info", text=f"已推送 {branch} 和 tag {rel.tag} 到 {remote}")

            ok, why = gh_ready(proj.repo_url)
            if ok:
                phase("创建 GitHub Release")
                cmd = [gh_bin() or "gh", "release", "create", rel.tag, "--title", rel.title or rel.tag,
                       "--notes-file", str(arch / "RELEASE_NOTES.md"), "--verify-tag"]
                if proj.repo_url.strip():
                    cmd += ["--repo", proj.repo_url.strip()]
                cmd += [str(arch / "TEST_REPORT.md")] + [str(arch / a.name) for a in artifacts]
                r = await asyncio.to_thread(lambda: subprocess.run(cmd, cwd=repo, capture_output=True, timeout=600, env=config.build_env()))
                out = r.stdout.decode("utf-8", "replace").strip()
                if r.returncode != 0:
                    raise RuntimeError(f"gh release create 失败：{r.stderr.decode('utf-8', 'replace').strip()[:500]}")
                url = next((ln for ln in out.splitlines() if ln.startswith("http")), out)
                emit("info", text=f"GitHub Release：{url}")
            else:
                emit("info", text=f"跳过 GitHub Release：{why}。tag 已推送，可以之后手动创建")
        else:
            emit("info", text=f"没有远程仓库，只做了本地发布。把发布合入你的 {branch}：在你的工作区运行 git merge --ff-only {rel.tag}")

        phase("收尾")
        with Session(engine) as s:
            for r in reqs:
                rr = s.get(Requirement, r.id)
                if rr:
                    rr.status = ReqStatus.released
                    rr.updated_at = now()
                    s.add(rr)
            s.commit()
        for r in reqs:
            # 需求分支已合进发布提交，删掉分支和 worktree（提交仍可从 tag 访问）
            gitops.remove_worktree(repo, gitops.worktree_path(proj.id, r.id), r.branch)  # type: ignore[arg-type]
        gitops.remove_worktree(repo, wt, "")
        _set(release_id, status="succeeded", url=url, phase="完成", finished_at=now())
        hint = "" if not pushed else f"；你本地的 {branch} 落后于远程，有空时 git pull"
        emit("status", status="succeeded", text=f"发布完成：{rel.tag}{hint}")
    except asyncio.CancelledError:
        _set(release_id, status="failed", error="已取消", finished_at=now())
        emit("status", status="failed", text="已取消")
        if tag_created and not _get_pushed(release_id):
            gitops.git(repo, "tag", "-d", rel.tag, check=False)
    except Exception as e:  # noqa: BLE001
        _set(release_id, status="failed", error=str(e), finished_at=now())
        emit("status", status="failed", text=str(e))
        # 还没推送就失败：删掉本地 tag，便于修复后用同一个版本号重试
        if tag_created and not _get_pushed(release_id):
            gitops.git(repo, "tag", "-d", rel.tag, check=False)
            emit("info", text=f"已删除本地 tag {rel.tag}")
    finally:
        if wt.exists() and _status(release_id) != "succeeded":
            gitops.remove_worktree(repo, wt, "")


def _get_pushed(rid: int) -> bool:
    with Session(engine) as s:
        r = s.get(Release, rid)
        return bool(r and r.pushed)


def _status(rid: int) -> str:
    with Session(engine) as s:
        r = s.get(Release, rid)
        return r.status if r else ""


TAG_RE = re.compile(r"^[A-Za-z0-9][\w.\-/]*$")


AI_SYSTEM = """你是嵌入式固件项目的发布负责人。根据给出的草稿和需求信息，写一份简洁、准确的中文发布说明（Markdown）。
要求：保留版本号标题；按“新增 / 修复 / 注意事项”组织；每条说清对使用者的影响；测试结论如实写（模拟后端、人工判定要注明），
不要夸大，不要编造没提供的信息；只输出发布说明正文。"""


async def ai_polish(draft_notes: str, context: str) -> str:
    """让 agent 润色发布说明（不给任何工具，一轮）。mock 模式原样返回。"""
    if config.AGENT_MODE == "mock":
        return "<!-- mock：未调用模型 -->\n" + draft_notes
    from claude_agent_sdk import AssistantMessage, ClaudeAgentOptions, ResultMessage, TextBlock, query

    env = {}
    if config.ANTHROPIC_BASE_URL:
        env["ANTHROPIC_BASE_URL"] = config.ANTHROPIC_BASE_URL
    if config.ANTHROPIC_API_KEY:
        env["ANTHROPIC_API_KEY"] = config.ANTHROPIC_API_KEY
    opts = ClaudeAgentOptions(tools=[], system_prompt=AI_SYSTEM, max_turns=1, setting_sources=[],
                              model=config.AGENT_MODEL or None, env=env, cwd=str(DATA_DIR))
    text = ""
    async for m in query(prompt=f"# 草稿\n{draft_notes}\n\n# 需求与测试信息\n{context}", options=opts):
        if isinstance(m, AssistantMessage):
            text += "".join(b.text for b in m.content if isinstance(b, TextBlock))
        elif isinstance(m, ResultMessage) and m.is_error:
            raise RuntimeError(f"模型调用失败：{m.subtype}")
    return text.strip() or draft_notes
