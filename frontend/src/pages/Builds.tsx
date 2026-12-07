import { DiffEditor } from "@monaco-editor/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bot,
  Check,
  CircleSlash,
  FileCode2,
  GitBranch,
  Hammer,
  Loader2,
  Play,
  RotateCcw,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type AgentRun, type Build, type MemRegion, type Requirement } from "../api";
import { Button, Card, Chip, Empty, ErrorNote, Modal, Textarea, cx } from "../components/ui";
import { REQ_KIND, REQ_STATUS, fmtSize, relTime } from "../lib/format";
import { languageOf } from "../monaco";
import { RunLog, isLive } from "../components/RunLog";
import { Markdown } from "../components/Markdown";

const RUN_STATUS: Record<string, { label: string; chip: string }> = {
  queued: { label: "排队中", chip: "bg-stone-100 text-stone-600" },
  running: { label: "运行中", chip: "bg-sky-50 text-sky-700" },
  succeeded: { label: "完成", chip: "bg-emerald-50 text-emerald-700" },
  failed: { label: "失败", chip: "bg-red-50 text-red-700" },
  cancelled: { label: "已取消", chip: "bg-stone-100 text-stone-500" },
};
const BUILD_KIND: Record<string, string> = { baseline: "基线", agent: "agent 自查", final: "最终" };

