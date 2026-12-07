import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownToLine, Binary, Download, Eraser, Keyboard, Loader2, Pencil, Plug, RefreshCw, Send, Sparkles, SquareTerminal, Timer, Trash2, X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, dlUrl, type Project, type TermConfig, type TermSession } from "../api";
import { Button, Card, Empty, ErrorNote, Input, Modal, Select, Textarea, cx } from "../components/ui";
import {
  TermBuffer, b64ToBytes, keyToSeq, levelOf, parseMacros, toAscii, toHex, type Dir, type HexRow, type Line, type Span,
} from "../lib/termBuffer";

/* ------------------------------------------------------------------ 常量与本地设置 */

const BAUDS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 2000000, 2500000, 3000000];
const KINDS: [TermConfig["kind"], string][] = [["sim", "模拟"], ["serial", "串口"], ["rtt", "J-Link RTT"], ["tcp", "TCP"]];
const ENCODINGS: [string, string][] = [["utf-8", "UTF-8"], ["gbk", "GBK"], ["latin1", "Latin-1"]];
const EOLS: [string, string][] = [["\r\n", "CRLF"], ["\n", "LF"], ["\r", "CR"], ["", "无"]];
const STATE: Record<TermSession["state"], { label: string; dot: string }> = {
  connecting: { label: "连接中", dot: "bg-stone-300" },
  open: { label: "已连接", dot: "bg-emerald-500" },
  reconnecting: { label: "重连中", dot: "bg-amber-500 animate-pulse" },
  closed: { label: "已关闭", dot: "bg-stone-300" },
  error: { label: "出错", dot: "bg-red-500" },
};
const ROW = 18;

function useLocal<T>(key: string, init: T) {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key);
      return s ? { ...init, ...JSON.parse(s) } : init;
    } catch {
      return init;
    }
  });
  useEffect(() => localStorage.setItem(key, JSON.stringify(v)), [key, v]);
  return [v, setV] as const;
}

const DEFAULT_CFG: TermConfig = {
  kind: "sim", name: "", port: "", baud: 115200, bytesize: 8, parity: "N", stopbits: 1, rtscts: false, xonxoff: false,
  dtr: true, rts: true, project_id: 0, rtt_channel: 0, host: "127.0.0.1", tcp_port: 19021, encoding: "utf-8", record: true, reconnect: true,
};

