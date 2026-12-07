import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CircleDot, Download, Pause, Play, Plug, Square, Trash2, Unplug, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, dlUrl, type CanFrame, type CanNode } from "../api";
import { withConfirm } from "../lib/confirm";
import { Button, Card, Chip, Empty, ErrorNote, Input, Select, cx } from "../components/ui";

/* ------------------------------------------------------------------ 常量 */

const IFACES: [string, string][] = [
  ["sim", "模拟 CiA402 节点（虚拟总线）"],
  ["virtual", "虚拟总线（空）"],
  ["zlgcan", "ZLG（仅 Windows）"],
  ["pcan", "PCAN"],
  ["slcan", "slcan / CANable"],
  ["socketcan", "SocketCAN（Linux）"],
  ["custom", "自定义 python-can"],
];
const ZLG_TYPES: [number, string][] = [
  [41, "USBCANFD-200U"], [42, "USBCANFD-100U"], [43, "USBCANFD-MINI"], [76, "USBCANFD-400U"], [59, "USBCANFD-800U"],
  [4, "USBCAN-II / 2A"], [3, "USBCAN-I"], [31, "USBCAN-4E-U"],
];
const BITRATES = [125000, 250000, 500000, 800000, 1000000];
const DBITRATES = [1000000, 2000000, 4000000, 5000000, 8000000];
const NMT: Record<number, { label: string; cls: string }> = {
  0x00: { label: "Boot-up", cls: "bg-sky-50 text-sky-700" },
  0x04: { label: "Stopped", cls: "bg-stone-100 text-stone-600" },
  0x05: { label: "Operational", cls: "bg-emerald-50 text-emerald-700" },
  0x7f: { label: "Pre-operational", cls: "bg-amber-50 text-amber-700" },
};
const CIA402_STATES = ["Not ready to switch on", "Switch on disabled", "Ready to switch on", "Switched on", "Operation enabled", "Quick stop active", "Fault reaction active", "Fault"];
const SW_BITS = ["RTSO", "SO", "OE", "Fault", "VE", "QS", "SOD", "Warn", "MS", "Remote", "TR", "ILA"];
const KINDS = ["全部", "PDO", "SDO", "NMT", "心跳", "EMCY", "SYNC", "其他"];
const hex = (v: number, w = 3) => "0x" + v.toString(16).toUpperCase().padStart(w, "0");
const fmtRate = (r: number) => (r >= 1e6 ? `${r / 1e6}M` : `${r / 1e3}k`);

function parseIdFilter(s: string): ((id: number) => boolean) | null {
  const t = s.trim();
  if (!t) return null;
  const parts = t.split(/[,\s]+/).filter(Boolean).map((p) => {
    const [a, b] = p.split("-").map((x) => parseInt(x, 16));
    return b !== undefined && !isNaN(b) ? [a, b] : [a, a];
  });
  return (id) => parts.some(([a, b]) => id >= a && id <= b);
}

/* ------------------------------------------------------------------ 连接 */

