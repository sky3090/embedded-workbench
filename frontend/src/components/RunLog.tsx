import { ChevronDown, ChevronRight, FileCheck2, Hammer, Hand, Loader2, ShieldAlert, ShieldCheck, Wrench } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type AgentRun, type MemRegion, type RunEvent } from "../api";
import { Markdown } from "./Markdown";
import { cx } from "./ui";

export const isLive = (r?: AgentRun) => !!r && (r.status === "queued" || r.status === "running");
const BUILD_KIND: Record<string, string> = { baseline: "基线", agent: "agent 自查", final: "最终", release: "发布" };
const VERDICT: Record<string, string> = { pass: "通过", fail: "不通过", inconclusive: "无法判定" };


function useRunEvents(runId: number | undefined, live: boolean) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const cursor = useRef(0);
  useEffect(() => {
    setEvents([]);
    cursor.current = 0;
  }, [runId]);
  useEffect(() => {
    if (!runId) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api.runEvents(runId, cursor.current);
        if (stop) return;
        if (r.events.length) setEvents((e) => [...e, ...r.events]);
        cursor.current = r.cursor;
      } catch {
        /* 下次再试 */
      }
    };
    tick();
    const t = live ? setInterval(tick, 1200) : undefined;
    return () => {
      stop = true;
      if (t) clearInterval(t);
    };
  }, [runId, live]);
  return events;
}

function Collapsible({ title, children, tone, defaultOpen = false }: { title: React.ReactNode; children: React.ReactNode; tone?: string; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={cx("rounded-lg border", tone ?? "border-line bg-white")}>
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[12px]">
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {title}
      </button>
      {open && <div className="border-t border-inherit px-3 py-2">{children}</div>}
    </div>
  );
}

const pre = "whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed";

