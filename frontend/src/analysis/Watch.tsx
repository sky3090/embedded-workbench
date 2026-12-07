import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Circle, Download, Pause, Play, Plus, Search, Square, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, dlUrl, type Project, type WatchStatus } from "../api";
import { Button, Card, ErrorNote, Input, Select, cx } from "../components/ui";
import { withConfirm } from "../lib/confirm";
import LiveChart, { type ChartSeries } from "./LiveChart";
import { StreamBuf, fmtBytes, fmtValue } from "./watchBuffer";

// 8 色分类调色板（dataviz 参考调色板，相邻对已校验）；按变量加入的顺序固定分配
export const COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];

interface Draft {
  vars: string[];
  interval_ms: number;
  jscope_channel: number;
  jscope_format: string;
  jscope_names: string;
}
const DEFAULT: Draft = { vars: [], interval_ms: 50, jscope_channel: -1, jscope_format: "", jscope_names: "" };
const loadDraft = (pid: number): Draft => {
  try {
    return { ...DEFAULT, ...JSON.parse(localStorage.getItem(`wb.watch.${pid}`) || "{}") };
  } catch {
    return DEFAULT;
  }
};

// 缓冲放在模块里：切换页签 / 页面再回来，曲线还在
const BUFS = new Map<number, Record<string, StreamBuf>>();
const bufsOf = (pid: number) => {
  if (!BUFS.has(pid)) BUFS.set(pid, { mem: new StreamBuf(), jscope: new StreamBuf() });
  return BUFS.get(pid)!;
};