const fmtBytes = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
function fmtT(t: number) {
  const d = new Date(t * 1000);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

/* ------------------------------------------------------------------ 每个会话在浏览器里的状态（切换标签时保留） */

interface Client {
  buf: TermBuffer;
  raw: { t: number; dir: Dir; data: Uint8Array }[];
  rawBytes: number;
  seq: number;
  enc: string;
  cr: boolean;
}
const clients = new Map<string, Client>();
const RAW_CAP = 8 << 20;

function getClient(s: TermSession): Client {
  let c = clients.get(s.id);
  if (!c) {
    c = { buf: new TermBuffer({ encoding: s.cfg.encoding }), raw: [], rawBytes: 0, seq: 0, enc: s.cfg.encoding, cr: false };
    clients.set(s.id, c);
  }
  return c;
}

function feed(c: Client, t: number, dir: Dir, data: Uint8Array) {
  c.raw.push({ t, dir, data });
  c.rawBytes += data.length;
  while (c.rawBytes > RAW_CAP && c.raw.length > 1) c.rawBytes -= c.raw.shift()!.data.length;
  c.buf.feed(data, t, dir);
}

function rebuild(c: Client) {
  c.buf.reset({ encoding: c.enc, crIsNewline: c.cr });
  for (const r of c.raw) c.buf.feed(r.data, r.t, r.dir);
}

/* ------------------------------------------------------------------ 新建连接 */

function ConnectForm({ projects, onOpened }: { projects: Project[]; onOpened: (s: TermSession) => void }) {
  const [cfg, setCfg] = useLocal<TermConfig>("wb.term.cfg", DEFAULT_CFG);
  const set = <K extends keyof TermConfig>(k: K, v: TermConfig[K]) => setCfg((c) => ({ ...c, [k]: v }));
  const pid = cfg.project_id || projects.find((p) => p.focus)?.id || projects[0]?.id || 0;
  const ports = useQuery({ queryKey: ["termPorts"], queryFn: api.termPorts, enabled: cfg.kind === "serial" });
  const chans = useQuery({ queryKey: ["rttChans", pid], queryFn: () => api.termRttChannels(pid), enabled: cfg.kind === "rtt" && !!pid, retry: false });
  const proj = projects.find((p) => p.id === pid);
  const open = useMutation({ mutationFn: () => api.termOpen({ ...cfg, project_id: pid }), onSuccess: onOpened });

  return (
    <div className="space-y-2 text-[12px]">
      <div className="grid grid-cols-4 gap-0.5 rounded-lg bg-stone-100 p-0.5">
        {KINDS.map(([k, label]) => (
          <button key={k} onClick={() => set("kind", k)} className={cx("rounded-md py-1 text-[11.5px]", cfg.kind === k ? "bg-white font-medium shadow-sm" : "text-muted hover:text-ink")}>{label}</button>
        ))}
      </div>

      {cfg.kind === "sim" && <div className="rounded-lg bg-stone-50 px-2.5 py-2 text-[11px] leading-relaxed text-muted">模拟调试串口：开机信息、彩色周期日志、命令（help / status / jitter / log off / reboot …）、Tab 补全。没有板子时试界面用。</div>}

      {cfg.kind === "serial" && (
        <>
          <label className="block text-muted">串口
            <div className="mt-0.5 flex gap-1">
              <Input className="font-mono" list="term-ports" value={cfg.port} onChange={(e) => set("port", e.target.value)} placeholder={navigator.platform.startsWith("Win") ? "COM3" : "/dev/tty.usbserial-…"} />
              <Button size="sm" variant="ghost" title="刷新串口列表" onClick={() => ports.refetch()}><RefreshCw size={13} className={cx(ports.isFetching && "animate-spin")} /></Button>
            </div>
            <datalist id="term-ports">{ports.data?.map((p) => <option key={p.device} value={p.device}>{p.desc}{p.busy ? "（已打开）" : ""}</option>)}</datalist>
          </label>
          {ports.data && (
            <div className="max-h-24 overflow-y-auto rounded-lg border border-line">
              {ports.data.length === 0 && <div className="px-2 py-1.5 text-[11px] text-muted">后端主机上没有发现串口</div>}
              {ports.data.map((p) => (
                <button key={p.device} onClick={() => set("port", p.device)} className={cx("block w-full px-2 py-1 text-left hover:bg-stone-50", cfg.port === p.device && "bg-accent-soft")}>
                  <div className="truncate font-mono text-[11px]">{p.device}{p.busy && <span className="ml-1 text-amber-600">已打开</span>}</div>
                  <div className="truncate text-[10.5px] text-muted">{[p.desc, p.manufacturer, p.vid != null ? `${p.vid.toString(16).padStart(4, "0")}:${p.pid?.toString(16).padStart(4, "0")}` : ""].filter(Boolean).join(" · ")}</div>
                </button>
              ))}
            </div>
          )}
          <label className="block text-muted">波特率
            <Input className="mt-0.5 font-mono" list="term-bauds" type="number" value={cfg.baud} onChange={(e) => set("baud", Number(e.target.value))} />
            <datalist id="term-bauds">{BAUDS.map((b) => <option key={b} value={b} />)}</datalist>
          </label>
          <div className="grid grid-cols-3 gap-1">
            <label className="text-muted">数据位<Select value={cfg.bytesize} onChange={(e) => set("bytesize", Number(e.target.value))}>{[8, 7, 6, 5].map((v) => <option key={v}>{v}</option>)}</Select></label>
            <label className="text-muted">校验<Select value={cfg.parity} onChange={(e) => set("parity", e.target.value)}>{[["N", "无"], ["E", "偶"], ["O", "奇"], ["M", "Mark"], ["S", "Space"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></label>
            <label className="text-muted">停止位<Select value={cfg.stopbits} onChange={(e) => set("stopbits", Number(e.target.value))}>{[1, 1.5, 2].map((v) => <option key={v}>{v}</option>)}</Select></label>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
            <label className="flex items-center gap-1"><input type="checkbox" checked={cfg.rtscts} onChange={(e) => set("rtscts", e.target.checked)} />RTS/CTS</label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={cfg.xonxoff} onChange={(e) => set("xonxoff", e.target.checked)} />XON/XOFF</label>
            <label className="flex items-center gap-1" title="打开时的电平。有的板子把 DTR/RTS 接到了复位或 BOOT 脚"><input type="checkbox" checked={cfg.dtr} onChange={(e) => set("dtr", e.target.checked)} />DTR</label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={cfg.rts} onChange={(e) => set("rts", e.target.checked)} />RTS</label>
          </div>
          <div className="text-[10.5px] text-muted">也可以填 pyserial URL：rfc2217://主机:端口、socket://主机:端口</div>
        </>
      )}

      {cfg.kind === "rtt" && (
        <>
          <label className="block text-muted">项目（用它的硬件配置）
            <Select value={pid} onChange={(e) => set("project_id", Number(e.target.value))}>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>
          </label>
          <div className="text-[11px] text-muted">硬件后端：{proj?.hw_backend === "jlink" ? `J-Link ${proj.jlink_device}${proj.jlink_serial ? ` #${proj.jlink_serial}` : ""}` : "模拟（项目设置里可改成 J-Link）"}</div>
          <label className="block text-muted">通道
            <Select value={cfg.rtt_channel} onChange={(e) => set("rtt_channel", Number(e.target.value))}>
              {(chans.data ?? [{ index: 0, name: "Terminal" }]).map((c) => <option key={c.index} value={c.index}>{c.index} · {c.name || "（无名）"}</option>)}
            </Select>
          </label>
          {chans.error && <ErrorNote error={chans.error} />}
          {cfg.rtt_channel !== 0 && <div className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">非 0 通道通常是二进制数据（比如 J-Scope 波形），建议用十六进制显示；RTT 数据读走就没了，会和 J-Scope 抢数据。</div>}
          <div className="text-[10.5px] text-muted">和测试 agent 共用同一个 J-Link 连接，通道 0 的输出两边都能收到。</div>
        </>
      )}

      {cfg.kind === "tcp" && (
        <>
          <div className="grid grid-cols-[1fr_80px] gap-1">
            <label className="text-muted">主机<Input className="font-mono" value={cfg.host} onChange={(e) => set("host", e.target.value)} /></label>
            <label className="text-muted">端口<Input className="font-mono" type="number" value={cfg.tcp_port} onChange={(e) => set("tcp_port", Number(e.target.value))} /></label>
          </div>
          <div className="text-[10.5px] leading-relaxed text-muted">串口服务器 / ser2net；或者 J-Link RTT Telnet：Ozone、RTT Viewer、JLinkGDBServer 开着时连 19021，不和它们抢 J-Link。</div>
        </>
      )}

      <div className="grid grid-cols-2 gap-1">
        <label className="text-muted">名称（可选）<Input value={cfg.name} onChange={(e) => set("name", e.target.value)} placeholder="调试口" /></label>
        <label className="text-muted">编码<Select value={cfg.encoding} onChange={(e) => set("encoding", e.target.value)}>{ENCODINGS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></label>
      </div>
      <div className="flex gap-3 text-muted">
        <label className="flex items-center gap-1"><input type="checkbox" checked={cfg.record} onChange={(e) => set("record", e.target.checked)} />记录到日志文件</label>
        {cfg.kind !== "sim" && <label className="flex items-center gap-1"><input type="checkbox" checked={cfg.reconnect} onChange={(e) => set("reconnect", e.target.checked)} />断线重连</label>}
      </div>
      <Button variant="primary" className="w-full" disabled={open.isPending || (cfg.kind === "serial" && !cfg.port)} onClick={() => open.mutate()}>
        {open.isPending ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />} 打开
      </Button>
      <ErrorNote error={open.error} />
    </div>
  );
}

/* ------------------------------------------------------------------ 行渲染 */

function makeMatcher(q: string): ((s: string) => boolean) & { re?: RegExp } {
  const t = q.trim();
  if (!t) return Object.assign(() => true, {});
  let re: RegExp;
  const m = /^\/(.+)\/([a-z]*)$/.exec(t);
  try {
    re = m ? new RegExp(m[1], m[2].replace("g", "") + "g") : new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  } catch {
    re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  }
  const fn = (s: string) => {
    re.lastIndex = 0;
    return re.test(s);
  };
  return Object.assign(fn, { re });
}

function highlight(text: string, re?: RegExp) {
  if (!re || !text) return text;
  re.lastIndex = 0;
  const out: (string | React.ReactElement)[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) && k < 50) {
    if (m[0] === "") { re.lastIndex++; continue; }
    out.push(text.slice(last, m.index), <mark key={k++} className="rounded-sm bg-[#e4572e]/80 text-white">{m[0]}</mark>);
    last = m.index + m[0].length;
  }
  if (!out.length) return text;
  out.push(text.slice(last));
  return out;
}

function SpanView({ s, re }: { s: Span; re?: RegExp }) {
  if (!s.fg && !s.bg && !s.bold && !s.dim && !s.ul) return <>{highlight(s.text, re)}</>;
  return (
    <span style={{ color: s.fg, background: s.bg, fontWeight: s.bold ? 600 : undefined, opacity: s.dim ? 0.65 : undefined, textDecoration: s.ul ? "underline" : undefined }}>
      {highlight(s.text, re)}
    </span>
  );
}

function LineView({ l, showTime, level, re, live }: { l: Line; showTime: boolean; level: boolean; re?: RegExp; live?: boolean }) {
  const lv = level && l.dir === "rx" && !l.colored ? levelOf(l.text) : null;
  return (
    <div className={cx("flex whitespace-pre", lv === "E" && "text-[#f47067]", lv === "W" && "text-[#e6c24f]", l.dir === "sys" && "text-[#7d8590] italic")} style={{ height: ROW, lineHeight: `${ROW}px` }}>
      {showTime && <span className="w-[104px] shrink-0 select-none text-[#5c6570]">{fmtT(l.t)}</span>}
      {l.dir === "tx" ? (
        <span className="text-[#f0a080]"><span className="select-none">» </span>{highlight(l.text, re)}</span>
      ) : l.dir === "sys" ? (
        <span>— {l.text} —</span>
      ) : (
        <span>{l.spans.map((s, i) => <SpanView key={i} s={s} re={re} />)}{live && <span className="ml-px inline-block h-[13px] w-[7px] translate-y-[2px] animate-pulse bg-[#d1d7e0]/60" />}</span>
      )}
    </div>
  );
}

function HexView({ r, showTime }: { r: HexRow; showTime: boolean }) {
  return (
    <div className={cx("flex whitespace-pre", r.dir === "tx" && "text-[#f0a080]", r.dir === "sys" && "italic text-[#7d8590]")} style={{ height: ROW, lineHeight: `${ROW}px` }}>
      {showTime && <span className="w-[104px] shrink-0 select-none text-[#5c6570]">{r.off === 0 || r.dir === "sys" ? fmtT(r.t) : ""}</span>}
      {r.dir === "sys" ? <span>— {r.text} —</span> : (
        <>
          <span className="w-[22px] shrink-0 select-none text-[#5c6570]">{r.off === 0 ? (r.dir === "tx" ? "»" : "«") : ""}</span>
          <span className="w-[44px] shrink-0 select-none text-[#5c6570]">{r.off.toString(16).toUpperCase().padStart(4, "0")}</span>
          <span className="w-[392px] shrink-0">{toHex(r.bytes)}</span>
          <span className="text-[#9aa4b0]">{toAscii(r.bytes)}</span>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 终端视图 */

interface ViewOpts {
  mode: "text" | "hex";
  showTime: boolean;
  showTx: boolean;
  level: boolean;
  eol: string;
  hexSend: boolean;
  escapes: boolean;
  enterKey: string;
}
const DEFAULT_VIEW: ViewOpts = { mode: "text", showTime: true, showTx: true, level: true, eol: "\r\n", hexSend: false, escapes: false, enterKey: "\r" };

function TermView({ sess, project }: { sess: TermSession; project?: Project }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const c = getClient(sess);
  const [, setTick] = useState(0);
  const [opts, setOpts] = useLocal<ViewOpts>("wb.term.view", DEFAULT_VIEW);
  const setO = <K extends keyof ViewOpts>(k: K, v: ViewOpts[K]) => setOpts((o) => ({ ...o, [k]: v }));
  const [enc, setEnc] = useState(c.enc);
  const [cr, setCr] = useState(c.cr);
  const [query, setQuery] = useState("");
  const [onlyMatch, setOnlyMatch] = useState(false);
  const [follow, setFollow] = useState(true);
  const [raw, setRaw] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [live, setLive] = useState({ state: sess.state, error: sess.error });

  // ---------------- 轮询
  useEffect(() => {
    let stop = false;
    let timer = 0;
    const pull = async () => {
      try {
        let more = true;
        let n = 0;
        while (more && !stop && n++ < 8) {
          const r = await api.termData(sess.id, c.seq);
          if (r.gap) feed(c, Date.now() / 1000, "sys", new TextEncoder().encode("部分早期数据已超出后端缓存"));
          for (const ch of r.chunks) feed(c, ch.t, ch.dir, b64ToBytes(ch.b64));
          c.seq = r.seq;
          more = r.more;
          setLive((l) => (l.state === r.state && l.error === r.error ? l : { state: r.state, error: r.error }));
          if (r.chunks.length) setTick((v) => v + 1);
        }
        setErr(null);
      } catch (e) {
        setErr(e);
      }
      if (!stop) timer = window.setTimeout(pull, 150);
    };
    pull();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [sess.id, c]);

  useEffect(() => {
    if (enc !== c.enc || cr !== c.cr) {
      c.enc = enc;
      c.cr = cr;
      rebuild(c);
      setTick((v) => v + 1);
    }
  }, [enc, cr, c]);

  // ---------------- 行列表（过滤）
  const matcher = useMemo(() => makeMatcher(query), [query]);
  const re = query.trim() ? matcher.re : undefined;
  const cur = c.buf.current();
  const rows: (Line | HexRow)[] = useMemo(() => {
    if (opts.mode === "hex") return c.buf.hex.filter((r) => opts.showTx || r.dir !== "tx");
    let ls: Line[] = c.buf.lines;
    if (!opts.showTx) ls = ls.filter((l) => l.dir !== "tx");
    if (onlyMatch && re) ls = ls.filter((l) => matcher(l.text));
    return ls;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.buf.version, opts.mode, opts.showTx, onlyMatch, re, matcher]);
  const showCur = opts.mode === "text" && cur && !(onlyMatch && re && !matcher(cur.text));
  const total = rows.length + (showCur ? 1 : 0);
  const matchCount = useMemo(() => (re && opts.mode === "text" ? c.buf.lines.reduce((n, l) => n + (matcher(l.text) ? 1 : 0), 0) : 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [c.buf.version, re, matcher, opts.mode]);

  // ---------------- 虚拟滚动
  const box = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, h: 600 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScroll((s) => ({ ...s, h: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  });
  const onScroll = () => {
    const el = box.current!;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < ROW * 2;
    if (atBottom !== follow) setFollow(atBottom);
    setScroll({ top: el.scrollTop, h: el.clientHeight });
  };
  const first = Math.max(0, Math.floor(scroll.top / ROW) - 30);
  const last = Math.min(total, Math.ceil((scroll.top + scroll.h) / ROW) + 30);
  const visible = rows.slice(first, Math.min(last, rows.length));

  // ---------------- 发送
  const send = useCallback(async (body: Parameters<typeof api.termSend>[1]) => {
    try {
      await api.termSend(sess.id, { encoding: enc, ...body });
      setErr(null);
      setFollow(true);
    } catch (e) {
      setErr(e);
    }
  }, [sess.id, enc]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!raw) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && window.getSelection()?.toString()) return; // 有选区时复制
    const seq = keyToSeq(e, opts.enterKey);
    if (seq === null) return;
    e.preventDefault();
    send({ text: seq });
  };

  const control = useMutation({
    mutationFn: (b: { dtr?: boolean; rts?: boolean; brk?: boolean }) => api.termControl(sess.id, b),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["termSessions"] }),
  });

  // ---------------- 导出 / 问 AI
  const textLines = () => {
    const ls = (opts.mode === "text" ? (rows as Line[]) : c.buf.lines).concat(cur ? [cur] : []);
    return ls.map((l) => `${opts.showTime ? fmtT(l.t) + " " : ""}${l.dir === "tx" ? "» " : l.dir === "sys" ? "-- " : ""}${l.text}`);
  };
  const exportText = () => {
    const blob = new Blob([textLines().join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${sess.title.replace(/[^\w.-]+/g, "_")}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}.log`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const askAi = useMutation({
    mutationFn: async () => {
      const sel = window.getSelection()?.toString().trim();
      const body = sel && box.current?.contains(window.getSelection()!.anchorNode) ? sel : textLines().slice(-200).join("\n");
      const chat = await api.createChat(project?.id ?? null);
      await api.sendChat(chat.id, `下面是远程终端「${sess.title}」（${sess.desc}）的输出${sel ? "（我选中的部分）" : "（最近 200 行）"}。帮我看看有没有异常、可能的原因；需要时结合项目源码定位到 文件:行号。\n\n\`\`\`text\n${body.slice(-30000)}\n\`\`\``);
      return chat.id;
    },
    onSuccess: (id) => navigate(`/assistant?c=${id}`),
  });

  const st = STATE[live.state];
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {/* 标题与状态 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <div className="flex items-center gap-2">
          <span className={cx("h-2 w-2 rounded-full", st.dot)} />
          <span className="text-[15px] font-semibold">{sess.title}</span>
          <span className="font-mono text-[12px] text-muted">{sess.desc}</span>
          <span className="text-[12px] text-muted">{st.label}</span>
        </div>
        {live.error && live.state !== "open" && <span className="text-[12px] text-red-600">{live.error}</span>}
        <div className="ml-auto flex items-center gap-3 font-mono text-[11.5px] text-muted">
          <span>RX {fmtBytes(sess.rx_bytes)}</span>
          <span>{fmtBytes(sess.rx_rate)}/s</span>
          <span>TX {fmtBytes(sess.tx_bytes)}</span>
          {sess.log && <a className="text-accent hover:underline" href={dlUrl(`/api/term/logs/${encodeURIComponent(sess.log)}`)} download title={sess.log}>日志文件</a>}
        </div>
      </div>

      {/* 工具栏 */}
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <div className="flex rounded-lg bg-stone-100 p-0.5">
          {(["text", "hex"] as const).map((m) => (
            <button key={m} onClick={() => setO("mode", m)} className={cx("flex items-center gap-1 rounded-md px-2.5 py-1", opts.mode === m ? "bg-white font-medium shadow-sm" : "text-muted")}>
              {m === "text" ? <SquareTerminal size={13} /> : <Binary size={13} />}{m === "text" ? "文本" : "十六进制"}
            </button>
          ))}
        </div>
        <Select className="!h-8 !w-auto !py-0 text-[12px]" value={enc} onChange={(e) => setEnc(e.target.value)} title="显示用的编码（不少老工程的源码和日志是 GBK）">
          {ENCODINGS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </Select>
        <label className="flex items-center gap-1 text-muted"><input type="checkbox" checked={opts.showTime} onChange={(e) => setO("showTime", e.target.checked)} />时间</label>
        <label className="flex items-center gap-1 text-muted"><input type="checkbox" checked={opts.showTx} onChange={(e) => setO("showTx", e.target.checked)} />显示发送</label>
        <label className="flex items-center gap-1 text-muted" title="设备没带颜色时，含 ERROR / WARN 等关键字的行着色"><input type="checkbox" checked={opts.level} onChange={(e) => setO("level", e.target.checked)} />级别着色</label>
        <label className="flex items-center gap-1 text-muted" title="只发 \r 的设备：把单独的 \r 当换行（默认是回到行首覆盖）"><input type="checkbox" checked={cr} onChange={(e) => setCr(e.target.checked)} />\r 换行</label>
        <div className="relative">
          <Input className="!h-8 w-48 font-mono text-[12px]" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="高亮 / 过滤（/正则/）" />
          {re && <span className="absolute right-2 top-1.5 text-[11px] text-muted">{matchCount}</span>}
        </div>
        <label className="flex items-center gap-1 text-muted"><input type="checkbox" checked={onlyMatch} onChange={(e) => setOnlyMatch(e.target.checked)} />只看匹配</label>
        <div className="ml-auto flex items-center gap-1">
          {(sess.kind === "serial" || sess.kind === "sim") && (
            <>
              <Button size="sm" variant={sess.ctl.dtr ? "outline" : "ghost"} onClick={() => control.mutate({ dtr: !sess.ctl.dtr })} title="切换 DTR 电平">DTR {sess.ctl.dtr ? "1" : "0"}</Button>
              <Button size="sm" variant={sess.ctl.rts ? "outline" : "ghost"} onClick={() => control.mutate({ rts: !sess.ctl.rts })} title="切换 RTS 电平">RTS {sess.ctl.rts ? "1" : "0"}</Button>
              <Button size="sm" variant="ghost" onClick={() => control.mutate({ brk: true })} title="发送 250 ms Break">Break</Button>
            </>
          )}
          <Button size="sm" variant="ghost" onClick={() => { c.raw = []; c.rawBytes = 0; rebuild(c); setTick((v) => v + 1); }} title="清屏（只清浏览器里的显示，日志文件不受影响）"><Eraser size={13} /></Button>
          <Button size="sm" variant="ghost" onClick={exportText} title="导出当前显示的内容"><Download size={13} /></Button>
          <Button size="sm" variant="outline" onClick={() => askAi.mutate()} disabled={askAi.isPending} title="把选中的内容（没选就是最近 200 行）发给 AI 助手分析">
            {askAi.isPending ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />} 问 AI
          </Button>
        </div>
      </div>
      <ErrorNote error={control.error || askAi.error} />

      {/* 输出区 */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={box}
          tabIndex={0}
          onScroll={onScroll}
          onKeyDown={onKeyDown}
          onPaste={(e) => { if (raw) { e.preventDefault(); send({ text: e.clipboardData.getData("text") }); } }}
          className={cx("h-full overflow-auto rounded-xl bg-[#1b1f22] px-3 py-2 font-mono text-[12.5px] text-[#d1d7e0] outline-none", raw && "ring-2 ring-accent/70")}
        >
          {total === 0 ? (
            <div className="pt-2 text-[#5c6570]">{live.state === "open" ? "等待数据…" : st.label}</div>
          ) : (
            <div style={{ minWidth: "max-content" }}>
              <div style={{ height: first * ROW }} />
              {opts.mode === "hex"
                ? (visible as HexRow[]).map((r) => <HexView key={r.n} r={r} showTime={opts.showTime} />)
                : (visible as Line[]).map((l) => <LineView key={l.n} l={l} showTime={opts.showTime} level={opts.level} re={re} />)}
              {showCur && last >= rows.length && <LineView l={cur!} showTime={opts.showTime} level={opts.level} re={re} live={raw} />}
              <div style={{ height: Math.max(0, total - last) * ROW }} />
            </div>
          )}
        </div>
        {!follow && (
          <button onClick={() => setFollow(true)} className="absolute bottom-3 right-5 flex items-center gap-1 rounded-full bg-white/90 px-3 py-1 text-[12px] shadow hover:bg-white">
            <ArrowDownToLine size={13} /> 回到底部
          </button>
        )}
      </div>

      <SendBar sess={sess} project={project} opts={opts} setO={setO} raw={raw} setRaw={(v) => { setRaw(v); if (v) box.current?.focus(); }} send={send} />
      <ErrorNote error={err} />
    </div>
  );
}

/* ------------------------------------------------------------------ 发送栏 */

function SendBar({ sess, project, opts, setO, raw, setRaw, send }: {
  sess: TermSession;
  project?: Project;
  opts: ViewOpts;
  setO: <K extends keyof ViewOpts>(k: K, v: ViewOpts[K]) => void;
  raw: boolean;
  setRaw: (v: boolean) => void;
  send: (b: Parameters<typeof api.termSend>[1]) => Promise<void>;
}) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [hist, setHist] = useLocal<{ items: string[] }>("wb.term.history", { items: [] });
  const [hi, setHi] = useState(-1);
  const [timer, setTimer] = useState({ on: false, ms: 1000 });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const macros = useMemo(() => parseMacros(project?.term_macros ?? ""), [project?.term_macros]);
  const disabled = sess.state !== "open";

  const sendLine = useCallback((t: string, hex = opts.hexSend) => send({ text: t, hex, eol: opts.eol, escapes: opts.escapes }), [send, opts.eol, opts.hexSend, opts.escapes]);

  const submit = () => {
    if (!text && opts.hexSend) return;
    sendLine(text);
    if (text.trim()) setHist((h) => ({ items: [text, ...h.items.filter((x) => x !== text)].slice(0, 100) }));
    setHi(-1);
    if (!timer.on) setText("");
  };

  // 定时发送当前输入框的内容
  const latest = useRef({ text, sendLine });
  latest.current = { text, sendLine };
  useEffect(() => {
    if (!timer.on || disabled) return;
    const id = window.setInterval(() => latest.current.sendLine(latest.current.text), Math.max(20, timer.ms));
    return () => clearInterval(id);
  }, [timer.on, timer.ms, disabled]);

  const save = useMutation({
    mutationFn: () => api.updateProject(project!.id, { term_macros: draft }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      setEditing(false);
    },
  });

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {macros.map((m, i) => (
          <button key={i} disabled={disabled} onClick={() => sendLine(m.cmd, m.hex)} title={(m.hex ? "hex: " : "") + m.cmd}
            className="rounded-md border border-line bg-white px-2.5 py-1 font-mono text-[11.5px] hover:border-accent hover:text-accent disabled:opacity-50">{m.name}</button>
        ))}
        {project && (
          <button onClick={() => { setDraft(project.term_macros || "# 一行一个：名称 = 命令（\\r \\n \\xNN 转义；hex: 开头按十六进制）\n版本 = ver\n状态 = status\n抖动 = jitter\n"); setEditing(true); }}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] text-muted hover:bg-stone-100 hover:text-ink">
            <Pencil size={12} /> {macros.length ? "编辑快捷命令" : `添加快捷命令（存在项目「${project.name}」里）`}
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant={raw ? "primary" : "outline"} onClick={() => setRaw(!raw)} title="按键直通：在终端区域里按的每个键直接发给设备（Tab 补全、Ctrl+C、方向键），像真正的终端">
          <Keyboard size={13} /> {raw ? "直通中" : "按键直通"}
        </Button>
        {raw ? (
          <div className="flex flex-1 items-center gap-3 text-[12px] text-muted">
            点终端区域后直接输入；粘贴会整段发送；有选区时 Ctrl+C 是复制。
            <label className="flex items-center gap-1">回车发送
              <Select className="!h-7 !w-auto !py-0 text-[12px]" value={opts.enterKey} onChange={(e) => setO("enterKey", e.target.value)}>
                {EOLS.slice(0, 3).map(([v, l]) => <option key={l} value={v}>{l}</option>)}
              </Select>
            </label>
          </div>
        ) : (
          <>
            <Input
              className="flex-1 font-mono"
              value={text}
              disabled={disabled}
              placeholder={disabled ? "连接没有打开" : opts.hexSend ? "AA 55 01 02" : "输入命令，回车发送；↑↓ 历史"}
              onChange={(e) => { setText(e.target.value); setHi(-1); }}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); submit(); }
                else if (e.key === "ArrowUp" && hist.items.length) { e.preventDefault(); const i = Math.min(hi + 1, hist.items.length - 1); setHi(i); setText(hist.items[i]); }
                else if (e.key === "ArrowDown") { e.preventDefault(); const i = hi - 1; setHi(i); setText(i >= 0 ? hist.items[i] : ""); }
              }}
            />
            <Select className="!h-9 !w-auto text-[12px]" value={opts.eol} onChange={(e) => setO("eol", e.target.value)} title="行尾">
              {EOLS.map(([v, l]) => <option key={l} value={v}>{l}</option>)}
            </Select>
            <label className="flex items-center gap-1 text-[12px] text-muted"><input type="checkbox" checked={opts.hexSend} onChange={(e) => setO("hexSend", e.target.checked)} />HEX</label>
            <label className="flex items-center gap-1 text-[12px] text-muted" title="解析 \r \n \t \e \xNN"><input type="checkbox" checked={opts.escapes} onChange={(e) => setO("escapes", e.target.checked)} />转义</label>
            <label className={cx("flex items-center gap-1 text-[12px]", timer.on ? "text-accent" : "text-muted")} title="按间隔重复发送输入框里的内容">
              <input type="checkbox" checked={timer.on} onChange={(e) => setTimer((t) => ({ ...t, on: e.target.checked }))} /><Timer size={13} />
              <input className="w-14 rounded border border-line px-1 font-mono" type="number" min={20} value={timer.ms} onChange={(e) => setTimer((t) => ({ ...t, ms: Number(e.target.value) }))} />ms
            </label>
            <Button size="md" variant="primary" disabled={disabled} onClick={submit}><Send size={14} /> 发送</Button>
          </>
        )}
      </div>
      <Modal open={editing} onClose={() => setEditing(false)} title={`快捷命令 · ${project?.name ?? ""}`}>
        <div className="space-y-3">
          <div className="text-[12px] leading-relaxed text-muted">一行一个 <code>名称 = 命令</code>，发送时追加当前选的行尾。支持 <code>\r \n \t \e \xNN</code> 转义（发送时需勾「转义」）；<code>hex:</code> 开头按十六进制发送；<code>#</code> 开头是注释。保存在项目设置里，换浏览器也在。</div>
          <Textarea className="h-56 font-mono text-[12.5px]" value={draft} onChange={(e) => setDraft(e.target.value)} />
          <ErrorNote error={save.error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setEditing(false)}>取消</Button>
            <Button variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>保存</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

/* ------------------------------------------------------------------ 页面 */

export default function Terminal() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const { data: sessions = [] } = useQuery({ queryKey: ["termSessions"], queryFn: api.termSessions, refetchInterval: 1000 });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: logs = [] } = useQuery({ queryKey: ["termLogs"], queryFn: api.termLogs, refetchInterval: 5000 });
  const sid = params.get("s") || "";
  const active = sessions.find((s) => s.id === sid) ?? (sid ? undefined : sessions[0]);
  const project = projects.find((p) => p.id === (active?.cfg.project_id || 0)) ?? projects.find((p) => p.focus) ?? projects[0];

  const close = useMutation({
    mutationFn: (id: string) => api.termClose(id),
    onSuccess: (_, id) => {
      clients.delete(id);
      qc.invalidateQueries({ queryKey: ["termSessions"] });
      qc.invalidateQueries({ queryKey: ["termLogs"] });
      if (id === sid) setParams({});
    },
  });
  const delLog = useMutation({ mutationFn: api.termDeleteLog, onSuccess: () => qc.invalidateQueries({ queryKey: ["termLogs"] }) });

  return (
    <div className="flex h-full">
      <div className="flex w-[290px] shrink-0 flex-col border-r border-line bg-white">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="border-b border-line px-4 py-4">
            <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Analysis / Terminal</div>
            <div className="mt-1 text-lg font-bold">远程终端</div>
            <div className="mb-3 mt-1 text-[11px] text-muted">后端主机上的串口 / J-Link RTT / TCP，浏览器里收发</div>
            <ConnectForm projects={projects} onOpened={(s) => { qc.invalidateQueries({ queryKey: ["termSessions"] }); setParams({ s: s.id }); }} />
          </div>
          <div className="px-4 pt-3 text-[11px] text-muted">会话</div>
          {sessions.length === 0 && <div className="px-4 py-2 text-[12px] text-muted">没有打开的连接</div>}
          {sessions.map((s) => (
            <div key={s.id} className={cx("group flex items-center gap-2 px-4 py-1.5 hover:bg-stone-50", active?.id === s.id && "bg-accent-soft hover:bg-accent-soft")}>
              <button className="min-w-0 flex-1 text-left" onClick={() => setParams({ s: s.id })}>
                <div className="flex items-center gap-1.5">
                  <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", STATE[s.state].dot)} />
                  <span className="truncate text-[12.5px] font-medium">{s.title}</span>
                </div>
                <div className="truncate pl-3 font-mono text-[10.5px] text-muted">{s.desc} · {fmtBytes(s.rx_bytes)}</div>
              </button>
              <button className="rounded p-1 text-muted hover:bg-stone-200 hover:text-ink" title="关闭连接" onClick={() => close.mutate(s.id)}><X size={13} /></button>
            </div>
          ))}
          <div className="px-4 pt-4 text-[11px] text-muted">日志文件（data/term_logs）</div>
          <div className="pb-3">
            {logs.length === 0 && <div className="px-4 py-2 text-[12px] text-muted">还没有</div>}
            {logs.slice(0, 30).map((l) => (
              <div key={l.name} className="group flex items-center gap-1 px-4 py-1 hover:bg-stone-50">
                <a className="min-w-0 flex-1" href={dlUrl(`/api/term/logs/${encodeURIComponent(l.name)}`)} download title="下载">
                  <div className="truncate font-mono text-[11px]">{l.name.replace(/^term_/, "")}</div>
                  <div className="text-[10.5px] text-muted">{fmtBytes(l.size)} · {new Date(l.mtime * 1000).toLocaleString("zh-CN")}{l.active && <span className="ml-1 text-emerald-600">记录中</span>}</div>
                </a>
                {!l.active && <button className="hidden rounded p-1 text-muted hover:bg-stone-200 hover:text-red-600 group-hover:block" title="删除" onClick={() => confirm(`删除 ${l.name}？`) && delLog.mutate(l.name)}><Trash2 size={12} /></button>}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="min-w-0 flex-1 px-6 py-5">
        {active ? (
          <TermView key={active.id} sess={active} project={project} />
        ) : (
          <Card><Empty icon={<SquareTerminal size={22} />} title={sid ? "会话不存在（可能已关闭或后端重启过）" : "还没有打开的连接"} hint="左边选连接方式后点「打开」。没有板子可以先用「模拟」试试。" /></Card>
        )}
      </div>
    </div>
  );
}
