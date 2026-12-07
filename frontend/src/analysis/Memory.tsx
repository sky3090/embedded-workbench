import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, Loader2, Search, Settings2, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type MemDiff, type MemLayout, type MemRegion, type Project } from "../api";
import { Button, Card, ErrorNote, Input, Modal, Select, Textarea, cx } from "../components/ui";
import { fmtBytes, hex8 } from "./watchBuffer";

const tail = (p: string, n = 3) => (p ? p.replace(/\\/g, "/").split("/").slice(-n).join("/") : "");
const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : "—");
const signed = (n: number) => (n > 0 ? "+" : n < 0 ? "−" : "±") + fmtBytes(Math.abs(n));

// 段的种类决定颜色：代码 / 只读数据 / 可写数据 / 未初始化 / Flash 里的初值副本
function partColor(name: string, layout: MemLayout) {
  const base = name.replace(/（初值）$/, "");
  const s = layout.sections.find((x) => x.name === base);
  if (name.endsWith("（初值）")) return "#9fc3ee";
  if (!s) return "#a8a29e";
  if (s.exec) return "#257de0";
  if (s.nobits) return "#c9c4bd";
  if (s.write) return "#f47230";
  return "#00b894";
}
const LEGEND: [string, string][] = [["#257de0", "代码"], ["#00b894", "只读数据"], ["#f47230", "已初始化变量"], ["#9fc3ee", "变量初值（Flash 副本）"], ["#c9c4bd", "零初始化 / 栈堆"]];

