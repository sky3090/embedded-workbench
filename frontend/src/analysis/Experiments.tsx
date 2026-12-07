import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FlaskConical, GitCompare, Plus, RefreshCw, Settings2, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, type Experiment, type ExperimentInput, type Firmware, type Measurement, type Project } from "../api";
import { Button, Card, Empty, ErrorNote, Input, Modal, Select, Textarea, cx } from "../components/ui";
import { fmtValue } from "./watchBuffer";

type Draft = Required<Omit<ExperimentInput, "switches">> & { switches: [string, string][] };

const toDraft = (e?: Experiment): Draft => ({
  title: e?.title ?? "",
  firmware: e?.firmware ?? {},
  switches: Object.entries(e?.switches ?? {}).map(([k, v]) => [k, String(v)]),
  measurements: e?.measurements ?? [],
  conclusion: e?.conclusion ?? "",
  notes: e?.notes ?? "",
  tags: e?.tags ?? "",
  watch_log: e?.watch_log ?? "",
});

const when = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && isFinite(Number(v)) ? Number(v) : NaN);
const fwText = (f: Firmware) => [f.version, f.commit && `${f.commit}${f.dirty ? "（有改动）" : ""}`, f.branch].filter(Boolean).join(" · ") || "—";

const STATS: [string, string][] = [["mean", "平均"], ["max", "最大"], ["min", "最小"], ["last", "最新"], ["std", "σ"], ["pp", "峰峰值"]];

function FromWatch({ pid, onAdd, onClose }: { pid: number; onAdd: (m: Measurement[]) => void; onClose: () => void }) {
  const [win, setWin] = useState(5);
  const [stat, setStat] = useState("mean");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const { data, error } = useQuery({ queryKey: ["watchstats", pid, win], queryFn: () => api.watchStats(pid, win), retry: false });
  const label = STATS.find((s) => s[0] === stat)![1];
  return (
    <Modal
      open
      title="从变量监视取测量值"
      onClose={onClose}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={!picked.size || !data} onClick={() => {
        onAdd([...picked].map((n) => {
          const s = data![n];
          const v = stat === "pp" ? s.max - s.min : (s as unknown as Record<string, number>)[stat];
          return { name: `${n} ${label}`, value: +v.toPrecision(6), unit: "", note: `最近 ${s.window_s} s，${s.count} 点` };
        }));
        onClose();
      }}>加入 {picked.size} 项</Button></>}
    >
      <div className="mb-3 flex gap-2 text-[12px]">
        <label className="w-36 text-muted">时间窗<Select className="h-9 py-1" value={win} onChange={(e) => setWin(Number(e.target.value))}>{[1, 5, 10, 30, 60, 300].map((w) => <option key={w} value={w}>最近 {w} s</option>)}</Select></label>
        <label className="w-36 text-muted">取值<Select className="h-9 py-1" value={stat} onChange={(e) => setStat(e.target.value)}>{STATS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</Select></label>
      </div>
      {error ? <div className="text-[12.5px] text-muted">没有正在进行的监视：先到「变量监视」开始监视，再回来取值。</div> : null}
      <div className="max-h-[360px] overflow-y-auto">
        {data && Object.entries(data).map(([n, s]) => (
          <label key={n} className="flex cursor-pointer items-center gap-2 border-t border-line/60 py-1 text-[12px]">
            <input type="checkbox" className="accent-accent" checked={picked.has(n)} onChange={() => { const p = new Set(picked); p.has(n) ? p.delete(n) : p.add(n); setPicked(p); }} />
            <span className="min-w-0 flex-1 truncate font-mono">{n}</span>
            <span className="font-mono text-muted">{fmtValue(stat === "pp" ? s.max - s.min : (s as unknown as Record<string, number>)[stat])}</span>
          </label>
        ))}
      </div>
    </Modal>
  );
}

