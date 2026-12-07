import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  CircleHelp,
  Cpu,
  FlaskConical,
  GitBranch,
  Hand,
  Loader2,
  Package,
  Play,
  Plug,
  RotateCcw,
  Search,
  Square,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type HwConfirm, type Project, type Requirement, type TestReport } from "../api";
import { RunLog, isLive } from "../components/RunLog";
import { Button, Card, Chip, Empty, ErrorNote, Input, Modal, Textarea, cx } from "../components/ui";
import { REQ_KIND, REQ_STATUS, relTime } from "../lib/format";

const VERDICT: Record<string, { label: string; chip: string; icon: React.ReactNode }> = {
  pass: { label: "通过", chip: "bg-emerald-50 text-emerald-700 border-emerald-200", icon: <CheckCircle2 size={18} /> },
  fail: { label: "不通过", chip: "bg-red-50 text-red-700 border-red-200", icon: <XCircle size={18} /> },
  inconclusive: { label: "无法判定", chip: "bg-amber-50 text-amber-800 border-amber-200", icon: <CircleHelp size={18} /> },
};
const ITEM: Record<string, { label: string; cls: string }> = {
  pass: { label: "通过", cls: "text-emerald-700" },
  fail: { label: "不通过", cls: "text-red-700" },
  unknown: { label: "需人工", cls: "text-amber-700" },
};

/* ------------------------------------------------------------------ 人工确认 */