function RegionCard({ r, layout }: { r: MemRegion; layout: MemLayout }) {
  const [open, setOpen] = useState(false);
  const usedPct = r.size ? r.used / r.size : 0;
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-[14px] font-semibold">{r.name}</span>
        {r.fast && <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700">零等待 / 快</span>}
        <span className="font-mono text-[11.5px] text-muted">{hex8(r.start)} – {hex8(r.end)} · {fmtBytes(r.size)}</span>
        {!r.auto && (
          <span className="ml-auto text-[12px]">
            已用 <b className="font-mono">{fmtBytes(r.used)}</b>（{pct(r.used, r.size)}）· 剩余 <b className={cx("font-mono", usedPct > 0.95 && "text-red-600", usedPct > 0.85 && usedPct <= 0.95 && "text-amber-700")}>{fmtBytes(r.free)}</b>
          </span>
        )}
      </div>
      {/* 地址条：每个段按地址画在区域里，空白是没用到的 */}
      <div className="relative mt-2 h-6 overflow-hidden rounded-md bg-stone-100">
        {r.parts.map((p, i) => (
          <div
            key={i}
            className="absolute top-0 h-full border-r-2 border-stone-100"
            style={{ left: `${((p.start - r.start) / r.size) * 100}%`, width: `max(2px, ${(p.size / r.size) * 100}%)`, background: partColor(p.name, layout) }}
            title={`${p.name}  ${hex8(p.start)}  ${fmtBytes(p.size)}`}
          />
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted">
        {r.parts.map((p, i) => (
          <span key={i} className="font-mono">{p.name} {fmtBytes(p.size)}</span>
        ))}
        {r.parts.length === 0 && <span>（这个区域没有内容）</span>}
        {r.parts.length > 0 && !r.auto && <span className="font-mono">最高地址 {hex8(r.high)}</span>}
      </div>
      {r.markers.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-muted">
          {r.markers.slice(0, 14).map((m) => <span key={m.name} className="font-mono" title={hex8(m.addr)}>{m.name} = {hex8(m.addr)}</span>)}
        </div>
      )}
      {r.parts.length > 0 && (
        <button className="mt-2 text-[12px] text-accent hover:underline" onClick={() => setOpen(!open)}>
          {open ? "收起" : `看占用最多的文件和符号${r.func_count ? `（${r.func_count} 个函数）` : ""}`}
        </button>
      )}
      {open && (
        <div className="mt-2 grid gap-4 lg:grid-cols-2">
          <table className="w-full text-[11.5px]">
            <thead className="text-left text-[10.5px] text-muted"><tr><th className="py-1 font-medium">源文件</th><th className="font-medium">代码</th><th className="font-medium">数据</th><th className="font-medium">符号数</th></tr></thead>
            <tbody>
              {r.top_files.map((f) => (
                <tr key={f.file} className="border-t border-line/60">
                  <td className="max-w-[260px] truncate py-0.5 font-mono" title={f.file}>{tail(f.file)}</td>
                  <td className="font-mono">{f.code ? fmtBytes(f.code) : ""}</td>
                  <td className="font-mono">{f.data ? fmtBytes(f.data) : ""}</td>
                  <td className="font-mono text-muted">{f.count}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="w-full text-[11.5px]">
            <thead className="text-left text-[10.5px] text-muted"><tr><th className="py-1 font-medium">符号</th><th className="font-medium">大小</th><th className="font-medium">地址</th></tr></thead>
            <tbody>
              {r.top_symbols.map((s) => (
                <tr key={s.name + s.addr} className="border-t border-line/60">
                  <td className="max-w-[260px] truncate py-0.5 font-mono" title={`${s.name}  ${s.file}`}>
                    <span className={cx("mr-1 rounded px-1 font-sans text-[9.5px]", s.kind === "func" ? "bg-sky-50 text-sky-700" : "bg-orange-50 text-orange-700")}>{s.kind === "func" ? "函数" : "变量"}</span>
                    {s.name}
                  </td>
                  <td className="font-mono">{fmtBytes(s.size)}</td>
                  <td className="font-mono text-muted">{hex8(s.addr)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function HotCard({ layout }: { layout: MemLayout }) {
  if (!layout.hot.length) return null;
  const bad = layout.hot.filter((h) => !h.ok).length;
  return (
    <Card className="p-4">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-[13px] font-semibold">热路径检查</span>
        {bad ? (
          <span className="flex items-center gap-1 text-[12px] text-amber-700"><AlertTriangle size={13} /> {bad} 条规则没通过</span>
        ) : (
          <span className="flex items-center gap-1 text-[12px] text-emerald-700"><CheckCircle2 size={13} /> 全部通过</span>
        )}
      </div>
      <div className="space-y-2">
        {layout.hot.map((h) => (
          <div key={h.pattern + h.region} className="text-[12px]">
            <div className="flex items-center gap-2">
              {h.ok ? <CheckCircle2 size={13} className="text-emerald-600" /> : <AlertTriangle size={13} className="text-amber-600" />}
              <span className="font-mono">{h.pattern}</span>
              <span className="text-muted">应在</span>
              <span className="font-medium">{h.region}</span>
              <span className="text-muted">· 匹配 {h.matched} 个函数{h.outside.length ? `，${h.outside.length} 个不在该区域` : ""}</span>
            </div>
            {h.region_missing && <div className="ml-5 text-amber-700">没有叫「{h.region}」的区域，检查项目的内存区域设置</div>}
            {!h.region_missing && h.matched === 0 && <div className="ml-5 text-amber-700">一个函数都没匹配到（被内联或改名了？）</div>}
            {h.outside.length > 0 && (
              <div className="ml-5 mt-0.5 max-h-[160px] overflow-y-auto">
                {h.outside.map((s) => (
                  <div key={s.name + s.addr} className="flex gap-2 font-mono text-[11.5px]">
                    <span>{s.name}</span>
                    <span className="text-muted">{hex8(s.addr)} · {fmtBytes(s.size)} · 在「{s.region || "未知区域"}」</span>
                    <span className="truncate text-muted" title={s.file}>{tail(s.file, 2)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

function LookupCard({ pid, snap }: { pid: number; snap: string }) {
  const [text, setText] = useState("");
  const [v, setV] = useState(() => localStorage.getItem(`wb.mem.lookupvar.${pid}`) ?? "");
  useEffect(() => localStorage.setItem(`wb.mem.lookupvar.${pid}`, v), [pid, v]);
  const m = useMutation({ mutationFn: (b: { addrs?: string[]; var?: string }) => api.memLookup(pid, { ...b, snap }) });
  const r = m.data;
  return (
    <Card className="p-4">
      <div className="text-[13px] font-semibold">地址定位</div>
      <div className="mt-0.5 text-[11.5px] text-muted">
        把地址（如被打断的 PC、HardFault 的 PC/LR）反查成函数和所在区域。可以直接粘贴一段文本，0x 开头或 8 位十六进制都会提取出来；
        也可以填一个存地址的变量（如 <span className="font-mono">g_stats.pc_trace</span>），从目标板读当前值再统计。
      </div>
      <div className="mt-2 grid gap-2 lg:grid-cols-[1fr_auto]">
        <Textarea className="min-h-16 font-mono text-[12px]" placeholder="0x08023A14 0x0801F2C0 …" value={text} onChange={(e) => setText(e.target.value)} />
        <div className="flex flex-col gap-2">
          <Button disabled={!text.trim() || m.isPending} onClick={() => m.mutate({ addrs: [text] })}>反查地址</Button>
        </div>
      </div>
      <div className="mt-2 flex gap-2">
        <Input className="h-9 font-mono text-[12px]" placeholder="变量，如 g_stats.pc_trace" value={v} onChange={(e) => setV(e.target.value)} />
        <Button className="shrink-0 whitespace-nowrap" disabled={!v.trim() || m.isPending} onClick={() => m.mutate({ var: v.trim() })}>读变量并统计</Button>
      </div>
      <ErrorNote error={m.error} />
      {m.isPending && <div className="mt-2 flex items-center gap-1.5 text-[12px] text-muted"><Loader2 size={13} className="animate-spin" /> 处理中…</div>}
      {r && (
        <div className="mt-3">
          <div className="mb-1 flex flex-wrap gap-x-3 text-[12px]">
            {r.source && <span className="text-muted">{r.source}</span>}
            {Object.entries(r.by_region).map(([k, n]) => <span key={k}>{k}：<b>{n}</b></span>)}
          </div>
          <table className="w-full text-[11.5px]">
            <thead className="text-left text-[10.5px] text-muted"><tr><th className="py-1 font-medium">函数 / 符号</th><th className="font-medium">次数</th><th className="font-medium">区域</th><th className="font-medium">文件</th></tr></thead>
            <tbody>
              {r.by_symbol.map((x) => (
                <tr key={x.symbol + x.region} className="border-t border-line/60">
                  <td className="py-0.5 font-mono">{x.symbol}</td>
                  <td className="font-mono">{x.count}</td>
                  <td>{x.region || <span className="text-muted">不在任何区域</span>}</td>
                  <td className="max-w-[280px] truncate font-mono text-muted" title={x.file}>{tail(x.file, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details className="mt-2 text-[11.5px]">
            <summary className="cursor-pointer text-muted">逐个地址（{r.rows.length}）</summary>
            <div className="mt-1 max-h-[200px] overflow-y-auto font-mono">
              {r.rows.map((x, i) => (
                <div key={i}>{hex8(x.addr)} → {x.symbol ? `${x.symbol}+0x${x.offset.toString(16)}` : "（无符号）"} <span className="text-muted">{x.region}</span></div>
              ))}
            </div>
          </details>
        </div>
      )}
    </Card>
  );
}

function SymbolBrowser({ pid, snap, regions }: { pid: number; snap: string; regions: string[] }) {
  const [q, setQ] = useState("");
  const [dq, setDq] = useState("");
  const [region, setRegion] = useState("");
  const [kind, setKind] = useState("");
  const [sort, setSort] = useState("size");
  useEffect(() => {
    const t = setTimeout(() => setDq(q), 250);
    return () => clearTimeout(t);
  }, [q]);
  const { data, isFetching, error } = useQuery({
    queryKey: ["memsyms", pid, snap, dq, region, kind, sort],
    queryFn: () => api.memSymbols(pid, { snap, q: dq, region, kind, sort, limit: 300 }),
    placeholderData: (p) => p,
  });
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <span className="text-[13px] font-semibold">符号表</span>
        <div className="relative ml-auto w-64">
          <Search size={14} className="absolute left-2.5 top-2.5 text-muted" />
          <Input className="h-9 pl-8 font-mono text-[12px]" placeholder="函数 / 变量 / 文件名（支持 * ?）" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="w-32"><Select className="h-9 py-1 text-[12px]" value={region} onChange={(e) => setRegion(e.target.value)}>
          <option value="">全部区域</option>
          {regions.map((r) => <option key={r}>{r}</option>)}
        </Select></div>
        <div className="w-24"><Select className="h-9 py-1 text-[12px]" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">全部</option><option value="func">函数</option><option value="var">变量</option>
        </Select></div>
        <div className="w-28"><Select className="h-9 py-1 text-[12px]" value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="size">按大小</option><option value="addr">按地址</option><option value="name">按名字</option>
        </Select></div>
        {isFetching && <Loader2 size={14} className="animate-spin text-muted" />}
      </div>
      <ErrorNote error={error} />
      <div className="max-h-[420px] overflow-y-auto">
        <table className="w-full text-[11.5px]">
          <thead className="sticky top-0 bg-stone-50 text-left text-[10.5px] text-muted">
            <tr><th className="px-4 py-1.5 font-medium">符号</th><th className="px-2 font-medium">地址</th><th className="px-2 font-medium">大小</th><th className="px-2 font-medium">区域</th><th className="px-2 font-medium">文件</th></tr>
          </thead>
          <tbody>
            {data?.rows.map((s) => (
              <tr key={s.name + s.addr} className="border-t border-line/60 hover:bg-stone-50">
                <td className="px-4 py-0.5 font-mono">
                  <span className={cx("mr-1.5 rounded px-1 font-sans text-[9.5px]", s.kind === "func" ? "bg-sky-50 text-sky-700" : "bg-orange-50 text-orange-700")}>{s.kind === "func" ? "函数" : "变量"}</span>
                  {s.name}
                </td>
                <td className="px-2 font-mono text-muted">{hex8(s.addr)}</td>
                <td className="px-2 font-mono">{fmtBytes(s.size)}</td>
                <td className="px-2">{s.region}</td>
                <td className="max-w-[300px] truncate px-2 font-mono text-muted" title={s.file}>{tail(s.file)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data && <div className="border-t border-line px-4 py-1.5 text-[11px] text-muted">共 {data.total} 个{data.total > data.rows.length ? `，显示前 ${data.rows.length} 个` : ""}</div>}
    </Card>
  );
}

function DiffView({ d }: { d: MemDiff }) {
  const Delta = ({ n }: { n: number }) => <span className={cx("font-mono", n > 0 ? "text-red-700" : n < 0 ? "text-emerald-700" : "text-muted")}>{signed(n)}</span>;
  const Tbl = ({ title, rows, cols }: { title: string; rows: Record<string, unknown>[]; cols: [string, string, (r: Record<string, unknown>) => React.ReactNode][] }) =>
    rows.length ? (
      <div>
        <div className="mb-1 text-[12px] font-medium">{title}</div>
        <div className="max-h-[260px] overflow-y-auto">
          <table className="w-full text-[11.5px]">
            <thead className="text-left text-[10.5px] text-muted"><tr>{cols.map(([k, h]) => <th key={k} className="py-1 font-medium">{h}</th>)}</tr></thead>
            <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-line/60">{cols.map(([k, , f]) => <td key={k} className="py-0.5 pr-2">{f(r)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </div>
    ) : null;
  return (
    <Card className="p-4">
      <div className="text-[13px] font-semibold">与 {d.a.label} 对比</div>
      <div className="mt-0.5 text-[11.5px] text-muted">基准 {d.a.elf}（{d.a.sha}）→ 当前 {d.b.elf}（{d.b.sha}）。红色是变大，绿色是变小。</div>
      <div className="mt-3 grid gap-x-6 gap-y-1 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
        {d.regions.map((r) => (
          <div key={r.name} className="flex justify-between gap-2 border-b border-line/60 py-1">
            <span>{r.name}</span>
            <span className="font-mono text-muted">{fmtBytes(r.old)} → {fmtBytes(r.new)}</span>
            <Delta n={r.delta} />
          </div>
        ))}
      </div>
      <div className="mt-3 text-[12px] text-muted">
        符号：{d.counts.changed} 个大小变化，{d.counts.added} 个新增，{d.counts.removed} 个删除，{d.counts.moved} 个换了区域；合计 <Delta n={d.symbol_delta} />
      </div>
      <div className="mt-3 grid gap-5 lg:grid-cols-2">
        <Tbl title="段" rows={d.sections.filter((s) => s.delta || s.old_addr !== s.new_addr)} cols={[
          ["n", "段", (r) => <span className="font-mono">{String(r.name)}</span>],
          ["o", "原", (r) => <span className="font-mono text-muted">{r.old === null ? "—" : fmtBytes(r.old as number)}</span>],
          ["w", "现", (r) => <span className="font-mono">{r.new === null ? "—" : fmtBytes(r.new as number)}</span>],
          ["d", "变化", (r) => <Delta n={r.delta as number} />],
          ["a", "地址", (r) => <span className="font-mono text-muted">{r.old_addr !== r.new_addr ? `${r.old_addr === null ? "—" : hex8(r.old_addr as number)} → ${r.new_addr === null ? "—" : hex8(r.new_addr as number)}` : ""}</span>],
        ]} />
        <Tbl title="换了区域的符号（例如从零等待区挪到了慢区）" rows={d.moved} cols={[
          ["n", "符号", (r) => <span className="font-mono">{String(r.name)}</span>],
          ["s", "大小", (r) => <span className="font-mono">{fmtBytes(r.size as number)}</span>],
          ["m", "区域", (r) => <span>{String(r.from)} → <b>{String(r.to)}</b></span>],
        ]} />
        <Tbl title="大小变化最多的符号" rows={d.changed} cols={[
          ["n", "符号", (r) => <span className="font-mono">{String(r.name)}</span>],
          ["o", "原 → 现", (r) => <span className="font-mono text-muted">{fmtBytes(r.old as number)} → {fmtBytes(r.new as number)}</span>],
          ["d", "变化", (r) => <Delta n={r.delta as number} />],
          ["r", "区域", (r) => String(r.region)],
        ]} />
        <Tbl title="新增 / 删除" rows={[...d.added.map((x) => ({ ...x, op: "+" })), ...d.removed.map((x) => ({ ...x, op: "−" }))]} cols={[
          ["n", "符号", (r) => <span className="font-mono"><span className={r.op === "+" ? "text-red-700" : "text-emerald-700"}>{String(r.op)}</span> {String(r.name)}</span>],
          ["s", "大小", (r) => <span className="font-mono">{fmtBytes(r.size as number)}</span>],
          ["r", "区域", (r) => String(r.region)],
        ]} />
      </div>
    </Card>
  );
}

const REGION_HINT = `# 一行一个：名称 起始 结束（或大小：K/M 结尾、+ 开头）[fast]
# 例：
# Boot      0x08000000 0x08004000
# App       0x08004000 0x08080000
# CCM       0x10000000 64K fast
# RAM       0x20000000 192K`;
const HOT_HINT = `# 一行一个：函数通配符 @ 区域名（检查这些函数是否都链接进了该区域）
# 例：
# *_IRQHandler @ CCM
# foc_* @ CCM`;

function SettingsModal({ project, onClose }: { project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const [regions, setRegions] = useState(project.mem_regions || "");
  const [hot, setHot] = useState(project.mem_hot_rules || "");
  const save = useMutation({
    mutationFn: () => api.updateProject(project.id, { mem_regions: regions, mem_hot_rules: hot }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["memlayout"] });
      qc.invalidateQueries({ queryKey: ["memdiff"] });
      onClose();
    },
  });
  return (
    <Modal open title="内存区域与热路径规则" onClose={onClose} wide footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>保存</Button></>}>
      <div className="mb-1 text-[13px] font-medium">内存区域</div>
      <Textarea className="min-h-36 font-mono text-[12px]" placeholder={REGION_HINT} value={regions} onChange={(e) => setRegions(e.target.value)} />
      <div className="mb-4 mt-1 text-xs text-muted">按芯片手册和链接脚本填。零等待区边界、Bootloader 占用都在这里体现；不填时按地址高位粗分，算不出占用率。</div>
      <div className="mb-1 text-[13px] font-medium">热路径规则</div>
      <Textarea className="min-h-28 font-mono text-[12px]" placeholder={HOT_HINT} value={hot} onChange={(e) => setHot(e.target.value)} />
      <ErrorNote error={save.error} />
    </Modal>
  );
}

export default function Memory({ project }: { project: Project }) {
  const pid = project.id;
  const qc = useQueryClient();
  const [snap, setSnap] = useState("current");
  const [base, setBase] = useState("");
  const [editing, setEditing] = useState(false);
  const sources = useQuery({ queryKey: ["memsrc", pid], queryFn: () => api.memSources(pid) });
  const layout = useQuery({ queryKey: ["memlayout", pid, snap], queryFn: () => api.memLayout(pid, snap), retry: false });
  useEffect(() => {
    if (layout.data) qc.invalidateQueries({ queryKey: ["memsrc", pid] });
  }, [layout.data, pid, qc]);
  const diff = useQuery({ queryKey: ["memdiff", pid, base, snap], queryFn: () => api.memDiff(pid, base, snap), enabled: !!base, retry: false });
  const L = layout.data;
  const snaps = sources.data?.snapshots ?? [];
  const rels = sources.data?.releases ?? [];
  const options = [
    ...(sources.data?.current ? [{ v: "current", t: `当前构建（${tail(sources.data.current.path, 2)}）` }] : []),
    ...rels.map((r) => ({ v: `release:${r.version}`, t: `发布 ${r.version}` })),
    ...snaps.filter((s) => s.source !== "release").map((s) => ({ v: s.sha, t: `${s.label} · ${s.sha.slice(0, 7)}` })),
  ];
  const del = useMutation({
    mutationFn: (sha: string) => api.memDeleteSnap(pid, sha),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["memsrc", pid] }),
  });

  return (
    <div className="space-y-4">
      <Card className="p-4">
        <div className="flex flex-wrap items-end gap-3 text-[12px]">
          <label className="w-[340px] text-muted">
            查看
            <Select className="h-9 py-1 text-[12.5px]" value={snap} onChange={(e) => setSnap(e.target.value)}>
              {options.map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}
              {!options.some((o) => o.v === snap) && <option value={snap}>{snap}</option>}
            </Select>
          </label>
          <label className="w-[340px] text-muted">
            对比基准
            <Select className="h-9 py-1 text-[12.5px]" value={base} onChange={(e) => setBase(e.target.value)}>
              <option value="">不对比</option>
              {options.filter((o) => o.v !== snap).map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}
            </Select>
          </label>
          <Button className="ml-auto" onClick={() => setEditing(true)}><Settings2 size={14} /> 区域与规则</Button>
        </div>
        <div className="mt-2 text-[11px] text-muted">每个不同的 ELF 都会自动存一份快照，构建目录被覆盖后仍然可以拿来对比。快照存在工作台数据目录，不占项目仓库。</div>
      </Card>

      <ErrorNote error={layout.error} />
      {layout.isLoading && <div className="flex items-center gap-2 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> 分析 ELF…</div>}
      {L && (
        <>
          <Card className="p-4">
            <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[12.5px]">
              <span className="text-[14px] font-semibold">{L.meta.label}</span>
              <span className="font-mono text-muted">{L.meta.elf} · {L.meta.sha}</span>
              <span>代码+只读 <b className="font-mono">{fmtBytes(L.totals.text)}</b></span>
              <span>已初始化变量 <b className="font-mono">{fmtBytes(L.totals.data)}</b></span>
              <span>零初始化 <b className="font-mono">{fmtBytes(L.totals.bss)}</b></span>
              <span className="text-muted">{L.func_count} 个函数 · {L.symbol_count - L.func_count} 个变量</span>
              {L.meta.source !== "release" && snap !== "current" && (
                <button className="ml-auto text-[11.5px] text-muted hover:text-red-600" onClick={() => confirm("删除这个快照？") && del.mutate(L.meta.sha, { onSuccess: () => setSnap("current") })}><Trash2 size={12} className="inline" /> 删除快照</button>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-4 text-[11px] text-muted">
              {LEGEND.map(([c, t]) => <span key={t} className="flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: c }} />{t}</span>)}
            </div>
            {!L.configured && (
              <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
                还没配置内存区域，下面是按地址粗分的结果，算不出占用率。点右上角「区域与规则」按芯片的 Flash / RAM / 零等待区边界填一下。
              </div>
            )}
          </Card>
          {diff.data && <DiffView d={diff.data} />}
          <ErrorNote error={diff.error} />
          <div className="space-y-3">
            {L.regions.map((r) => <RegionCard key={r.name} r={r} layout={L} />)}
          </div>
          <HotCard layout={L} />
          <LookupCard pid={pid} snap={snap} />
          <SymbolBrowser pid={pid} snap={snap} regions={L.regions.map((r) => r.name)} />
        </>
      )}
      {editing && <SettingsModal project={project} onClose={() => setEditing(false)} />}
    </div>
  );
}