function SwitchSettings({ project, onClose }: { project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const [v, setV] = useState(project.exp_switches || "");
  const save = useMutation({
    mutationFn: () => api.updateProject(project.id, { exp_switches: v }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["expctx"] });
      onClose();
    },
  });
  return (
    <Modal open title="实验开关来源" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" onClick={() => save.mutate()}>保存</Button></>}>
      <Textarea
        className="min-h-28 font-mono text-[12px]"
        placeholder={"# 一行一个：头文件（相对仓库根目录）[: 宏通配符，逗号分隔]\n# 例：src/config/debug_switch.h: DBG_*"}
        value={v}
        onChange={(e) => setV(e.target.value)}
      />
      <div className="mt-1 text-xs text-muted">新建实验时读工作区里这些头文件的 #define 当前值，作为这次实验的开关组合。用 CMake -D 覆盖的宏读不到，请手动改。</div>
      <ErrorNote error={save.error} />
    </Modal>
  );
}

function Editor({ project, exp, onDone }: { project: Project; exp: Experiment | null; onDone: (e: Experiment | null) => void }) {
  const pid = project.id;
  const qc = useQueryClient();
  const [d, setD] = useState<Draft>(() => toDraft(exp ?? undefined));
  const [fromWatch, setFromWatch] = useState(false);
  const ctx = useQuery({ queryKey: ["expctx", pid], queryFn: () => api.expContext(pid), enabled: !exp, retry: false });
  useEffect(() => {
    // 新建：自动带上当前固件和开关
    if (!exp && ctx.data) setD((x) => ({ ...x, firmware: ctx.data.firmware, switches: Object.entries(ctx.data.switches).map(([k, v]) => [k, String(v)]) }));
  }, [exp, ctx.data]);
  const logs = useQuery({ queryKey: ["watchlogs"], queryFn: api.watchLogs });
  const body = (): ExperimentInput => ({
    ...d,
    switches: Object.fromEntries(d.switches.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), isFinite(num(v)) ? num(v) : v])),
    measurements: d.measurements.filter((m) => m.name.trim()).map((m) => ({ ...m, value: isFinite(num(m.value)) ? num(m.value) : m.value })),
  });
  const save = useMutation({
    mutationFn: () => (exp ? api.expUpdate(exp.id, body()) : api.expCreate(pid, body())),
    onSuccess: (e) => {
      qc.invalidateQueries({ queryKey: ["experiments", pid] });
      onDone(e);
    },
  });
  const del = useMutation({
    mutationFn: () => api.expDelete(exp!.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["experiments", pid] });
      onDone(null);
    },
  });
  const refreshCtx = async () => {
    const c = await qc.fetchQuery({ queryKey: ["expctx", pid], queryFn: () => api.expContext(pid) });
    setD((x) => ({ ...x, firmware: c.firmware, switches: Object.entries(c.switches).map(([k, v]) => [k, String(v)]) }));
  };
  const setM = (i: number, patch: Partial<Measurement>) => setD({ ...d, measurements: d.measurements.map((m, j) => (j === i ? { ...m, ...patch } : m)) });
  const cell = "h-8 rounded-md border border-line px-2 text-[12px] outline-none focus:border-accent";

  return (
    <Card className="p-5">
      <div className="flex items-center gap-2">
        <Input className="text-[15px] font-semibold" placeholder="实验标题，如：主循环放零等待区 + 关 CANopen 调度" value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} />
        <Input className="w-48 text-[12px]" placeholder="标签：jitter, flash" value={d.tags} onChange={(e) => setD({ ...d, tags: e.target.value })} />
      </div>

      <div className="mt-4 flex items-center justify-between">
        <span className="text-[13px] font-semibold">固件与开关</span>
        <button className="flex items-center gap-1 text-[12px] text-accent hover:underline" onClick={refreshCtx}><RefreshCw size={12} /> 读取当前工作区</button>
      </div>
      <div className="mt-1 rounded-lg bg-stone-50 px-3 py-2 text-[12px]">
        <div>{fwText(d.firmware)}</div>
        {d.firmware.elf && <div className="font-mono text-[11px] text-muted">{d.firmware.elf} · {d.firmware.elf_sha}{d.firmware.elf_mtime ? ` · 构建于 ${new Date(d.firmware.elf_mtime * 1000).toLocaleString("zh-CN")}` : ""}</div>}
        {d.firmware.dirty && d.firmware.changed?.length ? <div className="mt-0.5 truncate text-[11px] text-amber-800" title={d.firmware.changed.join("\n")}>未提交的改动：{d.firmware.changed.join("、")}</div> : null}
      </div>
      {ctx.data?.notes.map((n) => <div key={n} className="mt-1 text-[11.5px] text-amber-700">{n}</div>)}
      {!exp && ctx.data && !ctx.data.configured && <div className="mt-1 text-[11.5px] text-muted">还没设置开关来源（左上角齿轮），开关需要手动填。</div>}
      <div className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
        {d.switches.map(([k, v], i) => (
          <div key={i} className="flex items-center gap-1">
            <input className={cx(cell, "min-w-0 flex-1 font-mono")} value={k} placeholder="宏" onChange={(e) => setD({ ...d, switches: d.switches.map((x, j) => (j === i ? [e.target.value, x[1]] : x)) })} />
            <input className={cx(cell, "w-20 font-mono")} value={v} onChange={(e) => setD({ ...d, switches: d.switches.map((x, j) => (j === i ? [x[0], e.target.value] : x)) })} />
            <button className="text-muted hover:text-red-600" onClick={() => setD({ ...d, switches: d.switches.filter((_, j) => j !== i) })}><X size={13} /></button>
          </div>
        ))}
      </div>
      <button className="mt-1 text-[12px] text-accent hover:underline" onClick={() => setD({ ...d, switches: [...d.switches, ["", ""]] })}>+ 开关</button>

      <div className="mt-4 flex items-center justify-between">
        <span className="text-[13px] font-semibold">测量结果</span>
        <div className="flex gap-3 text-[12px]">
          <button className="text-accent hover:underline" onClick={() => setFromWatch(true)}>从变量监视取值</button>
          <button className="text-accent hover:underline" onClick={() => setD({ ...d, measurements: [...d.measurements, { name: "", value: "", unit: "" }] })}>+ 手动添加</button>
        </div>
      </div>
      <div className="mt-1 space-y-1">
        {d.measurements.length === 0 && <div className="text-[12px] text-muted">还没有测量值。可以从正在运行的变量监视里取统计值（平均、最大、σ…），也可以手动填示波器读数。</div>}
        {d.measurements.map((m, i) => (
          <div key={i} className="flex items-center gap-1">
            <input className={cx(cell, "min-w-0 flex-1 font-mono")} placeholder="名称" value={m.name} onChange={(e) => setM(i, { name: e.target.value })} />
            <input className={cx(cell, "w-28 font-mono")} placeholder="值" value={String(m.value)} onChange={(e) => setM(i, { value: e.target.value })} />
            <input className={cx(cell, "w-16")} placeholder="单位" value={m.unit ?? ""} onChange={(e) => setM(i, { unit: e.target.value })} />
            <input className={cx(cell, "w-44 text-muted")} placeholder="备注" value={m.note ?? ""} onChange={(e) => setM(i, { note: e.target.value })} />
            <button className="text-muted hover:text-red-600" onClick={() => setD({ ...d, measurements: d.measurements.filter((_, j) => j !== i) })}><X size={13} /></button>
          </div>
        ))}
      </div>

      <div className="mt-4 text-[13px] font-semibold">结论</div>
      <Input className="mt-1" placeholder="一句话结论，如：抖动从 1.1 us 降到 0.2 us，确认是慢区取指" value={d.conclusion} onChange={(e) => setD({ ...d, conclusion: e.target.value })} />
      <div className="mt-3 text-[13px] font-semibold">笔记</div>
      <Textarea className="mt-1 min-h-24 text-[12.5px]" placeholder="条件、操作步骤、示波器截图说明…（Markdown）" value={d.notes} onChange={(e) => setD({ ...d, notes: e.target.value })} />
      <label className="mt-3 block text-[13px] font-semibold">
        关联的监视记录
        <Select className="mt-1 h-9 py-1 text-[12px] font-normal" value={d.watch_log} onChange={(e) => setD({ ...d, watch_log: e.target.value })}>
          <option value="">无</option>
          {d.watch_log && !logs.data?.some((f) => f.name === d.watch_log) && <option value={d.watch_log}>{d.watch_log}（文件已删除）</option>}
          {logs.data?.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}
        </Select>
      </label>
      <ErrorNote error={save.error} />
      <div className="mt-4 flex gap-2">
        <Button variant="primary" disabled={!d.title.trim() || save.isPending} onClick={() => save.mutate()}>{exp ? "保存" : "创建实验"}</Button>
        <Button onClick={() => onDone(exp)}>取消</Button>
        {exp && <Button variant="danger" className="ml-auto" onClick={() => confirm(`删除实验「${exp.title}」？`) && del.mutate()}><Trash2 size={13} /> 删除</Button>}
      </div>
      {fromWatch && <FromWatch pid={pid} onClose={() => setFromWatch(false)} onAdd={(ms) => setD((x) => ({ ...x, measurements: [...x.measurements, ...ms] }))} />}
    </Card>
  );
}

