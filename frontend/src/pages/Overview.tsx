import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, Bot, CircleDot, FolderKanban, Hand, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, type ReqStatus } from "../api";
import { Button, Card, CardTitle, Chip, Empty, PageHeader, Progress, cx } from "../components/ui";
import { PRIORITY_CHIP, REQ_KIND, REQ_STATUS, greeting, relTime } from "../lib/format";

function Stat({ icon, label, value, sub, to }: { icon: ReactNode; label: string; value: ReactNode; sub: string; to: string }) {
  return (
    <Link to={to}>
      <Card className="flex h-full items-start gap-4 p-5 transition hover:border-stone-300">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">{icon}</div>
        <div>
          <div className="text-xs text-muted">{label}</div>
          <div className="mt-1 text-[28px] font-bold leading-none">{value}</div>
          <div className="mt-1.5 text-[11px] text-muted">{sub}</div>
        </div>
      </Card>
    </Link>
  );
}

/** 流水线：每个阶段的需求数量，人工节点高亮 */
function Pipeline({ counts }: { counts: Record<ReqStatus, number> }) {
  const steps: { s: ReqStatus; human?: boolean }[] = [
    { s: "pending" },
    { s: "implementing" },
    { s: "review", human: true },
    { s: "testing" },
    { s: "ready", human: true },
    { s: "released" },
  ];
  return (
    <div className="flex items-stretch gap-1.5 px-5 pb-5 pt-4">
      {steps.map(({ s, human }, i) => (
        <Link
          key={s}
          to={`/requirements?status=${s}`}
          className={cx(
            "relative flex-1 rounded-lg border px-3 py-2.5 transition hover:border-stone-300",
            human ? "border-amber-200 bg-amber-50/50" : "border-line bg-stone-50/50",
          )}
        >
          <div className="flex items-center gap-1.5 text-[11px] text-muted">
            <span className={cx("h-1.5 w-1.5 rounded-full", REQ_STATUS[s].dot)} />
            {REQ_STATUS[s].label}
            {human && <Hand size={11} className="text-amber-600" />}
          </div>
          <div className="mt-1 text-xl font-bold">{counts[s] ?? 0}</div>
          {i < steps.length - 1 && (
            <span className="absolute -right-[7px] top-1/2 z-10 -translate-y-1/2 text-stone-300">›</span>
          )}
        </Link>
      ))}
    </div>
  );
}

const TABS: { key: string; label: string; match: (s: ReqStatus) => boolean }[] = [
  { key: "all", label: "全部", match: (s) => s !== "closed" && s !== "released" },
  { key: "mine", label: "等我处理", match: (s) => s === "review" || s === "ready" || s === "failed" },
  { key: "agent", label: "agent 处理中", match: (s) => s === "implementing" || s === "testing" },
  { key: "pending", label: "待处理", match: (s) => s === "pending" },
];