export function ConfirmCard({ c }: { c: HwConfirm }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const m = useMutation({
    mutationFn: (approve: boolean) => api.decide(c.id, approve, note),
    onSuccess: () => qc.invalidateQueries(),
  });
  return (
    <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4">
      <div className="flex items-center gap-2 text-[13px] font-semibold text-amber-900">
        <Hand size={16} /> 测试 agent 请求写入功率级变量，需要你确认
        <span className="ml-auto text-[11px] font-normal text-amber-700">{relTime(c.created_at)}</span>
      </div>
      <div className="mt-2 font-mono text-[15px] font-bold">
        {c.target} = {c.value}
      </div>
      <div className="mt-2 whitespace-pre-wrap rounded-lg bg-white/70 px-3 py-2 text-[13px] leading-relaxed">{c.reason || "（agent 没有写理由）"}</div>
      <div className="mt-2 text-[11px] text-amber-800">允许前请确认：电机和负载状态安全、急停可用、电源限流已设置。15 分钟不处理按拒绝处理。</div>
      <ErrorNote error={m.error} />
      <div className="mt-3 flex items-center gap-2">
        <Input className="flex-1 bg-white" placeholder="给 agent 的说明（可选）" value={note} onChange={(e) => setNote(e.target.value)} />
        <Button variant="danger" disabled={m.isPending} onClick={() => m.mutate(false)}>
          拒绝
        </Button>
        <Button variant="primary" disabled={m.isPending} onClick={() => confirm(`确认允许写入 ${c.target} = ${c.value}？`) && m.mutate(true)}>
          允许
        </Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 报告 */

function ReportView({ report }: { report: TestReport }) {
  const v = VERDICT[report.verdict] ?? VERDICT.inconclusive;
  return (
    <div className="mx-auto max-w-5xl space-y-4 px-6 py-5">
      <div className={cx("flex items-start gap-3 rounded-xl border px-4 py-3", v.chip)}>
        <span className="mt-0.5">{v.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-bold">结论：{v.label}{report.hw_backend === "manual" ? "（人工判定）" : ""}</div>
          <div className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed text-ink">{report.summary}</div>
        </div>
        <div className="shrink-0 text-right text-[11px] text-muted">
          <div>{({ sim: "模拟后端", jlink: "J-Link", manual: "人工" } as Record<string, string>)[report.hw_backend] ?? report.hw_backend} · {report.firmware}</div>
          <div className="font-mono">{report.commit.slice(0, 10)}</div>
          <div>{relTime(report.created_at)}</div>
        </div>
      </div>
      {report.verdict === "inconclusive" && (
        <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
          <CircleHelp size={14} /> agent 无法自动判定。按「证据 / 人工验证方法」列自己验证后，点右上角「人工判定」。
        </div>
      )}
      {report.hw_backend === "sim" && (
        <div className="flex items-center gap-2 rounded-lg bg-stone-100 px-3 py-2 text-[12px] text-muted">
          <AlertTriangle size={14} /> 这是在模拟后端上的测试：只能验证流程和变量，不代表真实硬件行为。接上 J-Link 后需要重新测试。
        </div>
      )}
      <table className="w-full overflow-hidden rounded-xl border border-line text-[13px]">
        <thead className="bg-stone-50 text-left text-[12px] text-muted">
          <tr>
            <th className="w-[34%] px-4 py-2 font-medium">验收标准</th>
            <th className="w-20 px-2 py-2 font-medium">结果</th>
            <th className="px-2 py-2 font-medium">证据 / 人工验证方法</th>
          </tr>
        </thead>
        <tbody>
          {report.items.map((it, i) => (
            <tr key={i} className="border-t border-line align-top">
              <td className="px-4 py-2.5">{it.criterion}</td>
              <td className={cx("px-2 py-2.5 font-semibold", ITEM[it.result]?.cls)}>{ITEM[it.result]?.label ?? it.result}</td>
              <td className="whitespace-pre-wrap px-2 py-2.5 text-[12.5px] leading-relaxed text-stone-700">{it.evidence}</td>
            </tr>
          ))}
          {report.items.length === 0 && report.hw_backend !== "manual" && (
            <tr>
              <td colSpan={3} className="px-4 py-6 text-center text-muted">报告没有逐项结果</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ 硬件面板 */

function HwPanel({ project }: { project: Project }) {
  const qc = useQueryClient();
  const { data: st, error } = useQuery({ queryKey: ["hw", project.id], queryFn: () => api.hwStatus(project.id), refetchInterval: 3000 });
  const [names, setNames] = useState("");
  const [q, setQ] = useState("");
  const conn = useMutation({
    mutationFn: (on: boolean) => (on ? api.hwConnect(project.id) : api.hwDisconnect(project.id)),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["hw", project.id] }),
  });
  const read = useMutation({ mutationFn: () => api.hwRead(project.id, names.split(/[\s,]+/).filter(Boolean)) });
  const search = useMutation({ mutationFn: () => api.hwSymbols(project.id, q || "*") });

  return (
    <div className="mx-auto max-w-5xl space-y-4 px-6 py-5">
      <ErrorNote error={error || conn.error} />
      {st && (
        <Card className="p-4">
          <div className="flex items-center gap-3 text-[13px]">
            <Cpu size={18} className="text-muted" />
            <span className="font-semibold">{st.kind === "sim" ? "模拟目标板" : `J-Link · ${st.device ?? ""}`}</span>
            <span className={cx("flex items-center gap-1", st.connected ? "text-emerald-700" : "text-muted")}>
              <span className={cx("h-2 w-2 rounded-full", st.connected ? "bg-emerald-500" : "bg-stone-300")} />
              {st.connected ? "已连接" : "未连接"}
            </span>
            {st.elf && <span className="text-muted">ELF：{st.elf}</span>}
            {st.owner && <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[11px] text-sky-700">占用：{st.owner}</span>}
            <div className="ml-auto flex gap-2">
              {st.connected ? (
                <Button size="sm" disabled={!!st.owner || conn.isPending} onClick={() => conn.mutate(false)}>
                  断开
                </Button>
              ) : (
                <Button size="sm" disabled={conn.isPending} onClick={() => conn.mutate(true)}>
                  <Plug size={13} /> 连接
                </Button>
              )}
            </div>
          </div>
          <div className="mt-3 grid grid-cols-3 gap-3 text-[12px]">
            {(
              [
                ["可写白名单", st.writable],
                ["功率级（需确认）", st.power],
                ["安全状态", st.safe_state],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-lg bg-stone-50 px-3 py-2">
                <div className="text-muted">{k}</div>
                <div className="mt-1 font-mono text-[11.5px]">{v.length ? v.join("\n").split("\n").map((x) => <div key={x}>{x}</div>) : <span className="text-amber-700">未配置</span>}</div>
              </div>
            ))}
          </div>
          {(!st.writable.length || !st.safe_state.length) && (
            <div className="mt-2 text-[11px] text-muted">
              在 <Link to={`/projects?open=${project.id}`} className="text-accent hover:underline">项目设置</Link> 里配置安全规则。
            </div>
          )}
        </Card>
      )}

      <Card className="p-4">
        <div className="text-[13px] font-semibold">读变量</div>
        <div className="mt-1 text-[11px] text-muted">手动读取，不受白名单限制（只读）。用于确认 agent 的结论或调试模拟覆盖。</div>
        <div className="mt-3 flex gap-2">
          <Input className="font-mono" placeholder="g_stats  或  g_stats.isr_latency_us, buf[3]" value={names} onChange={(e) => setNames(e.target.value)} onKeyDown={(e) => e.key === "Enter" && read.mutate()} />
          <Button disabled={!names.trim() || read.isPending} onClick={() => read.mutate()}>
            读取
          </Button>
        </div>
        <ErrorNote error={read.error} />
        {read.data && (
          <table className="mt-3 w-full font-mono text-[12px]">
            <tbody>
              {Object.entries(read.data).map(([k, v]) => (
                <tr key={k} className="border-t border-line">
                  <td className="py-1 pr-4 text-muted">{k}</td>
                  <td className={cx("py-1", typeof v === "object" && v && "error" in v ? "text-red-600" : "")}>
                    {typeof v === "object" && v && "error" in v ? String((v as { error: string }).error) : String(v)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card className="p-4">
        <div className="text-[13px] font-semibold">查找变量</div>
        <div className="mt-3 flex gap-2">
          <Input className="font-mono" placeholder="*jitter*" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && search.mutate()} />
          <Button onClick={() => search.mutate()} disabled={search.isPending}>
            <Search size={14} /> 搜索
          </Button>
        </div>
        <ErrorNote error={search.error} />
        {search.data && (
          <table className="mt-3 w-full text-[12px]">
            <tbody>
              {search.data.map((x) => (
                <tr key={x.name} className="cursor-pointer border-t border-line hover:bg-stone-50" onClick={() => setNames(x.name)}>
                  <td className="py-1 pr-3 font-mono">{x.name}</td>
                  <td className="py-1 pr-3 font-mono text-muted">{x.addr}</td>
                  <td className="py-1 pr-3">{x.type}</td>
                  <td className="py-1 text-muted">{x.file}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ 详情 */

function RejectBack({ req, report, onClose }: { req: Requirement; report?: TestReport; onClose: () => void }) {
  const qc = useQueryClient();
  const initial = useMemo(() => {
    if (!report) return "";
    const bad = report.items.filter((i) => i.result === "fail");
    return bad.length ? "上板测试不通过的项：\n" + bad.map((i) => `- ${i.criterion}：${i.evidence}`).join("\n") : "";
  }, [report]);
  const [text, setText] = useState(initial);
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
      wide
      title={`退回实现 agent 修改 · #${req.id}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!text.trim() || m.isPending} onClick={() => m.mutate()}>
            <RotateCcw size={14} /> 退回修改
          </Button>
        </>
      }
    >
      <ErrorNote error={m.error} />
      <p className="mb-3 text-sm text-muted">实现 agent 会在原分支上继续改，改完重新进入代码审核。</p>
      <Textarea autoFocus className="min-h-48" value={text} onChange={(e) => setText(e.target.value)} />
    </Modal>
  );
}

function ManualVerdict({ req, onClose }: { req: Requirement; onClose: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const m = useMutation({
    mutationFn: (passed: boolean) => api.verdict(req.id, passed, note),
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });
  return (
    <Modal
      open
      title={`人工判定 · #${req.id}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="danger" disabled={m.isPending} onClick={() => m.mutate(false)}>
            <XCircle size={14} /> 不通过
          </Button>
          <Button variant="primary" disabled={m.isPending} onClick={() => m.mutate(true)}>
            <CheckCircle2 size={14} /> 通过，进入待发布
          </Button>
        </>
      }
    >
      <ErrorNote error={m.error} />
      <p className="mb-3 text-sm text-muted">你自己上板或用仪器验证后，在这里给出结论。会记一份「人工判定」报告。</p>
      <Textarea autoFocus className="min-h-28" value={note} onChange={(e) => setNote(e.target.value)} placeholder="验证方法和结果，例如：真板上擦 4 KiB、写 300 字节读回一致；整片擦除 21 s 返回 0" />
    </Modal>
  );
}

function Detail({ req, project }: { req: Requirement; project?: Project }) {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as "report" | "log" | "hw") || "report";
  const setTab = (t: string) => {
    const next = new URLSearchParams(params);
    next.set("tab", t);
    setParams(next, { replace: true });
  };
  const [rejecting, setRejecting] = useState(false);
  const [judging, setJudging] = useState(false);

  const { data: runs = [] } = useQuery({
    queryKey: ["runs", req.id],
    queryFn: () => api.runs({ requirement_id: req.id }),
    refetchInterval: (q) => (isLive(q.state.data?.[0]) ? 1500 : 8000),
  });
  const testRuns = runs.filter((r) => r.kind === "test");
  const run = testRuns[0];
  const live = isLive(run);
  const { data: reports = [] } = useQuery({ queryKey: ["reports", req.id], queryFn: () => api.reports(req.id) });
  const { data: pending = [] } = useQuery({
    queryKey: ["confirms", req.id],
    queryFn: () => api.confirms({ requirement_id: req.id }),
    refetchInterval: live ? 1000 : 5000,
  });
  const report = reports[0];

  const wasLive = useRef(live);
  useEffect(() => {
    if (wasLive.current && !live) qc.invalidateQueries();
    wasLive.current = live;
  }, [live, qc]);
  useEffect(() => {
    if (!report && tab === "report" && run) setTab("log");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report, run]);

  const act = useMutation({ mutationFn: (f: () => Promise<unknown>) => f(), onSuccess: () => qc.invalidateQueries() });
  const canTest = !live && !!req.head_commit && ["testing", "failed", "ready"].includes(req.status);

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col bg-white">
      <div className="border-b border-line px-6 py-4">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[12px] text-muted">
              <span>#{req.id}</span>
              <Chip className={REQ_KIND[req.kind].chip}>{REQ_KIND[req.kind].label}</Chip>
              <Chip className={REQ_STATUS[req.status].chip}>{REQ_STATUS[req.status].label}</Chip>
              <span>{req.project_name}</span>
              <Link to={`/builds?req=${req.id}`} className="text-accent hover:underline">
                代码与构建
              </Link>
            </div>
            <div className="mt-1.5 text-lg font-bold leading-snug">{req.title}</div>
            {req.branch && (
              <div className="mt-1.5 flex items-center gap-2 font-mono text-[11px] text-muted">
                <GitBranch size={12} /> {req.branch} @ {req.head_commit.slice(0, 8)}
                {project && <span className="font-sans">· 后端：{project.hw_backend === "sim" ? "模拟" : "J-Link"}</span>}
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            {live && run && (
              <Button variant="danger" onClick={() => confirm("取消测试？会立即写入安全状态。") && act.mutate(() => api.cancelRun(run.id))}>
                <Square size={13} /> 取消测试
              </Button>
            )}
            {!live && req.status === "failed" && req.head_commit && (
              <Button onClick={() => setRejecting(true)}>
                <RotateCcw size={14} /> 退回修改
              </Button>
            )}
            {!live && ["testing", "failed"].includes(req.status) && reports.length > 0 && (
              <Button onClick={() => setJudging(true)}>
                <CheckCircle2 size={14} /> 人工判定
              </Button>
            )}
            {canTest && (
              <Button variant={req.status === "ready" ? "outline" : "primary"} disabled={act.isPending} onClick={() => act.mutate(() => api.startTest(req.id))}>
                <Play size={14} /> {testRuns.length ? "重新测试" : "开始上板测试"}
              </Button>
            )}
            {!live && req.status === "ready" && (
              <Link to={`/releases?project=${req.project_id}&req=${req.id}`}>
                <Button variant="primary">
                  <Package size={14} /> 去发布
                </Button>
              </Link>
            )}
          </div>
        </div>
        <ErrorNote error={act.error} />
        {run && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-stone-50 px-4 py-2.5 text-[12px]">
            <Bot size={14} className="text-muted" />
            <span className="font-medium">测试 run {run.id}</span>
            {live ? (
              <span className="flex items-center gap-1 text-sky-700">
                <Loader2 size={12} className="animate-spin" />
                {run.phase || "排队中"}
              </span>
            ) : (
              <span className={run.status === "failed" ? "text-red-700" : run.status === "succeeded" ? "text-emerald-700" : "text-muted"}>
                {run.status === "succeeded" ? "完成" : run.status === "failed" ? "失败" : run.status === "cancelled" ? "已取消" : run.status}
              </span>
            )}
            <span className="text-muted">{run.model}</span>
            {run.num_turns > 0 && <span className="text-muted">{run.num_turns} 轮</span>}
            {run.error && <span className="flex items-center gap-1 text-red-700"><AlertTriangle size={12} />{run.error}</span>}
          </div>
        )}
        {pending.length > 0 && (
          <div className="mt-3 space-y-2">
            {pending.map((c) => (
              <ConfirmCard key={c.id} c={c} />
            ))}
          </div>
        )}
      </div>

      <div className="flex shrink-0 gap-5 border-b border-line px-6 text-[13px]">
        {(
          [
            ["report", `测试报告${reports.length ? `（${reports.length}）` : ""}`],
            ["log", "agent 过程"],
            ["hw", "硬件"],
          ] as const
        ).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)} className={cx("-mb-px border-b-2 py-2.5", tab === k ? "border-accent font-semibold" : "border-transparent text-muted hover:text-ink")}>
            {label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === "report" &&
          (report ? (
            <>
              <ReportView report={report} />
              {reports.length > 1 && (
                <div className="mx-auto max-w-5xl px-6 pb-6 text-[12px] text-muted">
                  历史报告：
                  {reports.slice(1).map((r) => (
                    <span key={r.id} className="ml-2">
                      #{r.id} {VERDICT[r.verdict]?.label}（{relTime(r.created_at)}）
                    </span>
                  ))}
                </div>
              )}
            </>
          ) : (
            <Empty icon={<FlaskConical size={36} />} title="还没有测试报告" hint={live ? "测试进行中…" : "批准代码后会自动开始上板测试，也可以点右上角手动开始。"} />
          ))}
        {tab === "log" && (run ? <RunLog run={run} /> : <Empty icon={<Bot size={36} />} title="还没有测试运行" />)}
        {tab === "hw" && (project ? <HwPanel project={project} /> : null)}
      </div>
      {rejecting && <RejectBack req={req} report={report} onClose={() => setRejecting(false)} />}
      {judging && <ManualVerdict req={req} onClose={() => setJudging(false)} />}
    </div>
  );
}

export default function Tests() {
  const [params, setParams] = useSearchParams();
  const { data: reqs = [] } = useQuery({ queryKey: ["requirements", {}], queryFn: () => api.requirements(), refetchInterval: 5000 });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: pending = [] } = useQuery({ queryKey: ["confirms", "all"], queryFn: () => api.confirms(), refetchInterval: 3000 });
  const list = useMemo(
    () =>
      reqs
        .filter((r) => r.head_commit && ["testing", "ready", "failed", "released"].includes(r.status))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    [reqs],
  );
  const selId = Number(params.get("req")) || pending[0]?.requirement_id || list[0]?.id || null;
  const sel = reqs.find((r) => r.id === selId);
  const waiting = new Set(pending.map((c) => c.requirement_id));

  return (
    <div className="flex h-full">
      <div className="flex w-[300px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line px-4 py-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Workspace / Tests</div>
          <div className="mt-1 text-lg font-bold">测试验证</div>
          <div className="mt-1 text-[11px] text-muted">批准代码后自动上板测试；功率级操作需要你确认</div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {list.length === 0 && <div className="p-4 text-xs text-muted">还没有进入测试的需求</div>}
          {list.map((r) => (
            <button
              key={r.id}
              onClick={() => setParams({ req: String(r.id) })}
              className={cx("block w-full border-b border-line px-4 py-3 text-left hover:bg-stone-50", sel?.id === r.id && "bg-accent-soft hover:bg-accent-soft")}
            >
              <div className="flex items-center gap-1.5">
                <Chip className={REQ_STATUS[r.status].chip}>{REQ_STATUS[r.status].label}</Chip>
                {waiting.has(r.id) && (
                  <Chip className="bg-amber-400 text-white">
                    <Hand size={10} /> 等你确认
                  </Chip>
                )}
                <span className="ml-auto text-[11px] text-muted">#{r.id}</span>
              </div>
              <div className="mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug">{r.title}</div>
              <div className="mt-1 flex justify-between text-[11px] text-muted">
                <span className="truncate">{r.project_name}</span>
                <span>{relTime(r.updated_at)}</span>
              </div>
            </button>
          ))}
        </div>
      </div>
      {sel ? (
        <Detail key={sel.id} req={sel} project={projects.find((p) => p.id === sel.project_id)} />
      ) : (
        <Card className="m-8 flex-1">
          <Empty icon={<FlaskConical size={36} />} title="没有选中需求" hint="在「代码与构建」里批准代码后，需求会出现在这里。" />
        </Card>
      )}
    </div>
  );
}