function Compare({ list }: { list: Experiment[] }) {
  const exps = [...list].sort((a, b) => a.id - b.id);
  const base = exps[0];
  const swKeys = useMemo(() => [...new Set(exps.flatMap((e) => Object.keys(e.switches)))], [exps]);
  const mNames = useMemo(() => [...new Set(exps.flatMap((e) => e.measurements.map((m) => m.name)))], [exps]);
  const mOf = (e: Experiment, n: string) => e.measurements.find((m) => m.name === n);
  const diffSw = (k: string) => new Set(exps.map((e) => String(e.switches[k] ?? "—"))).size > 1;
  return (
    <Card className="overflow-x-auto">
      <div className="border-b border-line px-4 py-2.5 text-[13px] font-semibold">对比 {exps.length} 个实验 <span className="font-normal text-muted">（第一列为基准，变化按基准算）</span></div>
      <table className="w-full text-[12px]">
        <thead>
          <tr className="bg-stone-50 text-left">
            <th className="w-[220px] px-4 py-2 font-medium text-muted" />
            {exps.map((e) => (
              <th key={e.id} className="min-w-[160px] px-3 py-2 align-top font-semibold">
                {e.title}
                <div className="font-normal text-[10.5px] text-muted">#{e.id} · {when(e.created_at)}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-line"><td className="px-4 py-1.5 text-muted">固件</td>{exps.map((e) => <td key={e.id} className="px-3 text-[11.5px]">{fwText(e.firmware)}</td>)}</tr>
          {swKeys.length > 0 && <tr><td colSpan={exps.length + 1} className="bg-stone-50/60 px-4 py-1 text-[11px] font-medium text-muted">开关（不同的加粗）</td></tr>}
          {swKeys.map((k) => (
            <tr key={k} className={cx("border-t border-line/60", diffSw(k) && "bg-amber-50/40")}>
              <td className="px-4 py-1 font-mono text-[11.5px]">{k}</td>
              {exps.map((e) => (
                <td key={e.id} className={cx("px-3 font-mono", diffSw(k) && String(e.switches[k]) !== String(base.switches[k]) && "font-bold text-accent")}>{e.switches[k] ?? "—"}</td>
              ))}
            </tr>
          ))}
          {mNames.length > 0 && <tr><td colSpan={exps.length + 1} className="bg-stone-50/60 px-4 py-1 text-[11px] font-medium text-muted">测量</td></tr>}
          {mNames.map((n) => {
            const b = num(mOf(base, n)?.value);
            return (
              <tr key={n} className="border-t border-line/60">
                <td className="px-4 py-1 font-mono text-[11.5px]">{n}</td>
                {exps.map((e, i) => {
                  const m = mOf(e, n);
                  const v = num(m?.value);
                  const d = i > 0 && isFinite(v) && isFinite(b) ? v - b : NaN;
                  return (
                    <td key={e.id} className="px-3 font-mono">
                      {m ? `${isFinite(v) ? fmtValue(v) : m.value}${m.unit ? " " + m.unit : ""}` : "—"}
                      {isFinite(d) && d !== 0 && (
                        <span className="ml-1.5 text-[10.5px] text-muted">
                          {d > 0 ? "+" : "−"}{fmtValue(Math.abs(d))}{b !== 0 ? `（${d > 0 ? "+" : "−"}${Math.abs((d / b) * 100).toFixed(1)}%）` : ""}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          <tr className="border-t border-line"><td className="px-4 py-1.5 text-muted">结论</td>{exps.map((e) => <td key={e.id} className="px-3 py-1.5 align-top text-[11.5px]">{e.conclusion || "—"}</td>)}</tr>
        </tbody>
      </table>
      <div className="border-t border-line px-4 py-1.5 text-[11px] text-muted">变化只给数值，不判断好坏：延迟、抖动是越小越好，带宽、裕量是越大越好。</div>
    </Card>
  );
}

export default function Experiments({ project }: { project: Project }) {
  const pid = project.id;
  const { data: list = [], error } = useQuery({ queryKey: ["experiments", pid], queryFn: () => api.experiments(pid) });
  const [sel, setSel] = useState<number | "new" | null>(null);
  const [cmp, setCmp] = useState<Set<number>>(new Set());
  const [mode, setMode] = useState<"edit" | "compare">("edit");
  const [settings, setSettings] = useState(false);
  const [q, setQ] = useState("");
  const shown = list.filter((e) => !q || (e.title + e.tags + e.conclusion).toLowerCase().includes(q.toLowerCase()));
  const cur = typeof sel === "number" ? list.find((e) => e.id === sel) ?? null : null;

  return (
    <div className="flex gap-5">
      <div className="w-[320px] shrink-0">
        <Card className="overflow-hidden">
          <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
            <Button size="sm" variant="primary" onClick={() => { setSel("new"); setMode("edit"); }}><Plus size={13} /> 新建实验</Button>
            <Button size="sm" disabled={cmp.size < 2} onClick={() => setMode("compare")}><GitCompare size={13} /> 对比 {cmp.size || ""}</Button>
            <button className="ml-auto rounded p-1 text-muted hover:bg-stone-100" title="实验开关来源" onClick={() => setSettings(true)}><Settings2 size={15} /></button>
          </div>
          <div className="border-b border-line px-3 py-2"><Input className="h-8 text-[12px]" placeholder="搜标题、标签、结论" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <ErrorNote error={error} />
          <div className="max-h-[calc(100vh-280px)] overflow-y-auto">
            {shown.length === 0 && <div className="p-4 text-[12px] text-muted">还没有实验记录</div>}
            {shown.map((e) => (
              <div key={e.id} className={cx("flex gap-2 border-b border-line/60 px-3 py-2 hover:bg-stone-50", sel === e.id && mode === "edit" && "bg-accent-soft hover:bg-accent-soft")}>
                <input type="checkbox" className="mt-1 accent-accent" title="勾选后对比" checked={cmp.has(e.id)} onChange={() => { const c = new Set(cmp); c.has(e.id) ? c.delete(e.id) : c.add(e.id); setCmp(c); }} />
                <button className="min-w-0 flex-1 text-left" onClick={() => { setSel(e.id); setMode("edit"); }}>
                  <div className="truncate text-[12.5px] font-medium">{e.title}</div>
                  <div className="truncate text-[11px] text-muted">#{e.id} · {when(e.created_at)} · {fwText(e.firmware)}</div>
                  {e.conclusion && <div className="truncate text-[11px] text-stone-600">{e.conclusion}</div>}
                  {e.tags && <div className="mt-0.5 flex flex-wrap gap-1">{e.tags.split(/[,，\s]+/).filter(Boolean).map((t) => <span key={t} className="rounded bg-stone-100 px-1 text-[10px] text-stone-600">{t}</span>)}</div>}
                </button>
              </div>
            ))}
          </div>
        </Card>
      </div>
      <div className="min-w-0 flex-1">
        {mode === "compare" && cmp.size >= 2 ? (
          <Compare list={list.filter((e) => cmp.has(e.id))} />
        ) : sel === "new" ? (
          <Editor key="new" project={project} exp={null} onDone={(e) => setSel(e ? e.id : null)} />
        ) : cur ? (
          <Editor key={cur.id + cur.updated_at} project={project} exp={cur} onDone={(e) => setSel(e ? e.id : null)} />
        ) : (
          <Card>
            <Empty
              icon={<FlaskConical size={36} />}
              title="记录每次实验：改了什么、结果变了多少"
              hint="新建实验会自动带上当前固件（提交、是否有未提交改动、ELF）和开关宏的值；测量结果可以从变量监视里直接取。勾选两个以上的实验可以并排对比。"
              action={<Button variant="primary" onClick={() => setSel("new")}><Plus size={14} /> 新建实验</Button>}
            />
          </Card>
        )}
      </div>
      {settings && <SwitchSettings project={project} onClose={() => setSettings(false)} />}
    </div>
  );
}
