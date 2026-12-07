import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, FileUp, Loader2, Pause, Play, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type ReplaySummary } from "../api";
import { Button, Card, Empty, ErrorNote, Input, Select, cx } from "../components/ui";
import { LinePlot, SERIES, fmt } from "../kb/plot";
import { withConfirm } from "../lib/confirm";

const hex = (v: number) => "0x" + v.toString(16).toUpperCase().padStart(3, "0");
const NMT_NAMES: Record<number, string> = { 0: "Boot-up", 4: "Stopped", 5: "Operational", 127: "Pre-op" };

function SignalPlot({ fid, sigKey, cursor, duration, color }: { fid: string; sigKey: string; cursor: number; duration: number; color: string }) {
  const { data, error } = useQuery({ queryKey: ["series", fid, sigKey], queryFn: () => api.replaySeries(fid, sigKey) });
  if (error) return <ErrorNote error={error} />;
  if (!data) return <div className="h-[170px] text-[12px] text-muted">加载中…</div>;
  return (
    <LinePlot
      title={`${data.name}${data.total > data.t.length ? `（${data.total} 点，已按时间抽稀到 ${data.t.length}）` : `（${data.total} 点）`}`}
      series={[{ key: sigKey, label: data.name, color, xs: data.t, ys: data.v }]}
      height={170}
      xDomain={[0, Math.max(duration, 1e-3)]}
      xLabel="s"
      cursorX={cursor}
      yFmt={(v) => (sigKey.startsWith("hb:") ? NMT_NAMES[v] ?? fmt(v) : fmt(v))}
    />
  );
}