function ConnectBar() {
  const qc = useQueryClient();
  const { data: st } = useQuery({ queryKey: ["can"], queryFn: api.canStatus, refetchInterval: 1000 });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const pid = projects.find((p) => p.focus)?.id ?? projects[0]?.id;
  const { data: edsList = [] } = useQuery({ queryKey: ["eds", pid], queryFn: () => api.canEds(pid!), enabled: !!pid });
  const [cfg, setCfg] = useState({
    interface: "sim", channel: "", bitrate: 1000000, fd: false, data_bitrate: 5000000, eds_path: "", sim_node_id: 1,
    zlg_device_type: 41, zlg_device_index: 0, zlg_channel: 0, zlg_libpath: "library/", zlg_resistance: true, extra: "{}",
  });
  // 默认 EDS：优先固件用的对象字典目录（.../od/），其次任意 .eds
  useEffect(() => {
    if (!cfg.eds_path && edsList.length) setCfg((c) => ({ ...c, eds_path: (edsList.find((e) => /\/od\/[^/]+\.eds$/i.test(e.rel)) ?? edsList.find((e) => /\.eds$/i.test(e.rel)) ?? edsList[0]).path }));
  }, [edsList, cfg.eds_path]);
  // 已经连着：表单显示实际使用的配置
  const synced = useRef(false);
  useEffect(() => {
    if (st?.open && !synced.current) {
      synced.current = true;
      const c = st.config as Record<string, unknown>;
      setCfg((old) => ({ ...old, ...Object.fromEntries(Object.entries(c).filter(([k]) => k in old && k !== "extra")), extra: JSON.stringify(c.extra ?? {}) }));
    }
    if (st && !st.open) synced.current = false;
  }, [st]);
  const set = (k: string, v: unknown) => setCfg((c) => ({ ...c, [k]: v }));
  const open = useMutation({
    mutationFn: () => {
      let extra = {};
      try {
        extra = JSON.parse(cfg.extra || "{}");
      } catch {
        throw new Error("自定义参数不是合法的 JSON");
      }
      return api.canOpen({ ...cfg, extra });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["can"] }),
  });
  const close = useMutation({ mutationFn: api.canClose, onSuccess: () => qc.invalidateQueries({ queryKey: ["can"] }) });
  const rec = useMutation({
    mutationFn: (fmt: string | null) => (fmt ? api.canRecordStart(fmt) : api.canRecordStop()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["can"] }),
  });
  const fault = useMutation({ mutationFn: () => api.canSimFault(0x2310) });
  const isOpen = !!st?.open;

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-end gap-3 text-[12px]">
        <label className="w-52">接口<Select value={cfg.interface} disabled={isOpen} onChange={(e) => set("interface", e.target.value)}>{IFACES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></label>
        {cfg.interface === "zlgcan" && (
          <>
            <label className="w-40">设备型号<Select value={cfg.zlg_device_type} disabled={isOpen} onChange={(e) => set("zlg_device_type", Number(e.target.value))}>{ZLG_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></label>
            <label className="w-20">通道<Select value={cfg.zlg_channel} disabled={isOpen} onChange={(e) => set("zlg_channel", Number(e.target.value))}>{[0, 1, 2, 3].map((n) => <option key={n} value={n}>CAN{n}</option>)}</Select></label>
            <label className="w-44">驱动库目录<Input value={cfg.zlg_libpath} disabled={isOpen} onChange={(e) => set("zlg_libpath", e.target.value)} /></label>
            <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={cfg.zlg_resistance} disabled={isOpen} onChange={(e) => set("zlg_resistance", e.target.checked)} />终端电阻</label>
          </>
        )}
        {["pcan", "slcan", "socketcan", "virtual", "custom"].includes(cfg.interface) && (
          <label className="w-40">通道<Input value={cfg.channel} disabled={isOpen} placeholder={cfg.interface === "pcan" ? "PCAN_USBBUS1" : cfg.interface === "slcan" ? "COM3 / /dev/tty.usbmodem*" : "can0"} onChange={(e) => set("channel", e.target.value)} /></label>
        )}
        {cfg.interface === "custom" && (
          <label className="w-64">参数（JSON，含 interface）<Input className="font-mono" value={cfg.extra} disabled={isOpen} onChange={(e) => set("extra", e.target.value)} /></label>
        )}
        <label className="w-24">仲裁段<Select value={cfg.bitrate} disabled={isOpen} onChange={(e) => set("bitrate", Number(e.target.value))}>{BITRATES.map((b) => <option key={b} value={b}>{fmtRate(b)}</option>)}</Select></label>
        <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={cfg.fd} disabled={isOpen} onChange={(e) => set("fd", e.target.checked)} />CAN FD</label>
        {cfg.fd && <label className="w-24">数据段<Select value={cfg.data_bitrate} disabled={isOpen} onChange={(e) => set("data_bitrate", Number(e.target.value))}>{DBITRATES.map((b) => <option key={b} value={b}>{fmtRate(b)}</option>)}</Select></label>}
        <label className="min-w-56 flex-1">
          EDS（解码用，模拟节点必须）
          <Select value={cfg.eds_path} disabled={isOpen} onChange={(e) => set("eds_path", e.target.value)}>
            <option value="">不用 EDS</option>
            {edsList.map((e) => <option key={e.path} value={e.path}>{e.rel}</option>)}
          </Select>
        </label>
        {isOpen ? (
          <Button variant="danger" onClick={() => close.mutate()}><Unplug size={14} /> 断开</Button>
        ) : (
          <Button variant="primary" disabled={open.isPending} onClick={() => open.mutate()}><Plug size={14} /> 连接</Button>
        )}
      </div>
      <ErrorNote error={open.error || close.error || rec.error || fault.error} />
      {isOpen && st && (
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-3 text-[12px]">
          <span className="flex items-center gap-1.5 font-medium text-emerald-700"><span className="h-2 w-2 rounded-full bg-emerald-500" />{IFACES.find(([k]) => k === st.config.interface)?.[1]} · {fmtRate(st.config.bitrate)}{st.config.fd ? ` / ${fmtRate(st.config.data_bitrate)}` : ""}</span>
          <span className="text-muted">EDS：{st.eds || "无"}</span>
          <span>{st.fps} 帧/秒</span>
          <span className={cx(st.load > 70 && "font-semibold text-red-600", st.load > 40 && st.load <= 70 && "text-amber-700")}>负载 {st.load}%</span>
          <span className="text-muted">收 {st.rx} · 发 {st.tx}</span>
          {st.errors > 0 && <span className="text-red-600">错误帧 {st.errors}</span>}
          <span className="ml-auto flex items-center gap-2">
            {st.sim && <Button size="sm" onClick={() => fault.mutate()} title="让模拟节点进入故障并发 EMCY 0x2310"><Zap size={13} /> 注入故障</Button>}
            {st.recording ? (
              <Button size="sm" variant="danger" onClick={() => rec.mutate(null)}><Square size={12} /> 停止录制 {st.recording}</Button>
            ) : (
              <>
                <Button size="sm" onClick={() => rec.mutate("asc")}><CircleDot size={13} className="text-red-500" /> 录制 .asc</Button>
                <Button size="sm" onClick={() => rec.mutate("blf")}><CircleDot size={13} className="text-red-500" /> .blf</Button>
              </>
            )}
          </span>
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ 报文追踪 */

function Trace() {
  const [frames, setFrames] = useState<CanFrame[]>([]);
  const [paused, setPaused] = useState(false);
  const [idf, setIdf] = useState("");
  const [kind, setKind] = useState("全部");
  const [follow, setFollow] = useState(true);
  const cursor = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const r = await api.canFrames(cursor.current);
        if (r.seq < cursor.current) cursor.current = 0; // 重新连接后序号归零
        if (!stop && r.frames.length) {
          cursor.current = r.frames[r.frames.length - 1].seq;
          if (!pausedRef.current) setFrames((f) => [...f, ...r.frames].slice(-5000));
        }
      } catch { /* 下次再试 */ }
      if (!stop) timer = setTimeout(tick, 300);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, []);

  const idFn = useMemo(() => parseIdFilter(idf), [idf]);
  const shown = useMemo(() => {
    const k = (f: CanFrame) => (kind === "全部" ? true : kind === "PDO" ? /PDO/.test(f.dec.kind) : kind === "SDO" ? f.dec.kind.startsWith("SDO") : f.dec.kind === kind);
    return frames.filter((f) => (!idFn || idFn(f.id)) && k(f)).slice(-600);
  }, [frames, idFn, kind]);

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, follow]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-[12px]">
        <div className="w-56"><Input className="h-8 font-mono" placeholder="ID 过滤：181, 580-5FF" value={idf} onChange={(e) => setIdf(e.target.value)} /></div>
        <div className="flex gap-1 rounded-lg bg-stone-100 p-1">
          {KINDS.map((k) => <button key={k} onClick={() => setKind(k)} className={cx("rounded-md px-2 py-0.5", kind === k ? "bg-white font-medium shadow-sm" : "text-muted")}>{k}</button>)}
        </div>
        <Button size="sm" onClick={() => setPaused(!paused)}>{paused ? <Play size={13} /> : <Pause size={13} />}{paused ? "继续" : "暂停"}</Button>
        <Button size="sm" onClick={() => setFrames([])}><Trash2 size={13} /> 清空</Button>
        <label className="flex items-center gap-1 text-muted"><input type="checkbox" className="accent-accent" checked={follow} onChange={(e) => setFollow(e.target.checked)} />跟随最新</label>
        <span className="ml-auto text-muted">显示 {shown.length} / 缓存 {frames.length} 帧</span>
      </div>
      <div ref={box} className="min-h-0 flex-1 overflow-y-auto">
        {shown.length === 0 ? (
          <Empty title="没有报文" hint="连接后这里实时显示收发的报文；模拟节点连接后先发 NMT 启动才会有 PDO。" />
        ) : (
          <table className="w-full font-mono text-[11.5px]">
            <thead className="sticky top-0 bg-stone-50 text-left font-sans text-[11px] text-muted">
              <tr>
                <th className="px-3 py-1.5 font-medium">时间(s)</th><th className="px-1 font-medium">方向</th><th className="px-1 font-medium">ID</th>
                <th className="px-1 font-medium">长度</th><th className="px-1 font-medium">数据</th><th className="px-1 font-medium">类型</th><th className="px-1 font-medium">节点</th><th className="px-1 font-medium">解码</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((f) => (
                <tr key={f.seq} className={cx("border-t border-line/60", f.dir === "tx" && "bg-sky-50/40", f.err && "bg-red-50")}>
                  <td className="px-3 py-0.5 text-muted">{f.t.toFixed(4)}</td>
                  <td className={cx("px-1", f.dir === "tx" ? "text-sky-700" : "text-muted")}>{f.dir === "tx" ? "发" : "收"}</td>
                  <td className="px-1">{hex(f.id, f.ext ? 8 : 3)}{f.fd && <span className="ml-1 font-sans text-[9px] text-violet-600">FD{f.brs ? "·BRS" : ""}</span>}</td>
                  <td className="px-1">{f.len}</td>
                  <td className="whitespace-nowrap px-1">{f.data}</td>
                  <td className="whitespace-nowrap px-1 font-sans">{f.dec.kind}</td>
                  <td className="px-1">{f.dec.node ?? ""}</td>
                  <td className="px-1 font-sans text-stone-700">{f.dec.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 按 ID 汇总 */

function IdTable() {
  const { data = [] } = useQuery({ queryKey: ["canIds"], queryFn: api.canIds, refetchInterval: 1000 });
  if (!data.length) return <Empty title="还没有报文" />;
  return (
    <div className="h-full overflow-y-auto">
      <table className="w-full text-[12px]">
        <thead className="sticky top-0 bg-stone-50 text-left text-[11px] text-muted">
          <tr><th className="px-3 py-1.5 font-medium">ID</th><th className="px-2 font-medium">方向</th><th className="px-2 font-medium">次数</th><th className="px-2 font-medium">周期</th><th className="px-2 font-medium">最新数据</th><th className="px-2 font-medium">解码</th></tr>
        </thead>
        <tbody>
          {data.map((r) => (
            <tr key={`${r.id}-${r.dir}`} className="border-t border-line align-top">
              <td className="px-3 py-1 font-mono">{hex(r.id, r.ext ? 8 : 3)}</td>
              <td className={cx("px-2 py-1", r.dir === "tx" ? "text-sky-700" : "text-muted")}>{r.dir === "tx" ? "发" : "收"}</td>
              <td className="px-2 py-1 font-mono">{r.count}</td>
              <td className="px-2 py-1 font-mono">{r.period_ms === null ? "—" : `${r.period_ms.toFixed(1)} ms`}</td>
              <td className="whitespace-nowrap px-2 py-1 font-mono">{r.data}</td>
              <td className="px-2 py-1 text-stone-700"><span className="mr-1 text-muted">[{r.dec.kind}]</span>{r.dec.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ 节点 */

function NodeCard({ n, uptime }: { n: CanNode; uptime: number }) {
  const qc = useQueryClient();
  const [err, setErr] = useState<unknown>(null);
  const nmt = NMT[n.nmt ?? -1];
  const hbAge = n.last_hb !== undefined ? uptime - n.last_hb : undefined;
  const act = async (f: (c: boolean) => Promise<unknown>) => {
    setErr(null);
    try {
      await withConfirm(f);
      qc.invalidateQueries({ queryKey: ["can"] });
    } catch (e) {
      setErr(e);
    }
  };
  const cw = (v: number) => act((c) => api.canSdo({ node_id: n.node, index: 0x6040, sub: 0, value: String(v), confirm: c }));
  return (
    <Card className="p-4">
      <div className="flex items-center gap-2">
        <span className="text-[16px] font-bold">节点 {n.node}</span>
        {nmt && <Chip className={nmt.cls}>{nmt.label}</Chip>}
        {hbAge !== undefined && <span className={cx("text-[11px]", hbAge > 2 ? "text-red-600" : "text-muted")}>心跳 {hbAge.toFixed(1)} s 前</span>}
        {n.error_register ? <Chip className="bg-red-50 text-red-700">错误寄存器 0x{n.error_register.toString(16).toUpperCase()}</Chip> : null}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5 text-[12px]">
        <span className="text-muted">NMT：</span>
        <Button size="sm" onClick={() => act((c) => api.canNmt(n.node, 0x01, c))}>启动</Button>
        <Button size="sm" onClick={() => act((c) => api.canNmt(n.node, 0x80, c))}>预操作</Button>
        <Button size="sm" onClick={() => act((c) => api.canNmt(n.node, 0x02, c))}>停止</Button>
        <Button size="sm" onClick={() => act((c) => api.canNmt(n.node, 0x81, c))}>复位节点</Button>
        <Button size="sm" onClick={() => act((c) => api.canNmt(n.node, 0x82, c))}>复位通信</Button>
      </div>

      <div className="mt-4 text-[12px] font-semibold">CiA 402 状态机</div>
      {n.statusword === undefined ? (
        <div className="mt-1 text-[12px] text-muted">还没收到状态字（TPDO 或 SDO 读 0x6041 后显示）</div>
      ) : (
        <>
          <div className="mt-2 flex flex-wrap gap-1">
            {CIA402_STATES.map((s) => (
              <span key={s} className={cx("rounded-md border px-2 py-1 text-[11px]", s === n.cia402 ? (s.startsWith("Fault") ? "border-red-400 bg-red-50 font-semibold text-red-700" : s === "Operation enabled" ? "border-emerald-400 bg-emerald-50 font-semibold text-emerald-700" : "border-accent bg-accent-soft font-semibold") : "border-line text-muted")}>
                {s}
              </span>
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2 font-mono text-[11px]">
            <span className="font-sans text-muted">状态字 0x{n.statusword.toString(16).toUpperCase().padStart(4, "0")}</span>
            {SW_BITS.map((b, i) => (
              <span key={b} title={`bit${i}`} className={cx("rounded px-1", (n.statusword! >> i) & 1 ? "bg-ink text-white" : "bg-stone-100 text-stone-400")}>{b}</span>
            ))}
            {n.mode !== undefined && <span className="ml-2 font-sans text-muted">模式 {n.mode > 127 ? n.mode - 256 : n.mode}</span>}
          </div>
        </>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[12px]">
        <span className="text-muted">控制字（SDO 写 0x6040，需确认）：</span>
        <Button size="sm" onClick={() => cw(0x06)}>Shutdown 6</Button>
        <Button size="sm" onClick={() => cw(0x07)}>Switch on 7</Button>
        <Button size="sm" onClick={() => cw(0x0f)}>Enable 0x0F</Button>
        <Button size="sm" onClick={() => cw(0x00)}>Disable voltage 0</Button>
        <Button size="sm" onClick={() => cw(0x02)}>Quick stop 2</Button>
        <Button size="sm" onClick={() => cw(0x80)}>故障复位 0x80</Button>
      </div>
      <ErrorNote error={err} />
      {n.emcy.length > 0 && (
        <div className="mt-3">
          <div className="text-[12px] font-semibold">紧急报文（EMCY）</div>
          <table className="mt-1 w-full text-[11.5px]">
            <tbody>
              {n.emcy.map((e, i) => (
                <tr key={i} className="border-t border-line">
                  <td className="py-0.5 pr-2 font-mono text-muted">{e.t.toFixed(2)}s</td>
                  <td className="py-0.5 pr-2 font-mono font-semibold">0x{e.code.toString(16).toUpperCase().padStart(4, "0")}</td>
                  <td className="py-0.5 pr-2">{e.code === 0 ? "错误清除" : e.class}</td>
                  <td className="py-0.5 font-mono text-muted">寄存器 0x{e.reg.toString(16).toUpperCase()} · {e.data}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function Nodes() {
  const { data: st } = useQuery({ queryKey: ["can"], queryFn: api.canStatus, refetchInterval: 1000 });
  if (!st?.nodes.length) return <Empty title="还没发现节点" hint="收到心跳、EMCY 或 PDO 后出现在这里。" />;
  return (
    <div className="h-full space-y-4 overflow-y-auto p-4">
      <div className="flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
        <AlertTriangle size={14} className="mt-0.5 shrink-0" /> 启动节点、写控制字会让真实电机通电动作。每次都会弹窗确认；请先确认负载安全、急停可用。
      </div>
      {st.nodes.map((n) => <NodeCard key={n.node} n={n} uptime={st.uptime} />)}
    </div>
  );
}

/* ------------------------------------------------------------------ SDO */

function Sdo() {
  const { data: od = [] } = useQuery({ queryKey: ["canOd"], queryFn: api.canOd });
  const [node, setNode] = useState(1);
  const [q, setQ] = useState("6041");
  const [value, setValue] = useState("");
  const [hist, setHist] = useState<{ t: string; op: string; text: string; ok: boolean }[]>([]);
  const parsed = useMemo(() => {
    const m = q.trim().match(/^(?:0x)?([0-9a-f]{1,4})(?:[:.\s](?:0x)?([0-9a-f]{1,2}))?$/i);
    if (m) return { index: parseInt(m[1], 16), sub: m[2] ? parseInt(m[2], 16) : 0 };
    const hit = od.find((o) => o.name.toLowerCase().includes(q.trim().toLowerCase()));
    return hit ? { index: hit.index, sub: hit.sub } : null;
  }, [q, od]);
  const entry = parsed && od.find((o) => o.index === parsed.index && o.sub === parsed.sub);
  const matches = q.trim() && !/^(0x)?[0-9a-f]{1,4}/i.test(q.trim()) ? od.filter((o) => o.name.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 8) : [];
  const run = async (write: boolean) => {
    if (!parsed) return;
    const tag = `${node}:0x${parsed.index.toString(16).toUpperCase().padStart(4, "0")}:${parsed.sub}`;
    try {
      const r = await withConfirm((c) => api.canSdo({ node_id: node, ...parsed, ...(write ? { value } : {}), confirm: c }));
      if (r) setHist((h) => [{ t: new Date().toLocaleTimeString(), op: `${write ? "写" : "读"} ${tag}`, text: `${r.name} = ${String(r.value)}${r.note ? `（${r.note}）` : ""} [${r.raw}]`, ok: true }, ...h].slice(0, 50));
    } catch (e) {
      setHist((h) => [{ t: new Date().toLocaleTimeString(), op: `${write ? "写" : "读"} ${tag}`, text: e instanceof Error ? e.message : String(e), ok: false }, ...h].slice(0, 50));
    }
  };
  return (
    <div className="h-full overflow-y-auto p-4">
      <div className="flex flex-wrap items-end gap-2 text-[12px]">
        <label className="w-20">节点<Input type="number" value={node} onChange={(e) => setNode(Number(e.target.value) || 1)} /></label>
        <label className="relative w-80">
          对象（索引:子索引 或 名字）
          <Input className="font-mono" value={q} onChange={(e) => setQ(e.target.value)} placeholder="6041 / 6064:0 / Statusword" />
          {matches.length > 0 && (
            <div className="absolute left-0 right-0 top-full z-10 mt-1 rounded-lg border border-line bg-white py-1 shadow">
              {matches.map((m) => (
                <button key={`${m.index}-${m.sub}`} onClick={() => setQ(`${m.index.toString(16).toUpperCase()}:${m.sub}`)} className="block w-full px-3 py-1 text-left hover:bg-stone-50">
                  <span className="font-mono">{m.index.toString(16).toUpperCase()}:{m.sub}</span> {m.name}
                </button>
              ))}
            </div>
          )}
        </label>
        <Button onClick={() => run(false)} disabled={!parsed}>读</Button>
        <label className="w-40">写入值<Input className="font-mono" value={value} onChange={(e) => setValue(e.target.value)} placeholder="15 / 0x0F" /></label>
        <Button variant="primary" onClick={() => run(true)} disabled={!parsed || !value.trim()}>写</Button>
      </div>
      <div className="mt-2 text-[12px] text-muted">
        {parsed ? <>0x{parsed.index.toString(16).toUpperCase().padStart(4, "0")}:{parsed.sub} {entry ? `${entry.name}（${entry.access}）` : "（EDS 里没有）"}</> : "输入索引或名字"}
      </div>
      <table className="mt-3 w-full text-[12px]">
        <tbody>
          {hist.map((h, i) => (
            <tr key={i} className="border-t border-line">
              <td className="py-1 pr-2 font-mono text-muted">{h.t}</td>
              <td className="py-1 pr-2 font-mono">{h.op}</td>
              <td className={cx("py-1", !h.ok && "text-red-600")}>{h.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ 发送 */

function Send() {
  const qc = useQueryClient();
  const { data: st } = useQuery({ queryKey: ["can"], queryFn: api.canStatus, refetchInterval: 1000 });
  const [f, setF] = useState({ id: "123", data: "11 22 33 44", ext: false, fd: false, brs: false, period: "" });
  const [err, setErr] = useState<unknown>(null);
  const [ok, setOk] = useState("");
  const send = async () => {
    setErr(null);
    setOk("");
    try {
      const r = await withConfirm((c) => api.canSend({ id: parseInt(f.id, 16), data: f.data, ext: f.ext, fd: f.fd, brs: f.brs, period_ms: f.period ? Number(f.period) : undefined, confirm: c }));
      if (r) setOk(r.periodic_id ? "已开始周期发送" : "已发送");
      qc.invalidateQueries({ queryKey: ["can"] });
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <div className="h-full overflow-y-auto p-4">
      <div className="flex flex-wrap items-end gap-2 text-[12px]">
        <label className="w-28">ID（hex）<Input className="font-mono" value={f.id} onChange={(e) => setF({ ...f, id: e.target.value })} /></label>
        <label className="w-80">数据（hex）<Input className="font-mono" value={f.data} onChange={(e) => setF({ ...f, data: e.target.value })} /></label>
        <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={f.ext} onChange={(e) => setF({ ...f, ext: e.target.checked })} />扩展帧</label>
        <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={f.fd} onChange={(e) => setF({ ...f, fd: e.target.checked })} />FD</label>
        {f.fd && <label className="flex items-center gap-1 pb-2"><input type="checkbox" className="accent-accent" checked={f.brs} onChange={(e) => setF({ ...f, brs: e.target.checked })} />BRS</label>}
        <label className="w-28">周期 ms（空=单次）<Input value={f.period} onChange={(e) => setF({ ...f, period: e.target.value })} /></label>
        <Button variant="primary" onClick={send}>发送</Button>
        {ok && <span className="pb-2 text-emerald-700">{ok}</span>}
      </div>
      <ErrorNote error={err} />
      <div className="mt-2 text-[11px] text-muted">NMT 启动 / 复位、RPDO、写控制字等目标值的 SDO 会先弹窗确认。</div>
      {!!st?.periodic.length && (
        <table className="mt-4 w-full text-[12px]">
          <thead className="text-left text-[11px] text-muted"><tr><th className="py-1 font-medium">周期任务</th><th className="font-medium">ID</th><th className="font-medium">数据</th><th className="font-medium">周期</th><th /></tr></thead>
          <tbody>
            {st.periodic.map((p) => (
              <tr key={p.id} className="border-t border-line font-mono">
                <td className="py-1">{p.id}</td><td>{hex(p.can_id)}</td><td>{p.data}</td><td>{p.period_ms} ms</td>
                <td className="text-right"><Button size="sm" variant="danger" onClick={async () => { await api.canStopPeriodic(p.id); qc.invalidateQueries({ queryKey: ["can"] }); }}>停止</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Logs() {
  const { data = [] } = useQuery({ queryKey: ["canLogs"], queryFn: api.canLogs, refetchInterval: 3000 });
  if (!data.length) return <Empty title="还没有录制文件" hint="连接后点「录制 .asc / .blf」。文件能用 CANoe、python-can 打开，之后「数据回放」也会用到。" />;
  return (
    <div className="h-full overflow-y-auto p-4">
      <table className="w-full text-[12.5px]">
        <tbody>
          {data.map((l) => (
            <tr key={l.name} className="border-t border-line">
              <td className="py-1.5 font-mono">{l.name}</td>
              <td className="text-muted">{(l.size / 1024).toFixed(1)} KB</td>
              <td className="text-muted">{new Date(l.mtime * 1000).toLocaleString("zh-CN")}</td>
              <td className="text-right"><a className="inline-flex items-center gap-1 text-accent hover:underline" href={dlUrl(`/api/can/logs/${encodeURIComponent(l.name)}`)} download><Download size={13} />下载</a></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ 页面 */

const TABS: [string, string][] = [["trace", "报文"], ["ids", "按 ID"], ["nodes", "CANopen 节点"], ["sdo", "SDO"], ["send", "发送"], ["logs", "录制文件"]];

export default function Can() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") || "trace";
  const setTab = (t: string) => setParams({ tab: t }, { replace: true });
  const { data: st } = useQuery({ queryKey: ["can"], queryFn: api.canStatus, refetchInterval: 1000 });
  return (
    <div className="flex h-full flex-col gap-4 px-8 py-6">
      <div>
        <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Analysis / CAN</div>
        <h1 className="mt-1 text-[24px] font-bold">CAN 分析</h1>
      </div>
      <ConnectBar />
      <Card className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 gap-5 border-b border-line px-4 text-[13px]">
          {TABS.map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)} className={cx("-mb-px border-b-2 py-2.5", tab === k ? "border-accent font-semibold" : "border-transparent text-muted hover:text-ink")}>
              {l}
              {k === "nodes" && st?.nodes.length ? <span className="ml-1 text-[11px] text-muted">{st.nodes.length}</span> : null}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1">
          {tab === "trace" && <Trace />}
          {tab === "ids" && <IdTable />}
          {tab === "nodes" && <Nodes />}
          {tab === "sdo" && <Sdo />}
          {tab === "send" && <Send />}
          {tab === "logs" && <Logs />}
        </div>
      </Card>
    </div>
  );
}