function duration(r: AgentRun): string {
  if (!r.started_at) return "";
  const end = r.finished_at ? new Date(r.finished_at).getTime() : Date.now();
  const s = Math.max(0, Math.round((end - new Date(r.started_at).getTime()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

/* ------------------------------------------------------------------ 左侧需求列表 */

function ReqList({ reqs, selected, onSelect }: { reqs: Requirement[]; selected: number | null; onSelect: (id: number) => void }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {reqs.length === 0 && <div className="p-4 text-xs text-muted">还没有派过 agent 的需求</div>}
      {reqs.map((r) => (
        <button
          key={r.id}
          onClick={() => onSelect(r.id)}
          className={cx(
            "block w-full border-b border-line px-4 py-3 text-left transition hover:bg-stone-50",
            selected === r.id && "bg-accent-soft hover:bg-accent-soft",
          )}
        >
          <div className="flex items-center gap-1.5">
            <Chip className={REQ_STATUS[r.status].chip}>{REQ_STATUS[r.status].label}</Chip>
            <Chip className={REQ_KIND[r.kind].chip}>{REQ_KIND[r.kind].label}</Chip>
            <span className="ml-auto text-[11px] text-muted">#{r.id}</span>
          </div>
          <div className="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug">{r.title}</div>
          <div className="mt-1 flex justify-between text-[11px] text-muted">
            <span className="truncate">{r.project_name}</span>
            <span className="shrink-0">{relTime(r.updated_at)}</span>
          </div>
        </button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ 改动 */

function DiffView({ req }: { req: Requirement }) {
  const { data, error } = useQuery({
    queryKey: ["diff", req.id, req.head_commit],
    queryFn: () => api.diff(req.id),
    enabled: !!req.head_commit,
  });
  const [file, setFile] = useState<string>("");
  const [inline, setInline] = useState(false);
  const files = data?.files ?? [];
  const current = file && files.some((f) => f.path === file) ? file : files[0]?.path ?? "";
  const { data: content } = useQuery({
    queryKey: ["diffFile", req.id, req.head_commit, current],
    queryFn: () => api.diffFile(req.id, current),
    enabled: !!current,
  });

  if (!req.head_commit) return <Empty icon={<FileCode2 size={36} />} title="还没有改动" hint="agent 完成并提交后，这里显示和基线的差异。" />;
  if (error) return <div className="p-5"><ErrorNote error={error} /></div>;
  const add = files.reduce((a, f) => a + f.additions, 0);
  const del = files.reduce((a, f) => a + f.deletions, 0);

  return (
    <div className="flex h-full min-h-0">
      <div className="w-[280px] shrink-0 overflow-y-auto border-r border-line">
        <div className="border-b border-line px-3 py-2 text-[12px] text-muted">
          {files.length} 个文件 · <span className="text-emerald-600">+{add}</span> <span className="text-red-600">−{del}</span>
        </div>
        {files.map((f) => (
          <button
            key={f.path}
            onClick={() => setFile(f.path)}
            title={f.path}
            className={cx(
              "flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] hover:bg-stone-50",
              current === f.path && "bg-accent-soft hover:bg-accent-soft",
            )}
          >
            <span
              className={cx(
                "w-4 shrink-0 text-center font-mono font-bold",
                f.status === "A" ? "text-emerald-600" : f.status === "D" ? "text-red-600" : "text-amber-600",
              )}
            >
              {f.status}
            </span>
            <span className="min-w-0 flex-1 truncate">{f.path}</span>
            <span className="shrink-0 font-mono text-[11px]">
              <span className="text-emerald-600">+{f.additions}</span> <span className="text-red-600">−{f.deletions}</span>
            </span>
          </button>
        ))}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line px-3 text-[12px]">
          <span className="truncate font-medium">{current}</span>
          <label className="ml-auto flex items-center gap-1.5 text-muted">
            <input type="checkbox" checked={inline} onChange={(e) => setInline(e.target.checked)} className="accent-accent" />
            合并显示
          </label>
        </div>
        <div className="min-h-0 flex-1">
          {content && (
            <DiffEditor
              key={`${req.head_commit}:${current}`}
              original={content.old}
              modified={content.new}
              language={languageOf(current)}
              theme="workbench"
              options={{
                readOnly: true,
                renderSideBySide: !inline,
                fontSize: 12.5,
                fontFamily: "JetBrains Mono, Cascadia Code, Consolas, SF Mono, monospace",
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                automaticLayout: true,
                hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 6 },
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 构建 */

function MemDelta({ base, cur, passed }: { base?: MemRegion[]; cur: MemRegion[]; passed: boolean }) {
  if (!cur.length) return <span className="text-muted">{passed ? "未重新链接" : "—"}</span>;
  return (
    <div className="space-y-0.5">
      {cur.map((m) => {
        const b = base?.find((x) => x.region === m.region);
        const d = b ? m.used - b.used : 0;
        return (
          <div key={m.region} className="flex gap-2 font-mono text-[11px]">
            <span className="w-14 text-muted">{m.region}</span>
            <span>{fmtSize(m.used)}</span>
            <span className="text-muted">/ {fmtSize(m.size)} ({m.percent}%)</span>
            {b && d !== 0 && <span className={d > 0 ? "text-red-600" : "text-emerald-600"}>{d > 0 ? "+" : ""}{d} B</span>}
          </div>
        );
      })}
    </div>
  );
}

function BuildLog({ build }: { build: Build }) {
  const [text, setText] = useState("");
  const offset = useRef(0);
  useEffect(() => {
    setText("");
    offset.current = 0;
    let stop = false;
    const tick = async () => {
      const r = await api.buildLog(build.id, offset.current);
      if (stop) return;
      offset.current = r.offset;
      if (r.text) setText((t) => t + r.text);
      if (r.status !== "running" && !r.text) return;
      setTimeout(tick, r.status === "running" ? 1000 : 0);
    };
    tick();
    return () => {
      stop = true;
    };
  }, [build.id]);
  return <pre className="h-full overflow-auto bg-[#1e2124] p-4 font-mono text-[11.5px] leading-relaxed text-stone-200">{text}</pre>;
}

function BuildsView({ req }: { req: Requirement }) {
  const { data: builds = [] } = useQuery({
    queryKey: ["builds", req.id],
    queryFn: () => api.builds({ requirement_id: req.id }),
    refetchInterval: (q) => ((q.state.data ?? []).some((b) => b.status === "running") ? 1500 : false),
  });
  const [sel, setSel] = useState<number | null>(null);
  const baseline = builds.find((b) => b.kind === "baseline");
  const selected = builds.find((b) => b.id === sel) ?? builds[0];
  if (!builds.length) return <Empty icon={<Hammer size={36} />} title="还没有构建记录" hint="项目配置了构建命令后，agent 开始前会先做一次基线构建。" />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="max-h-[45%] shrink-0 overflow-y-auto border-b border-line">
        <table className="w-full text-[12px]">
          <thead className="sticky top-0 bg-stone-50 text-left text-muted">
            <tr>
              <th className="px-4 py-2 font-medium">#</th>
              <th className="px-2 py-2 font-medium">类型</th>
              <th className="px-2 py-2 font-medium">结果</th>
              <th className="px-2 py-2 font-medium" title="增量编译只输出重新编译文件的警告，所以和基线的总数不能直接比">改动文件警告</th>
              <th className="px-2 py-2 font-medium">输出警告 / 错误</th>
              <th className="px-2 py-2 font-medium">耗时</th>
              <th className="px-2 py-2 font-medium">内存（相对基线）</th>
              <th className="px-2 py-2 font-medium">时间</th>
            </tr>
          </thead>
          <tbody>
            {builds.map((b) => (
              <tr
                key={b.id}
                onClick={() => setSel(b.id)}
                className={cx("cursor-pointer border-t border-line align-top hover:bg-stone-50", selected?.id === b.id && "bg-accent-soft hover:bg-accent-soft")}
              >
                <td className="px-4 py-2 font-mono text-muted">{b.id}</td>
                <td className="px-2 py-2">{BUILD_KIND[b.kind]}</td>
                <td className="px-2 py-2">
                  {b.status === "running" ? (
                    <span className="flex items-center gap-1 text-sky-700"><Loader2 size={12} className="animate-spin" />进行中</span>
                  ) : b.status === "passed" ? (
                    <span className="text-emerald-700">通过</span>
                  ) : (
                    <span className="text-red-700">失败{b.exit_code !== null ? `（${b.exit_code}）` : ""}</span>
                  )}
                </td>
                <td className="px-2 py-2">
                  {b.kind === "baseline" ? (
                    <span className="text-muted">—</span>
                  ) : (
                    <span className={b.changed_warnings > 0 ? "font-semibold text-amber-700" : "text-emerald-700"}>{b.changed_warnings}</span>
                  )}
                </td>
                <td className="px-2 py-2 text-muted">
                  {b.warnings} / {b.errors}
                </td>
                <td className="px-2 py-2">{b.duration_s}s</td>
                <td className="px-2 py-2">
                  <MemDelta base={b.kind === "baseline" ? undefined : baseline?.memory} cur={b.memory} passed={b.status === "passed"} />
                </td>
                <td className="px-2 py-2 text-muted">{relTime(b.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="min-h-0 flex-1">{selected && <BuildLog build={selected} />}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ 详情 */

function RejectDialog({ req, onClose }: { req: Requirement; onClose: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const m = useMutation({
    mutationFn: () => api.reject(req.id, text),
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });
  return (
    <Modal
      open
      title={`驳回重做 · #${req.id}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!text.trim() || m.isPending} onClick={() => m.mutate()}>
            <RotateCcw size={14} /> 让 agent 重做
          </Button>
        </>
      }
    >
      <ErrorNote error={m.error} />
      <p className="mb-3 text-sm text-muted">agent 会在原分支上继续修改，并逐条处理你的意见。</p>
      <Textarea
        autoFocus
        className="min-h-40"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={"例如：\n- 统计不要放在中断里做浮点除法\n- 新增的变量放到对应的 RAM 段"}
      />
    </Modal>
  );
}

function Detail({ req }: { req: Requirement }) {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as "log" | "diff" | "builds") || "log";
  const setTab = (t: string) => {
    const next = new URLSearchParams(params);
    next.set("tab", t);
    setParams(next, { replace: true });
  };
  const [rejecting, setRejecting] = useState(false);
  const { data: runs = [] } = useQuery({
    queryKey: ["runs", req.id],
    queryFn: () => api.runs({ requirement_id: req.id }),
    refetchInterval: (q) => (isLive(q.state.data?.[0]) ? 1500 : 8000),
  });
  const [runSel, setRunSel] = useState<number | null>(null);
  const run = runs.find((r) => r.id === runSel) ?? runs[0];
  const live = isLive(runs[0]);

  // 运行结束时刷新需求、diff、构建
  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live) qc.invalidateQueries();
    wasLive.current = live;
  }, [live, qc]);

  const act = useMutation({
    mutationFn: (f: () => Promise<unknown>) => f(),
    onSuccess: () => qc.invalidateQueries(),
  });

  const canStart = !live && ["pending", "failed"].includes(req.status);
  const inReview = !live && req.status === "review";

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-white">
      {/* 头部 */}
      <div className="border-b border-line px-6 py-4">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[12px] text-muted">
              <span>#{req.id}</span>
              <Chip className={REQ_KIND[req.kind].chip}>{REQ_KIND[req.kind].label}</Chip>
              <Chip className={REQ_STATUS[req.status].chip}>{REQ_STATUS[req.status].label}</Chip>
              <span>{req.project_name}</span>
              <Link to={`/requirements?open=${req.id}`} className="text-accent hover:underline">
                需求详情
              </Link>
              {["testing", "ready", "released"].includes(req.status) || (req.status === "failed" && req.head_commit) ? (
                <Link to={`/tests?req=${req.id}`} className="text-accent hover:underline">
                  测试验证
                </Link>
              ) : null}
            </div>
            <div className="mt-1.5 text-lg font-bold leading-snug">{req.title}</div>
            {req.branch && (
              <div className="mt-1.5 flex items-center gap-2 font-mono text-[11px] text-muted">
                <GitBranch size={12} /> {req.branch}
                <span>
                  {req.base_commit.slice(0, 8)} → {req.head_commit ? req.head_commit.slice(0, 8) : "…"}
                </span>
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            {live && run && (
              <Button variant="danger" onClick={() => confirm("取消 agent？已做的改动会保留在工作区但不会提交。") && act.mutate(() => api.cancelRun(run.id))}>
                <Square size={13} /> 取消
              </Button>
            )}
            {canStart && (
              <Button variant="primary" disabled={act.isPending} onClick={() => act.mutate(() => api.implement(req.id))}>
                <Play size={14} /> {req.status === "failed" ? "重新派 agent" : "派 agent 实现"}
              </Button>
            )}
            {req.status === "failed" && req.head_commit && !live && (
              <Button onClick={() => setRejecting(true)}>
                <RotateCcw size={14} /> 带意见重做
              </Button>
            )}
            {inReview && (
              <>
                <Button
                  variant="ghost"
                  onClick={() => confirm("放弃 agent 的全部改动？分支和工作区会被删除，需求回到待处理。") && act.mutate(() => api.discard(req.id))}
                >
                  <Trash2 size={14} /> 放弃
                </Button>
                <Button onClick={() => setRejecting(true)}>
                  <RotateCcw size={14} /> 驳回重做
                </Button>
                <Button variant="primary" onClick={() => confirm("批准这些改动？测试 agent 会自动烧录并上板测试（功率级操作仍需你确认）。") && act.mutate(() => api.approve(req.id))}>
                  <Check size={14} /> 批准，开始上板测试
                </Button>
              </>
            )}
          </div>
        </div>
        <ErrorNote error={act.error} />

        {/* 最近一次运行 */}
        {run && (
          <div className="mt-3 rounded-xl border border-line bg-stone-50 px-4 py-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
              <Bot size={14} className="text-muted" />
              {runs.length > 1 ? (
                <select value={run.id} onChange={(e) => setRunSel(Number(e.target.value))} className="rounded border border-line bg-white px-1 py-0.5 text-[12px]">
                  {runs.map((r, i) => (
                    <option key={r.id} value={r.id}>
                      第 {runs.length - i} 次 · run {r.id}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="font-medium">run {run.id}</span>
              )}
              <Chip className={RUN_STATUS[run.status].chip}>{RUN_STATUS[run.status].label}</Chip>
              {isLive(run) && <span className="flex items-center gap-1 text-sky-700"><Loader2 size={12} className="animate-spin" />{run.phase}</span>}
              <span className="text-muted">{run.model}</span>
              {run.num_turns > 0 && <span className="text-muted">{run.num_turns} 轮</span>}
              {run.cost_usd > 0 && (
                <span className="text-muted" title="SDK 按 Claude 官方价格估算；走中转时以中转的实际扣费为准">≈${run.cost_usd.toFixed(3)}（估算）</span>
              )}
              <span className="text-muted">{duration(run)}</span>
            </div>
            {run.feedback && (
              <div className="mt-2 text-[12px]">
                <span className="text-muted">审核意见：</span>
                <span className="whitespace-pre-wrap">{run.feedback}</span>
              </div>
            )}
            {run.error && (
              <div className="mt-2 flex items-start gap-1.5 text-[12px] text-red-700">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" /> <span className="whitespace-pre-wrap">{run.error}</span>
              </div>
            )}
            {run.summary && !isLive(run) && (
              <details className="mt-2 text-[13px]" open={req.status === "review"}>
                <summary className="cursor-pointer text-[12px] text-muted">agent 总结</summary>
                <div className="mt-1.5 max-h-72 overflow-y-auto"><Markdown text={run.summary} /></div>
              </details>
            )}
          </div>
        )}
      </div>

      {/* 标签页 */}
      <div className="flex shrink-0 gap-5 border-b border-line px-6 text-[13px]">
        {(
          [
            ["log", "agent 过程"],
            ["diff", "代码改动"],
            ["builds", "构建"],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cx("-mb-px border-b-2 py-2.5", tab === k ? "border-accent font-semibold" : "border-transparent text-muted hover:text-ink")}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {tab === "log" && (run ? <RunLog run={run} /> : <Empty icon={<Bot size={36} />} title="还没有派过 agent" hint="点右上角「派 agent 实现」开始。" />)}
        {tab === "diff" && <DiffView req={req} />}
        {tab === "builds" && <BuildsView req={req} />}
      </div>
      {rejecting && <RejectDialog req={req} onClose={() => setRejecting(false)} />}
    </div>
  );
}

const WITH_AGENT: Requirement["status"][] = ["implementing", "review", "testing", "ready", "failed", "released"];

export default function Builds() {
  const [params, setParams] = useSearchParams();
  const { data: reqs = [], isLoading } = useQuery({
    queryKey: ["requirements", {}],
    queryFn: () => api.requirements(),
    refetchInterval: 5000,
  });
  const { data: sys } = useQuery({ queryKey: ["system"], queryFn: api.systemStatus });
  const list = useMemo(
    () =>
      reqs
        .filter((r) => r.branch || WITH_AGENT.includes(r.status))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    [reqs],
  );
  const selId = Number(params.get("req")) || list[0]?.id || null;
  const sel = reqs.find((r) => r.id === selId);

  return (
    <div className="flex h-full">
      <div className="flex w-[300px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line px-4 py-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Workspace / Builds</div>
          <div className="mt-1 text-lg font-bold">代码与构建</div>
          {sys && (
            <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted">
              <Bot size={12} />
              {sys.agent.mode === "mock" ? (
                <span className="text-amber-700">模拟模式（不调用模型）</span>
              ) : (
                <span>
                  {sys.agent.model}
                  {sys.agent.base_url ? " · 中转" : ""}
                </span>
              )}
              {!sys.tools.arm_gcc && (
                <span className="flex items-center gap-0.5 text-amber-700" title="PATH 里找不到 arm-none-eabi-gcc，检查 WB_EXTRA_PATH">
                  <CircleSlash size={11} /> 工具链
                </span>
              )}
            </div>
          )}
        </div>
        {isLoading ? null : <ReqList reqs={list} selected={sel?.id ?? null} onSelect={(id) => setParams({ req: String(id) })} />}
      </div>
      {sel ? (
        <Detail key={sel.id} req={sel} />
      ) : (
        <Card className="m-8 flex-1">
          <Empty
            icon={<X size={36} />}
            title="没有选中需求"
            hint="在「需求与缺陷」里打开一个需求，点「派 agent 实现」，进度会出现在这里。"
          />
        </Card>
      )}
    </div>
  );
}