function SymbolPicker({ pid, onAdd }: { pid: number; onAdd: (path: string) => void }) {
  const [q, setQ] = useState("");
  const [dq, setDq] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setDq(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const { data, error, isFetching } = useQuery({ queryKey: ["hwsyms", pid, dq], queryFn: () => api.hwSymbols(pid, dq), enabled: dq.length >= 2, retry: false });
  const members = useQuery({ queryKey: ["expand", pid, open], queryFn: () => api.anExpand(pid, open!), enabled: !!open, retry: false });
  return (
    <div>
      <div className="relative">
        <Search size={14} className="absolute left-2.5 top-2.5 text-muted" />
        <Input
          className="h-9 pl-8 font-mono text-[12px]"
          placeholder="搜变量名，或直接输入路径回车"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && q.trim()) {
              onAdd(q.trim());
              setQ("");
            }
          }}
        />
      </div>
      <ErrorNote error={error} />
      {dq.length >= 2 && data && (
        <div className="mt-1 max-h-[260px] overflow-y-auto rounded-lg border border-line">
          {data.length === 0 && <div className="px-3 py-2 text-[12px] text-muted">{isFetching ? "搜索中…" : "没找到"}</div>}
          {data.map((s) => (
            <div key={s.name} className="border-b border-line/60 last:border-0">
              <div className="flex items-center gap-1 px-2 py-1 hover:bg-stone-50">
                <button className="min-w-0 flex-1 text-left" onClick={() => setOpen(open === s.name ? null : s.name)} title="展开看成员">
                  <div className="truncate font-mono text-[12px]">{s.name}</div>
                  <div className="truncate text-[10.5px] text-muted">{s.type} · {s.size} B{s.file ? ` · ${s.file}` : ""}</div>
                </button>
                <button className="rounded p-1 text-muted hover:bg-accent-soft hover:text-accent" title="加入监视（结构体/数组会整个展开）" onClick={() => onAdd(s.name)}>
                  <Plus size={14} />
                </button>
              </div>
              {open === s.name && (
                <div className="bg-stone-50/70 px-2 pb-1">
                  {members.isLoading && <div className="py-1 text-[11px] text-muted">读取成员…</div>}
                  <ErrorNote error={members.error} />
                  {members.data?.map((m) => (
                    <div key={m.path} className="flex items-center gap-1 py-0.5 pl-2 text-[11.5px]">
                      <span className="min-w-0 flex-1 truncate font-mono" title={`${m.path} · ${m.type} · ${m.addr}`}>{m.path.slice(s.name.length) || m.path}</span>
                      <span className="shrink-0 text-[10.5px] text-muted">{m.type}</span>
                      <button className="rounded p-0.5 text-muted hover:text-accent" onClick={() => onAdd(m.path)}><Plus size={13} /></button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function WriteBox({ pid, path }: { pid: number; path: string }) {
  const [v, setV] = useState("");
  const [msg, setMsg] = useState("");
  const go = async () => {
    setMsg("");
    try {
      const r = await withConfirm((confirm) => api.watchWrite(pid, path, v, confirm));
      if (r) setMsg(`读回 ${String(r.value)}`);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <span className="flex items-center gap-1">
      <input
        className="h-6 w-20 rounded border border-line px-1.5 font-mono text-[11px] outline-none focus:border-accent"
        placeholder="写入值"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && v.trim() && go()}
      />
      {msg && <span className="max-w-[160px] truncate text-[10.5px] text-muted" title={msg}>{msg}</span>}
    </span>
  );
}

export default function Watch({ project }: { project: Project }) {
  const pid = project.id;
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Draft>(() => loadDraft(pid));
  useEffect(() => setDraft(loadDraft(pid)), [pid]);
  useEffect(() => localStorage.setItem(`wb.watch.${pid}`, JSON.stringify(draft)), [pid, draft]);
  const { data: st } = useQuery({ queryKey: ["watch", pid], queryFn: () => api.watchStatus(pid), refetchInterval: 1000 });
  const running = !!st && st.state !== "stopped";
  const bufs = bufsOf(pid);
  const adopted = useRef(false);
  useEffect(() => {
    // 打开页面时已经在监视（别的标签页或 agent 启动的）：左边的配置跟随正在运行的
    if (adopted.current || st === undefined) return;
    adopted.current = true;
    if (st) setDraft((d) => ({ ...d, vars: st.vars, interval_ms: st.interval_ms, jscope_channel: st.jscope?.channel ?? -1, jscope_names: st.jscope ? st.jscope.names.join(",") : d.jscope_names }));
  }, [st]);

  const [chans, setChans] = useState<{ index: number; name: string }[] | null>(null);
  const [chanErr, setChanErr] = useState<unknown>(null);
  const loadChans = () => {
    setChanErr(null);
    api.termRttChannels(pid).then(setChans, setChanErr);
  };

  // ---------------- 拉数据
  const seqs = useRef({ mem: 0, jscope: 0 });
  const startedAt = useRef("");
  useEffect(() => {
    if (!st || st.started_at === startedAt.current) return;
    // 新的监视会话：时间从 0 重新开始，清空旧曲线
    startedAt.current = st.started_at;
    seqs.current = { mem: 0, jscope: 0 };
    bufs.mem = new StreamBuf();
    bufs.jscope = new StreamBuf();
  }, [st, bufs]);
  const [pullErr, setPullErr] = useState("");
  useEffect(() => {
    if (!running) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api.watchData(pid, seqs.current);
        if (!alive) return;
        for (const [k, ch] of Object.entries(r.streams)) {
          if (!bufs[k]) bufs[k] = new StreamBuf();
          bufs[k].append(ch);
          seqs.current[k as "mem" | "jscope"] = ch.seq;
        }
        setPullErr(r.state === "error" ? r.error : "");
      } catch (e) {
        if (alive) setPullErr(e instanceof Error ? e.message : String(e));
      }
      if (alive) timer = setTimeout(tick, 200);
    };
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [running, pid, bufs, st?.started_at]);

  // ---------------- 系列
  const leafInfo = useMemo(() => new Map((st?.leaves ?? []).map((l) => [l.path, l])), [st?.leaves]);
  const allSeries: ChartSeries[] = useMemo(() => {
    if (!st) return [];
    const out: ChartSeries[] = [];
    (st.streams.mem?.names ?? []).forEach((n, i) => out.push({ id: `mem:${i}`, stream: "mem", col: i, label: n, color: COLORS[out.length % COLORS.length] }));
    (st.streams.jscope?.names ?? []).forEach((n, i) => out.push({ id: `jscope:${i}`, stream: "jscope", col: i, label: `${n}（J-Scope）`, color: COLORS[out.length % COLORS.length] }));
    return out;
  }, [st]);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const seriesKey = allSeries.map((s) => s.id + s.label).join("|");
  useEffect(() => {
    // 默认最多显示前 6 条，其余在表里勾选
    setHidden(new Set(allSeries.slice(6).map((s) => s.id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seriesKey]);
  const shown = useMemo(() => allSeries.filter((s) => !hidden.has(s.id)), [allSeries, hidden]);

  const [win, setWin] = useState(10);
  const [split, setSplit] = useState(true);
  const [frozen, setFrozen] = useState<number | null>(null);
  const [hexRows, setHexRows] = useState<Set<string>>(new Set());
  const fmt = (s: ChartSeries, v: number) => fmtValue(v, { hex: hexRows.has(s.id), enumMap: s.stream === "mem" ? leafInfo.get(s.label)?.enum : null });

  // ---------------- 统计（可见时间窗）
  const [stats, setStats] = useState<Record<string, ReturnType<StreamBuf["stats"]>>>({});
  useEffect(() => {
    const t = setInterval(() => {
      const out: typeof stats = {};
      let tEnd = 0;
      for (const b of Object.values(bufs)) if (b.length) tEnd = Math.max(tEnd, b.tEnd);
      if (frozen !== null) tEnd = frozen;
      const t0 = win > 0 ? tEnd - win : -Infinity;
      for (const s of allSeries) if (bufs[s.stream]) out[s.id] = bufs[s.stream].stats(s.col, t0, tEnd);
      setStats(out);
    }, 400);
    return () => clearInterval(t);
  }, [allSeries, bufs, win, frozen]);

  // ---------------- 操作
  const start = useMutation({
    mutationFn: () =>
      api.watchStart(pid, {
        vars: draft.vars,
        interval_ms: draft.interval_ms,
        jscope_channel: draft.jscope_channel,
        jscope_format: draft.jscope_format,
        jscope_names: draft.jscope_names.split(/[,，\s]+/).filter(Boolean),
      }),
    onSuccess: (s: WatchStatus) => {
      setFrozen(null);
      qc.setQueryData(["watch", pid], s);
    },
  });
  const stop = useMutation({ mutationFn: () => api.watchStop(pid), onSuccess: () => qc.invalidateQueries({ queryKey: ["watch", pid] }) });
  const [label, setLabel] = useState("");
  const record = useMutation({
    mutationFn: (on: boolean) => api.watchRecord(pid, on, label),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["watch", pid] });
      qc.invalidateQueries({ queryKey: ["watchlogs"] });
    },
  });
  const logs = useQuery({ queryKey: ["watchlogs"], queryFn: api.watchLogs, refetchInterval: st?.recording.length ? 2000 : false });
  const addVar = (p: string) => setDraft((d) => (d.vars.includes(p) ? d : { ...d, vars: [...d.vars, p] }));
  const changed =
    !!st &&
    (JSON.stringify(st.vars) !== JSON.stringify(draft.vars) ||
      st.interval_ms !== draft.interval_ms ||
      (st.jscope?.channel ?? -1) !== draft.jscope_channel);

  const exportCsv = () => {
    let tEnd = 0;
    for (const b of Object.values(bufs)) if (b.length) tEnd = Math.max(tEnd, b.tEnd);
    if (frozen !== null) tEnd = frozen;
    const t0 = win > 0 ? tEnd - win : -Infinity;
    for (const [k, b] of Object.entries(bufs)) {
      if (!b.length) continue;
      const i0 = b.lowerBound(t0), i1 = b.lowerBound(tEnd + 1e-9);
      let s = "t_s," + b.names.join(",") + "\n";
      for (let i = i0; i < i1; i++) s += b.t.a[i].toFixed(6) + "," + b.cols.map((c) => (isFinite(c.a[i]) ? c.a[i] : "")).join(",") + "\n";
      const url = URL.createObjectURL(new Blob([s], { type: "text/csv" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `watch-${k}-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    }
  };

  return (
    <div className="flex gap-5">
      {/* 左：配置 */}
      <div className="w-[300px] shrink-0 space-y-4">
        <Card className="p-4">
          <div className="mb-2 text-[13px] font-semibold">变量</div>
          <SymbolPicker pid={pid} onAdd={addVar} />
          <div className="mt-2 space-y-1">
            {draft.vars.length === 0 && <div className="text-[11.5px] text-muted">还没选变量。结构体、数组加进来会展开成成员（最多 256 个）。</div>}
            {draft.vars.map((v) => (
              <div key={v} className="flex items-center gap-1 rounded-md bg-stone-50 px-2 py-1">
                <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={v}>{v}</span>
                <button className="text-muted hover:text-red-600" onClick={() => setDraft({ ...draft, vars: draft.vars.filter((x) => x !== v) })}><X size={13} /></button>
              </div>
            ))}
          </div>
          <label className="mt-3 block text-[11.5px] text-muted">
            采样间隔
            <Select className="h-9 py-1 text-[12.5px]" value={draft.interval_ms} onChange={(e) => setDraft({ ...draft, interval_ms: Number(e.target.value) })}>
              {[5, 10, 20, 50, 100, 200, 500, 1000].map((v) => <option key={v} value={v}>{v} ms（{1000 / v} Hz）</option>)}
            </Select>
          </label>
          <div className="mt-1 text-[11px] leading-relaxed text-muted">J-Link 每次读内存是一次 USB 往返（约 1 ms）；地址相近的变量会合并成一次读。高速数据请用下面的 J-Scope。</div>
        </Card>

        <Card className="p-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[13px] font-semibold">J-Scope（RTT 高速流）</span>
            <button className="text-[11.5px] text-accent hover:underline" onClick={loadChans}>读取通道</button>
          </div>
          <ErrorNote error={chanErr} />
          <Select className="h-9 py-1 text-[12.5px]" value={draft.jscope_channel} onChange={(e) => setDraft({ ...draft, jscope_channel: Number(e.target.value) })}>
            <option value={-1}>不接</option>
            {(chans ?? [{ index: 1, name: "（先读取通道）" }]).map((c) => <option key={c.index} value={c.index}>通道 {c.index} · {c.name}</option>)}
            {draft.jscope_channel >= 0 && !(chans ?? []).some((c) => c.index === draft.jscope_channel) && draft.jscope_channel !== 1 && <option value={draft.jscope_channel}>通道 {draft.jscope_channel}</option>}
          </Select>
          {draft.jscope_channel >= 0 && (
            <>
              <label className="mt-2 block text-[11.5px] text-muted">
                各列名字（逗号分隔，时间戳 t4 不算）
                <Input className="h-9 font-mono text-[12px]" placeholder="err,iq,ia,ib,theta,ref" value={draft.jscope_names} onChange={(e) => setDraft({ ...draft, jscope_names: e.target.value })} />
              </label>
              <label className="mt-2 block text-[11.5px] text-muted">
                格式（空 = 用通道名）
                <Input className="h-9 font-mono text-[12px]" placeholder="t4i2i2i2i2i2i2" value={draft.jscope_format} onChange={(e) => setDraft({ ...draft, jscope_format: e.target.value })} />
              </label>
              <div className="mt-1 text-[11px] leading-relaxed text-muted">J-Scope 通道的名字形如 JScope_t4f4f4（在固件的 SEGGER RTT 配置里定义）。终端页同时打开这个通道也没关系（数据会分发给两边），但 J-Scope 软件本身不能同时连。</div>
            </>
          )}
        </Card>

        <div className="flex gap-2">
          <Button variant="primary" className="flex-1" disabled={start.isPending || (!draft.vars.length && draft.jscope_channel < 0)} onClick={() => start.mutate()}>
            <Play size={14} /> {running ? (changed ? "应用并重新开始" : "重新开始") : "开始监视"}
          </Button>
          {running && <Button variant="danger" onClick={() => stop.mutate()}><Square size={13} /> 停止</Button>}
        </div>
        <ErrorNote error={start.error} />

        {running && st && (
          <Card className="p-4 text-[12px]">
            <div className="flex items-center gap-2">
              <span className={cx("h-2 w-2 rounded-full", st.state === "running" ? "bg-emerald-500" : "bg-red-500")} />
              <span className="font-medium">{st.state === "running" ? "监视中" : "出错，每秒重试"}</span>
              <span className="ml-auto font-mono text-muted">{st.elapsed_s.toFixed(0)} s</span>
            </div>
            {(st.error || pullErr) && <div className="mt-1 break-all text-red-600">{st.error || pullErr}</div>}
            <div className="mt-1.5 grid grid-cols-2 gap-x-2 gap-y-0.5 text-muted">
              <span>实际采样</span><span className="font-mono text-ink">{st.rate_hz} Hz</span>
              <span>每次读耗时</span><span className="font-mono text-ink">{st.read_ms} ms</span>
              <span>变量</span><span className="font-mono text-ink">{st.leaves.length}</span>
              {st.jscope && (<><span>J-Scope 点数</span><span className="font-mono text-ink">{st.streams.jscope?.seq ?? 0}</span></>)}
              {!!st.jscope?.resync && (<><span>时间戳重新对齐</span><span className="font-mono text-amber-700" title="目标时间戳和主机时间偏差超过 1 s：时间戳单位可能不是 us，或者目标复位 / 丢帧严重">{st.jscope.resync} 次</span></>)}
            </div>
            {Object.keys(st.var_errors).length > 0 && (
              <div className="mt-1.5 text-[11px] text-amber-800">{Object.entries(st.var_errors).slice(0, 3).map(([k, v]) => <div key={k} className="truncate" title={v}>{k}：{v}</div>)}</div>
            )}
            <div className="mt-3 border-t border-line pt-3">
              {st.recording.length ? (
                <>
                  <div className="flex items-center gap-1.5 text-red-600"><Circle size={10} className="fill-red-600" /> 正在记录</div>
                  {st.recording.map((f) => <div key={f} className="truncate font-mono text-[11px] text-muted" title={f}>{f}</div>)}
                  <Button size="sm" className="mt-2 w-full" onClick={() => record.mutate(false)}>停止记录</Button>
                </>
              ) : (
                <div className="flex gap-1.5">
                  <Input className="h-8 text-[12px]" placeholder="记录标签（可选）" value={label} onChange={(e) => setLabel(e.target.value)} />
                  <Button size="sm" className="shrink-0 whitespace-nowrap" onClick={() => record.mutate(true)}><Circle size={10} className="fill-red-500 text-red-500" /> 记录</Button>
                </div>
              )}
              <div className="mt-1 text-[11px] text-muted">记录写到后端 CSV，完整保留每个采样点（页面显示会抽样）。</div>
            </div>
          </Card>
        )}

        {(logs.data?.length ?? 0) > 0 && (
          <Card className="p-4">
            <div className="mb-1 text-[13px] font-semibold">记录文件</div>
            <div className="max-h-[220px] space-y-0.5 overflow-y-auto">
              {logs.data!.map((f) => (
                <div key={f.name} className="group flex items-center gap-1 text-[11.5px]">
                  <a className="min-w-0 flex-1 truncate font-mono hover:text-accent" href={dlUrl(`/api/analysis/watch-logs/${encodeURIComponent(f.name)}`)} title={f.name}>{f.name.replace(/^watch_/, "")}</a>
                  <span className="shrink-0 text-muted">{fmtBytes(f.size)}</span>
                  {!f.active && (
                    <button className="text-muted opacity-0 hover:text-red-600 group-hover:opacity-100" onClick={() => confirm(`删除 ${f.name}？`) && api.watchDeleteLog(f.name).then(() => qc.invalidateQueries({ queryKey: ["watchlogs"] }))}>
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </Card>
        )}
      </div>

      {/* 右：曲线 + 数值表 */}
      <div className="min-w-0 flex-1 space-y-4">
        <Card className="p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-[12px]">
            <span className="text-[13px] font-semibold">曲线</span>
            <div className="ml-auto flex items-center gap-1 rounded-lg border border-line p-0.5">
              {[2, 5, 10, 30, 60, 0].map((w) => (
                <button key={w} className={cx("rounded-md px-2 py-1", win === w ? "bg-accent-soft font-medium text-accent" : "text-muted hover:text-ink")} onClick={() => setWin(w)}>
                  {w ? `${w} s` : "全部"}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1 rounded-lg border border-line p-0.5">
              <button className={cx("rounded-md px-2 py-1", split ? "bg-accent-soft font-medium text-accent" : "text-muted")} onClick={() => setSplit(true)}>分开</button>
              <button className={cx("rounded-md px-2 py-1", !split ? "bg-accent-soft font-medium text-accent" : "text-muted")} onClick={() => setSplit(false)}>叠加</button>
            </div>
            <Button size="sm" onClick={() => setFrozen(frozen === null ? Math.max(0, ...Object.values(bufs).map((b) => (b.length ? b.tEnd : 0))) : null)}>
              {frozen === null ? <><Pause size={13} /> 暂停画面</> : <><Play size={13} /> 继续</>}
            </Button>
            <Button size="sm" onClick={exportCsv}><Download size={13} /> 导出可见段</Button>
          </div>
          {shown.length === 0 ? (
            <div className="flex h-[240px] items-center justify-center rounded-lg border border-dashed border-line text-[12.5px] text-muted">
              {running ? "在下面的表里勾选要画的变量" : "左边选好变量，点「开始监视」"}
            </div>
          ) : (
            <LiveChart bufs={bufs} series={shown} windowS={win} split={split} frozenEnd={frozen} fmt={fmt} />
          )}
          {!split && shown.length > 1 && <div className="mt-1 text-[11px] text-muted">叠加模式共用一个纵轴：单位或量级不同的变量请用「分开」。</div>}
        </Card>

        {allSeries.length > 0 && (
          <Card className="overflow-hidden">
            <div className="max-h-[520px] overflow-y-auto">
              <table className="w-full text-[12px]">
                <thead className="sticky top-0 z-[1] bg-stone-50 text-left text-[11px] text-muted">
                  <tr>
                    <th className="px-3 py-1.5 font-medium">变量</th>
                    <th className="px-2 font-medium">最新</th>
                    <th className="px-2 font-medium">最小</th>
                    <th className="px-2 font-medium">最大</th>
                    <th className="px-2 font-medium">平均</th>
                    <th className="px-2 font-medium">σ</th>
                    <th className="px-2 font-medium">点数</th>
                    <th className="px-2 font-medium">写入</th>
                  </tr>
                </thead>
                <tbody>
                  {allSeries.map((s) => {
                    const x = stats[s.id];
                    const leaf = s.stream === "mem" ? leafInfo.get(s.label) : undefined;
                    const isInt = !!leaf && !/float|double/.test(leaf.type);
                    return (
                      <tr key={s.id} className={cx("border-t border-line font-mono", hidden.has(s.id) && "text-muted")}>
                        <td className="px-3 py-1 font-sans">
                          <label className="flex cursor-pointer items-center gap-1.5">
                            <input type="checkbox" className="accent-accent" checked={!hidden.has(s.id)} onChange={() => { const h = new Set(hidden); h.has(s.id) ? h.delete(s.id) : h.add(s.id); setHidden(h); }} />
                            <span className="inline-block h-0.5 w-4 shrink-0" style={{ background: hidden.has(s.id) ? "#d6d3d1" : s.color }} />
                            <span className="truncate font-mono" title={leaf ? `${leaf.type} @ ${leaf.addr}` : s.label}>{s.label}</span>
                            {leaf && <span className="shrink-0 text-[10.5px] text-muted">{leaf.type}</span>}
                            {isInt && (
                              <button className={cx("ml-1 shrink-0 rounded px-1 text-[10px]", hexRows.has(s.id) ? "bg-stone-200 text-ink" : "text-muted hover:bg-stone-100")} onClick={(e) => { e.preventDefault(); const h = new Set(hexRows); h.has(s.id) ? h.delete(s.id) : h.add(s.id); setHexRows(h); }}>
                                hex
                              </button>
                            )}
                          </label>
                        </td>
                        <td className="px-2">{x ? fmt(s, x.last) : "—"}</td>
                        <td className="px-2">{x ? fmt(s, x.min) : "—"}</td>
                        <td className="px-2">{x ? fmt(s, x.max) : "—"}</td>
                        <td className="px-2">{x ? fmtValue(x.mean) : "—"}</td>
                        <td className="px-2">{x ? fmtValue(x.std) : "—"}</td>
                        <td className="px-2 text-muted">{x?.n ?? 0}</td>
                        <td className="px-2 py-0.5">{leaf ? <WriteBox pid={pid} path={s.label} /> : null}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="border-t border-line px-3 py-1.5 text-[11px] text-muted">
              统计范围是曲线当前显示的时间窗（{win ? `最近 ${win} s` : "全部"}）。写入不受「agent 可写」白名单限制，但「功率级相关变量」会先弹确认。
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