function PlayPanel({ s }: { s: ReplaySummary }) {
  const qc = useQueryClient();
  const { data: can } = useQuery({ queryKey: ["can"], queryFn: api.canStatus, refetchInterval: 2000 });
  const { data: st } = useQuery({ queryKey: ["play"], queryFn: api.replayStatus, refetchInterval: (q) => (q.state.data?.running ? 300 : 2000) });
  const [f, setF] = useState({ speed: 1, t0: "0", t1: s.duration.toFixed(3), ids: "", include_tx: false, loop: false });
  const [err, setErr] = useState<unknown>(null);
  const mine = st?.fid === s.fid;
  const start = async () => {
    setErr(null);
    try {
      await withConfirm((confirm) => api.replayPlay(s.fid, { ...f, t0: Number(f.t0) || 0, t1: Number(f.t1) || s.duration, confirm }));
      qc.invalidateQueries({ queryKey: ["play"] });
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <Card className="p-4">
      <div className="mb-2 text-[13px] font-semibold">回放到总线</div>
      {!can?.open ? (
        <div className="text-[12px] text-muted">
          先到 <Link className="text-accent hover:underline" to="/can">CAN 分析</Link> 打开总线（真实设备或虚拟总线），再回放。
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-2 text-[12px]">
            <label className="w-24">倍速<Select value={f.speed} onChange={(e) => setF({ ...f, speed: Number(e.target.value) })}>{[0.1, 0.25, 0.5, 1, 2, 5, 10, 50].map((v) => <option key={v} value={v}>{v}×</option>)}</Select></label>
            <label className="w-24">开始（s）<Input value={f.t0} onChange={(e) => setF({ ...f, t0: e.target.value })} /></label>
            <label className="w-24">结束（s）<Input value={f.t1} onChange={(e) => setF({ ...f, t1: e.target.value })} /></label>
            <label className="w-44">只回放这些 ID<Input className="font-mono" placeholder="701,181（空=全部）" value={f.ids} onChange={(e) => setF({ ...f, ids: e.target.value })} /></label>
            <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={f.include_tx} onChange={(e) => setF({ ...f, include_tx: e.target.checked })} />含发送方向</label>
            <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={f.loop} onChange={(e) => setF({ ...f, loop: e.target.checked })} />循环</label>
            {st?.running && mine ? (
              <>
                <Button onClick={() => api.replayPause(!st.paused).then(() => qc.invalidateQueries({ queryKey: ["play"] }))}>{st.paused ? <Play size={14} /> : <Pause size={14} />}{st.paused ? "继续" : "暂停"}</Button>
                <Button variant="danger" onClick={() => api.replayStop().then(() => qc.invalidateQueries({ queryKey: ["play"] }))}><Square size={13} /> 停止</Button>
              </>
            ) : (
              <Button variant="primary" disabled={!!st?.running} onClick={start}><Play size={14} /> 开始回放</Button>
            )}
          </div>
          <div className="mt-2 text-[11px] text-muted">默认只回放「收」方向的报文（模拟其他节点）。勾选「含发送方向」会把当时主站发出的命令也重放一遍，可能让电机动作，会先确认。</div>
          {st && st.fid && (
            <div className="mt-3">
              <div className="flex justify-between text-[12px]">
                <span>{st.running ? (st.paused ? "已暂停" : "回放中") : "已结束"} · {st.name} · {st.speed}×{st.loops ? ` · 已循环 ${st.loops} 次` : ""}</span>
                <span className="font-mono">{st.sent} / {st.total} 帧 · t = {fmt(st.t ?? 0, 3)} s</span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-stone-100"><div className="h-full bg-accent transition-all" style={{ width: `${((st.sent ?? 0) / Math.max(1, st.total ?? 1)) * 100}%` }} /></div>
              {st.error && <div className="mt-1 text-[12px] text-red-600">{st.error}</div>}
            </div>
          )}
        </>
      )}
      <ErrorNote error={err} />
    </Card>
  );
}

function Analysis({ s }: { s: ReplaySummary }) {
  const [cursor, setCursor] = useState(0);
  const [idf, setIdf] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const { data: sigs = [] } = useQuery({ queryKey: ["signals", s.fid], queryFn: () => api.replaySignals(s.fid) });
  useEffect(() => {
    // 默认挑一个最有用的：状态字 > 位置 > 第一个
    if (!picked.length && sigs.length) {
      const pref = sigs.find((x) => /Statusword/i.test(x.name)) ?? sigs.find((x) => /Position/i.test(x.name)) ?? sigs[0];
      setPicked([pref.key]);
    }
  }, [sigs, picked.length]);
  const { data: fr, isFetching } = useQuery({
    queryKey: ["rframes", s.fid, cursor, idf],
    queryFn: () => api.replayFrames(s.fid, cursor, idf),
    placeholderData: (prev) => prev,
  });

  return (
    <div className="space-y-4">
      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[12.5px]">
          <span className="text-[15px] font-semibold">{s.name}</span>
          <span>时长 <b>{fmt(s.duration, 4)} s</b></span>
          <span><b>{s.frames}</b> 帧{s.truncated && <span className="text-amber-700">（超过上限已截断）</span>}</span>
          <span className="text-muted">FD {s.fd_frames} · 发送方向 {s.tx_frames} · {s.ids.length} 个 ID</span>
          <span className="text-muted">EDS：{s.eds || "无（只做基本解码）"}</span>
        </div>
        {s.risky.length > 0 && (
          <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" /> 包含会让电机动作的报文：{s.risky.join("；")}
          </div>
        )}
        <div className="mt-3">
          <LinePlot
            title="总线负载（按估算的位时间）"
            series={[{ key: "load", label: "负载 %", color: SERIES[0], xs: s.timeline.t, ys: s.timeline.load }]}
            height={140}
            xDomain={[0, Math.max(s.duration, 1e-3)]}
            xLabel="s"
            yLabel="%"
            cursorX={cursor}
          />
          <input type="range" className="mt-1 w-full accent-accent" min={0} max={s.duration} step={s.duration / 2000 || 0.001} value={cursor} onChange={(e) => setCursor(Number(e.target.value))} />
          <div className="flex justify-between text-[11px] text-muted"><span>拖动选时间点：下面的报文和信号曲线上的红线跟着走</span><span className="font-mono">t = {fmt(cursor, 4)} s</span></div>
        </div>
      </Card>

      <Card className="p-4">
        <div className="mb-2 flex items-center justify-between">
          <div className="text-[13px] font-semibold">信号曲线</div>
          <span className="text-[11px] text-muted">从 PDO 字段、SDO 读应答、心跳、EMCY 里提取；每个信号单独一张图（单位不同，不共用纵轴）</span>
        </div>
        {sigs.length === 0 ? (
          <div className="text-[12px] text-muted">没有可画的数值信号（需要 PDO 或 SDO 读应答；有 EDS 时能解出字段）</div>
        ) : (
          <>
            <div className="mb-3 flex flex-wrap gap-1.5">
              {sigs.map((x) => (
                <button
                  key={x.key}
                  onClick={() => setPicked((p) => (p.includes(x.key) ? p.filter((k) => k !== x.key) : [...p, x.key].slice(-3)))}
                  className={cx("rounded-md border px-2 py-1 text-[11.5px]", picked.includes(x.key) ? "border-accent bg-accent-soft font-medium" : "border-line text-muted hover:border-stone-300")}
                  title={`${x.count} 点，范围 ${x.min} ~ ${x.max}`}
                >
                  {x.name}
                </button>
              ))}
            </div>
            <div className="space-y-3">
              {picked.map((k, i) => (
                <SignalPlot key={k} fid={s.fid} sigKey={k} cursor={cursor} duration={s.duration} color={SERIES[i % SERIES.length]} />
              ))}
            </div>
          </>
        )}
      </Card>

      <Card className="overflow-hidden">
        <div className="flex items-center gap-2 border-b border-line px-4 py-2 text-[12px]">
          <span className="text-[13px] font-semibold">t = {fmt(cursor, 4)} s 附近的报文</span>
          <div className="ml-auto w-56"><Input className="h-8 font-mono" placeholder="只看 ID：581,701" value={idf} onChange={(e) => setIdf(e.target.value)} /></div>
          {isFetching && <Loader2 size={14} className="animate-spin text-muted" />}
        </div>
        <div className="max-h-[420px] overflow-y-auto">
          <table className="w-full font-mono text-[11.5px]">
            <thead className="sticky top-0 bg-stone-50 text-left font-sans text-[11px] text-muted">
              <tr><th className="px-3 py-1.5 font-medium">时间(s)</th><th className="px-1 font-medium">方向</th><th className="px-1 font-medium">ID</th><th className="px-1 font-medium">数据</th><th className="px-1 font-medium">类型</th><th className="px-1 font-medium">解码</th></tr>
            </thead>
            <tbody>
              {fr?.frames.map((f) => (
                <tr key={f.i} className={cx("border-t border-line/60", f.i === fr.cursor_index && "border-t-2 border-t-accent", f.dir === "tx" && "bg-sky-50/40")}>
                  <td className="px-3 py-0.5 text-muted">{f.t.toFixed(4)}</td>
                  <td className={cx("px-1", f.dir === "tx" ? "text-sky-700" : "text-muted")}>{f.dir === "tx" ? "发" : "收"}</td>
                  <td className="px-1">{hex(f.id)}{f.fd && <span className="ml-1 font-sans text-[9px] text-violet-600">FD</span>}</td>
                  <td className="whitespace-nowrap px-1">{f.data}</td>
                  <td className="whitespace-nowrap px-1 font-sans">{f.dec.kind}</td>
                  <td className="px-1 font-sans text-stone-700">{f.dec.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="border-b border-line px-4 py-2 text-[13px] font-semibold">按 ID 统计</div>
        <table className="w-full text-[12px]">
          <thead className="bg-stone-50 text-left text-[11px] text-muted">
            <tr><th className="px-4 py-1.5 font-medium">ID</th><th className="px-2 font-medium">方向</th><th className="px-2 font-medium">类型</th><th className="px-2 font-medium">次数</th><th className="px-2 font-medium">平均周期</th><th className="px-2 font-medium">抖动（σ）</th><th className="px-2 font-medium">最小 / 最大间隔</th><th className="px-2 font-medium">出现区间</th></tr>
          </thead>
          <tbody>
            {s.ids.map((r) => (
              <tr key={`${r.id}-${r.dir}`} className="cursor-pointer border-t border-line font-mono hover:bg-stone-50" onClick={() => setIdf(r.id.toString(16))}>
                <td className="px-4 py-1">{hex(r.id)}</td>
                <td className={cx("px-2", r.dir === "tx" ? "text-sky-700" : "text-muted")}>{r.dir === "tx" ? "发" : "收"}</td>
                <td className="px-2 font-sans">{r.kind}{r.node ? ` · 节点${r.node}` : ""}</td>
                <td className="px-2">{r.count}</td>
                <td className="px-2">{r.period_ms === null ? "—" : `${fmt(r.period_ms, 4)} ms`}</td>
                <td className={cx("px-2", r.jitter_ms !== null && !!r.period_ms && r.jitter_ms > r.period_ms * 0.2 && "text-amber-700")}>{r.jitter_ms === null ? "—" : `${fmt(r.jitter_ms, 4)} ms`}</td>
                <td className="px-2">{r.min_ms === null ? "—" : `${fmt(r.min_ms, 3)} / ${fmt(r.max_ms ?? 0, 4)} ms`}</td>
                <td className="px-2">{fmt(r.first, 4)} ~ {fmt(r.last, 4)} s</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <PlayPanel s={s} />
    </div>
  );
}

export default function Replay() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const pid = projects.find((p) => p.focus)?.id ?? projects[0]?.id;
  const { data: files = [] } = useQuery({ queryKey: ["rfiles", pid], queryFn: () => api.replayFiles(pid) });
  const { data: edsList = [] } = useQuery({ queryKey: ["eds", pid], queryFn: () => api.canEds(pid!), enabled: !!pid });
  const [eds, setEds] = useState("");
  useEffect(() => {
    if (!eds && edsList.length) setEds((edsList.find((e) => /\/od\/[^/]+\.eds$/i.test(e.rel)) ?? edsList[0]).path);
  }, [edsList, eds]);
  const path = params.get("f") || "";
  const load = useQuery({ queryKey: ["rload", path, eds], queryFn: () => api.replayLoad(path, eds), enabled: !!path, retry: false });
  const upload = useMutation({
    mutationFn: (f: File) => api.replayUpload(f),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["rfiles"] });
      setParams({ f: r.path });
    },
  });
  const groups = useMemo(() => {
    const g = new Map<string, typeof files>();
    files.forEach((f) => g.set(f.source, [...(g.get(f.source) ?? []), f]));
    return [...g.entries()];
  }, [files]);

  return (
    <div className="flex h-full">
      <div className="flex w-[280px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line px-4 py-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Analysis / Replay</div>
          <div className="mt-1 text-lg font-bold">数据回放</div>
          <div className="mt-1 text-[11px] text-muted">.asc / .blf / .csv / .log / .trc</div>
          <label className="mt-3 flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-line py-2 text-[12px] text-muted hover:border-accent hover:text-accent">
            <FileUp size={14} /> {upload.isPending ? "上传中…" : "上传日志文件"}
            <input type="file" className="hidden" accept=".asc,.blf,.csv,.log,.trc" onChange={(e) => e.target.files?.[0] && upload.mutate(e.target.files[0])} />
          </label>
          <ErrorNote error={upload.error} />
          <label className="mt-2 block text-[11px] text-muted">
            EDS（解码用）
            <Select value={eds} onChange={(e) => setEds(e.target.value)}>
              <option value="">不用 EDS</option>
              {edsList.map((e) => <option key={e.path} value={e.path}>{e.rel}</option>)}
            </Select>
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-1">
          {files.length === 0 && <div className="p-4 text-xs text-muted">还没有日志：在「CAN 分析」里录制，或上传文件</div>}
          {groups.map(([src, fs]) => (
            <div key={src} className="mb-1">
              <div className="px-4 py-1 text-[11px] text-muted">{src}</div>
              {fs.map((f) => (
                <button key={f.path} onClick={() => setParams({ f: f.path })} className={cx("block w-full px-4 py-1.5 text-left hover:bg-stone-50", path === f.path && "bg-accent-soft hover:bg-accent-soft")}>
                  <div className="truncate font-mono text-[12px]" title={f.name}>{f.name}</div>
                  <div className="text-[10.5px] text-muted">{(f.size / 1024).toFixed(1)} KB · {new Date(f.mtime * 1000).toLocaleString("zh-CN")}</div>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1200px] px-8 py-6">
          {!path ? (
            <Card><Empty title="选一个日志文件" hint="左边是工作台录制的、上传的，以及项目仓库里的 CAN 日志。" /></Card>
          ) : load.isLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> 解析中…</div>
          ) : load.error ? (
            <ErrorNote error={load.error} />
          ) : load.data ? (
            <Analysis key={load.data.fid} s={load.data} />
          ) : null}
        </div>
      </div>
    </div>
  );
}