export default function Overview() {
  const nav = useNavigate();
  const [tab, setTab] = useState("all");
  const { data: ov, isLoading } = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const { data: reqs = [] } = useQuery({ queryKey: ["requirements", {}], queryFn: () => api.requirements() });

  const fp = ov?.focus_project;
  const tabDef = TABS.find((t) => t.key === tab)!;
  const items = reqs.filter((r) => tabDef.match(r.status)).slice(0, 8);

  return (
    <div className="mx-auto max-w-[1280px] px-10 py-8">
      <PageHeader
        crumb="Workspace / Overview"
        title={`${greeting()}，${fp ? `今天继续推进「${fp.name}」` : "开始今天的工作"}`}
        subtitle="需求交给 agent 实现，关键节点由你把关：审核代码 → 上板测试 → 发布。"
        actions={
          <Button variant="primary" onClick={() => nav("/requirements?new=1")}>
            <Plus size={16} /> 提交需求
          </Button>
        }
      />

      <div className="grid grid-cols-12 gap-5">
        {/* 当前重点项目 */}
        <div className="col-span-12 rounded-2xl bg-hero p-7 text-white lg:col-span-7">
          {fp ? (
            <>
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-white/15 px-3 py-1 text-xs">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" /> 进行中
                </span>
                <span className="text-xs text-white/50">当前重点</span>
              </div>
              <div className="mt-6 text-[34px] font-bold leading-tight">{fp.name}</div>
              <div className="mt-1.5 text-sm text-white/55">
                {[fp.mcu, fp.description].filter(Boolean).join(" · ") || "没有描述"}
              </div>
              <div className="mt-8 flex items-center justify-between text-xs text-white/60">
                <span>完成度</span>
                <span>
                  {fp.req_counts.released} / {Object.values(fp.req_counts).reduce((a, b) => a + b, 0) - fp.req_counts.closed} · {fp.progress}%
                </span>
              </div>
              <div className="mt-2">
                <Progress value={fp.progress} dark />
              </div>
              <div className="mt-7 flex items-center gap-5">
                <button
                  onClick={() => nav(`/projects?open=${fp.id}`)}
                  className="inline-flex h-10 items-center gap-2 rounded-lg bg-white px-5 text-sm font-semibold text-ink hover:bg-stone-100"
                >
                  查看项目 <ArrowUpRight size={15} />
                </button>
                <button onClick={() => nav(`/source?project=${fp.id}`)} className="text-sm text-white/70 hover:text-white">
                  浏览源码
                </button>
                {fp.due_date && <span className="ml-auto text-xs text-white/50">截止：{fp.due_date}</span>}
              </div>
            </>
          ) : (
            <div className="flex h-full min-h-56 flex-col items-start justify-center">
              <div className="text-2xl font-bold">还没有项目</div>
              <div className="mt-2 text-sm text-white/55">先建一个项目，填好本地仓库路径，就能提交需求和浏览源码。</div>
              <button
                onClick={() => nav("/projects?new=1")}
                className="mt-6 inline-flex h-10 items-center gap-2 rounded-lg bg-white px-5 text-sm font-semibold text-ink"
              >
                <Plus size={15} /> 新建项目
              </button>
            </div>
          )}
        </div>

        <div className="col-span-12 grid grid-cols-2 gap-5 lg:col-span-5">
          <Stat icon={<CircleDot size={20} />} label="进行中工作项" value={ov?.open_req_count ?? "–"} sub="未发布、未关闭的需求和缺陷" to="/requirements" />
          <Stat icon={<Hand size={20} />} label="等我处理" value={ov?.awaiting_me ?? "–"} sub="待审核 · 待发布 · 失败" to="/requirements?status=review" />
          <Stat icon={<AlertTriangle size={20} />} label="未关闭缺陷" value={ov?.open_bug_count ?? "–"} sub="类型为缺陷的工作项" to="/requirements?kind=bug" />
          <Stat icon={<FolderKanban size={20} />} label="进行中项目" value={ov?.active_project_count ?? "–"} sub={`共 ${ov?.project_count ?? 0} 个项目`} to="/projects" />
        </div>

        {/* 流水线 */}
        <Card className="col-span-12">
          <CardTitle
            title="需求流水线"
            hint="带手形标记的是人工确认节点：上板前审核代码、发布前看测试报告"
            right={
              <span className="inline-flex items-center gap-1.5 text-xs text-muted">
                <Bot size={14} /> agent 运行中 / 排队：{ov?.agent_running ?? 0}
              </span>
            }
          />
          {ov && <Pipeline counts={ov.req_by_status} />}
        </Card>

        {/* 我的工作项 */}
        <Card className="col-span-12 lg:col-span-8">
          <CardTitle title="我的工作项" hint="按优先级排序，点击查看详情" />
          <div className="mt-3 flex gap-5 border-b border-line px-5 text-[13px]">
            {TABS.map((t) => {
              const n = reqs.filter((r) => t.match(r.status)).length;
              return (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className={cx(
                    "-mb-px border-b-2 pb-2.5 transition",
                    tab === t.key ? "border-accent font-semibold text-ink" : "border-transparent text-muted hover:text-ink",
                  )}
                >
                  {t.label} <span className="text-xs text-muted">{n}</span>
                </button>
              );
            })}
          </div>
          {isLoading ? null : items.length === 0 ? (
            <Empty title="这里空空的" hint="提交一个需求或缺陷，它会出现在这里。" />
          ) : (
            <ul className="divide-y divide-line">
              {items.map((r) => (
                <li key={r.id}>
                  <Link to={`/requirements?open=${r.id}`} className="flex items-center gap-3 px-5 py-3 hover:bg-stone-50">
                    <Chip className={PRIORITY_CHIP[r.priority]}>{r.priority}</Chip>
                    <Chip className={REQ_KIND[r.kind].chip}>{REQ_KIND[r.kind].label}</Chip>
                    <span className="min-w-0 flex-1 truncate text-sm">
                      <span className="mr-1.5 text-muted">#{r.id}</span>
                      {r.title}
                    </span>
                    <span className="hidden text-xs text-muted md:inline">{r.project_name}</span>
                    <Chip className={REQ_STATUS[r.status].chip}>{REQ_STATUS[r.status].label}</Chip>
                    <span className="w-16 text-right text-xs text-muted">{relTime(r.updated_at)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {/* 最近构建 */}
        <Card className="col-span-12 lg:col-span-4">
          <CardTitle title="构建、测试与发布" hint="最近的构建、上板测试和版本" right={<Link to="/builds" className="text-xs text-accent hover:underline">全部</Link>} />
          <div className="space-y-2 px-5 pb-5 pt-4 text-sm">
            {(ov?.recent_builds ?? []).length === 0 && <div className="rounded-lg bg-stone-50 px-3 py-6 text-center text-xs text-muted">还没有构建记录</div>}
            {ov?.recent_builds.map((b) => {
              const flash = b.memory.find((m) => /flash/i.test(m.region));
              return (
                <Link key={b.id} to={`/builds?req=${b.requirement_id}`} className="flex items-center gap-2.5 rounded-lg bg-stone-50 px-3 py-2.5 hover:bg-stone-100">
                  <span className={cx("h-2 w-2 shrink-0 rounded-full", b.status === "passed" ? "bg-emerald-500" : b.status === "running" ? "bg-sky-500" : "bg-red-500")} />
                  <span className="min-w-0 flex-1 truncate text-[13px]">#{b.requirement_id} {b.title}</span>
                  {flash && <span className="shrink-0 text-[11px] text-muted">Flash {flash.percent}%</span>}
                  <span className="shrink-0 text-[11px] text-muted">{relTime(b.created_at)}</span>
                </Link>
              );
            })}
            {(ov?.recent_releases ?? []).length > 0 && <div className="pt-2 text-xs font-semibold text-muted">最近发布</div>}
            {ov?.recent_releases.map((r) => (
              <Link key={r.id} to={`/releases?project=${r.project_id}`} className="flex items-center gap-2.5 rounded-lg bg-stone-50 px-3 py-2.5 hover:bg-stone-100">
                <span className={cx("h-2 w-2 shrink-0 rounded-full", r.status === "succeeded" ? "bg-emerald-500" : r.status === "failed" ? "bg-red-500" : "bg-sky-500")} />
                <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{r.tag}</span>
                <span className="shrink-0 text-[11px] text-muted">{r.status === "succeeded" ? (r.pushed ? "已推送" : "本地") : r.status === "failed" ? "失败" : "进行中"}</span>
                <span className="shrink-0 text-[11px] text-muted">{relTime(r.created_at)}</span>
              </Link>
            ))}
            <div className="pt-2 text-xs font-semibold text-muted">最近测试</div>
            {(ov?.recent_reports ?? []).length === 0 && <div className="rounded-lg bg-stone-50 px-3 py-3 text-center text-xs text-muted">还没有测试报告</div>}
            {ov?.recent_reports.map((r) => (
              <Link key={r.id} to={`/tests?req=${r.requirement_id}`} className="flex items-center gap-2.5 rounded-lg bg-stone-50 px-3 py-2.5 hover:bg-stone-100">
                <span className={cx("h-2 w-2 shrink-0 rounded-full", r.verdict === "pass" ? "bg-emerald-500" : r.verdict === "fail" ? "bg-red-500" : "bg-amber-400")} />
                <span className="min-w-0 flex-1 truncate text-[13px]">#{r.requirement_id} {r.title}</span>
                <span className="shrink-0 text-[11px] text-muted">{r.hw_backend === "sim" ? "模拟" : "J-Link"}</span>
                <span className="shrink-0 text-[11px] text-muted">{relTime(r.created_at)}</span>
              </Link>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