export function EventItem({ e }: { e: RunEvent }) {
  switch (e.type) {
    case "phase":
      return (
        <div className="flex items-center gap-2 pt-3 text-[11px] font-semibold uppercase tracking-wider text-muted">
          <span className="h-px flex-1 bg-line" />
          {e.text}
          <span className="h-px flex-1 bg-line" />
        </div>
      );
    case "text":
      return <div className="rounded-lg bg-stone-50 px-3 py-2"><Markdown text={String(e.text ?? "")} className="text-[13px]" /></div>;
    case "thinking":
      return (
        <Collapsible title={<span className="text-muted">思考</span>}>
          <div className={cx(pre, "text-muted")}>{e.text}</div>
        </Collapsible>
      );
    case "prompt":
      return (
        <Collapsible title={<span className="text-muted">发给 agent 的任务（{String(e.model ?? "")}）</span>}>
          <div className={pre}>{e.text}</div>
        </Collapsible>
      );
    case "tool_use": {
      const inp = e.input ?? {};
      const name = (e.name ?? "").replace(/^mcp__(wb|hw)__/, "");
      const target = inp.file_path ?? inp.pattern ?? inp.path ?? inp.names ?? inp.name ?? "";
      const icon = name === "build" ? <Hammer size={13} /> : <Wrench size={13} />;
      const hasBody = "old_string" in inp || "new_string" in inp || "content" in inp || "reason" in inp || "items" in inp;
      const head = (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="text-sky-700">{icon}</span>
          <span className="font-semibold">{name}</span>
          <span className="truncate font-mono text-muted">{String(target)}</span>
        </span>
      );
      if (!hasBody) return <div className="flex px-3 py-1 text-[12px]">{head}</div>;
      return (
        <Collapsible title={head}>
          {"old_string" in inp && <div className={cx(pre, "mb-1 rounded bg-red-50 p-2 text-red-800")}>{inp.old_string}</div>}
          {"new_string" in inp && <div className={cx(pre, "rounded bg-emerald-50 p-2 text-emerald-800")}>{inp.new_string}</div>}
          {"content" in inp && <div className={cx(pre, "rounded bg-stone-50 p-2")}>{inp.content}</div>}
          {"value" in inp && <div className={cx(pre, "mb-1")}>值：{inp.value}</div>}
          {"reason" in inp && <div className={cx(pre, "rounded bg-amber-50 p-2")}>理由：{inp.reason}</div>}
          {"items" in inp && <div className={cx(pre, "rounded bg-stone-50 p-2")}>{inp.summary}{"\n"}{inp.items}</div>}
        </Collapsible>
      );
    }
    case "tool_result":
      return (
        <div className="pl-5">
          <Collapsible
            tone={e.is_error ? "border-red-200 bg-red-50/50" : undefined}
            title={<span className={e.is_error ? "text-red-700" : "text-muted"}>{e.is_error ? "结果（出错）" : "结果"}</span>}
          >
            <div className={pre}>{e.text}</div>
          </Collapsible>
        </div>
      );
    case "build": {
      const passed = !!e.passed;
      return (
        <div className={cx("flex items-center gap-2 rounded-lg border px-3 py-2 text-[12px]", passed ? "border-emerald-200 bg-emerald-50/50" : "border-red-200 bg-red-50/50")}>
          <Hammer size={14} className={passed ? "text-emerald-600" : "text-red-600"} />
          <span className="font-semibold">{BUILD_KIND[String(e.kind)] ?? String(e.kind)}构建{passed ? "通过" : "失败"}</span>
          <span className="text-muted">
            {String(e.duration_s)}s · 错误 {String(e.errors)}
            {e.kind !== "baseline" && <> · 改动文件警告 {String(e.changed_warnings ?? 0)}</>}
            {Array.isArray(e.memory) && (e.memory as MemRegion[]).map((m) => ` · ${m.region} ${m.percent}%`).join("")}
          </span>
        </div>
      );
    }
    case "denied":
      return (
        <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[12px] text-amber-800">
          <ShieldAlert size={14} /> 已拦截 {e.name}：{String(e.reason ?? "")}
        </div>
      );
    case "result":
      return (
        <div className="text-[11px] text-muted">
          agent 结束：{String(e.num_turns)} 轮 · 估算 ${Number(e.cost_usd ?? 0).toFixed(3)} · {Math.round(Number(e.duration_ms ?? 0) / 1000)}s
          {e.is_error ? ` · ${String(e.subtype)}` : ""}
        </div>
      );
    case "status":
      return (
        <div className={cx("text-[12px]", e.status === "failed" ? "text-red-700" : e.status === "succeeded" ? "text-emerald-700" : "text-muted")}>
          ● {e.text}
          {e.trace ? <div className={cx(pre, "mt-1 text-[11px] text-muted")}>{String(e.trace)}</div> : null}
        </div>
      );
    case "confirm_request":
    case "confirm":
      if (e.type === "confirm_request") return null;
      return (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
          <Hand size={14} className="mt-0.5 shrink-0" />
          <div>
            <div className="font-semibold">请求人工确认：{String(e.target)} = {String(e.value)}</div>
            <div className="mt-0.5 whitespace-pre-wrap">{String(e.reason ?? "")}</div>
          </div>
        </div>
      );
    case "safe_state":
      return (
        <div className={cx("flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px]", e.is_error ? "border-red-200 bg-red-50 text-red-800" : "border-emerald-200 bg-emerald-50/60")}>
          <ShieldCheck size={14} className="mt-0.5 shrink-0" />
          <div className="whitespace-pre-wrap">{e.text}</div>
        </div>
      );
    case "report":
      return (
        <div className="flex items-center gap-2 rounded-lg border border-line bg-stone-50 px-3 py-2 text-[12px]">
          <FileCheck2 size={14} />
          <span className="font-semibold">测试报告：{VERDICT[String(e.verdict)] ?? String(e.verdict)}</span>
          <span className="truncate text-muted">{e.text}</span>
        </div>
      );
    default:
      return <div className="px-1 text-[12px] text-muted">{e.text}</div>;
  }
}

export function RunLog({ run }: { run: AgentRun }) {
  const events = useRunEvents(run.id, isLive(run));
  const bottom = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => {
    if (follow && isLive(run)) bottom.current?.scrollIntoView({ block: "end" });
  }, [events.length, follow, run]);
  return (
    <div className="h-full overflow-y-auto" onWheel={(ev) => ev.deltaY < 0 && setFollow(false)}>
      <div className="mx-auto max-w-4xl space-y-1.5 px-5 py-4">
        {events.map((e) => (
          <EventItem key={e.seq} e={e} />
        ))}
        {isLive(run) && (
          <div className="flex items-center gap-2 py-2 text-[12px] text-muted">
            <Loader2 size={14} className="animate-spin" /> {run.phase || "等待开始"}…
            {!follow && (
              <button className="ml-2 text-accent" onClick={() => setFollow(true)}>
                跟随最新
              </button>
            )}
          </div>
        )}
        <div ref={bottom} />
      </div>
    </div>
  );
}

