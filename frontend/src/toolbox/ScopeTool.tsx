import { Download, Pause, Play, Plug, PlugZap, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { JustFloatParser, ScopeBuffer, TextParser, demoChunk, type ChannelStats } from "./scopeCore";
import { Button, Select, cx } from "../components/ui";

// 8 色分类调色板（dataviz 参考调色板，相邻对已校验）
const COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const BAUDS = [115200, 230400, 460800, 921600, 1000000, 2000000, 2500000];

type Proto = "text" | "justfloat";

/* eslint-disable @typescript-eslint/no-explicit-any */
const serialApi = (): any => (navigator as any).serial;

export default function ScopeTool() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const buf = useRef(new ScopeBuffer());
  const port = useRef<any>(null);
  const reader = useRef<any>(null);
  const demoTimer = useRef<ReturnType<typeof setInterval>>(undefined);

  const [proto, setProto] = useState<Proto>("text");
  const [baud, setBaud] = useState(921600);
  const [nch, setNch] = useState(3); // JustFloat 通道数
  const [win, setWin] = useState(1000);
  const [paused, setPaused] = useState(false);
  const [state, setState] = useState<"idle" | "serial" | "demo">("idle");
  const [err, setErr] = useState("");
  const [hidden, setHidden] = useState<Set<number>>(new Set());
  const [stats, setStats] = useState<ChannelStats[]>([]);
  const [rate, setRate] = useState(0);
  const pausedRef = useRef(false);
  pausedRef.current = paused;

  const supported = !!serialApi();
  const secure = window.isSecureContext;

  const stop = useCallback(async () => {
    clearInterval(demoTimer.current);
    try {
      await reader.current?.cancel();
    } catch { /* ignore */ }
    try {
      await port.current?.close();
    } catch { /* ignore */ }
    reader.current = null;
    port.current = null;
    setState("idle");
  }, []);

  const connect = async () => {
    setErr("");
    try {
      const p = await serialApi().requestPort();
      await p.open({ baudRate: baud, bufferSize: 1 << 16 });
      port.current = p;
      setState("serial");
      const decoder = new TextDecoder();
      const tp = new TextParser(buf.current);
      const bp = new JustFloatParser(buf.current, nch);
      (async () => {
        while (p.readable && port.current === p) {
          const r = p.readable.getReader();
          reader.current = r;
          try {
            for (;;) {
              const { value, done } = await r.read();
              if (done) break;
              if (pausedRef.current) continue; // 暂停时丢弃，不累积
              if (proto === "text") tp.feed(decoder.decode(value, { stream: true }));
              else bp.feed(value);
            }
          } catch (e: any) {
            setErr(`读取中断：${e?.message ?? e}`);
          } finally {
            r.releaseLock();
          }
        }
      })();
    } catch (e: any) {
      if (e?.name !== "NotFoundError") setErr(`打开串口失败：${e?.message ?? e}`);
    }
  };

  const demo = () => {
    setErr("");
    setState("demo");
    let t = 0;
    const tp = new TextParser(buf.current);
    demoTimer.current = setInterval(() => {
      // 模拟 1 kHz 采样的三相电流，走文本协议解析，验证整条链路
      const [s, nt] = demoChunk(t, 20);
      t = nt;
      if (!pausedRef.current) tp.feed(s);
    }, 20);
  };

  useEffect(() => () => void stop(), [stop]);
  useEffect(() => {
    let last = 0;
    const t = setInterval(() => {
      setRate(buf.current.count - last);
      last = buf.current.count;
    }, 1000);
    return () => clearInterval(t);
  }, []);
  // 统计表：独立定时器刷新，不依赖绘图循环
  useEffect(() => {
    const t = setInterval(() => setStats(buf.current.stats(win)), 400);
    return () => clearInterval(t);
  }, [win]);
  // ?tool=scope&demo=1：打开就开始演示（快速预览 / 截图检查用）
  useEffect(() => {
    if (new URLSearchParams(location.search).get("demo") === "1") demo();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 绘制循环
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      const c = canvas.current;
      if (c) {
        const dpr = window.devicePixelRatio || 1;
        const W = c.clientWidth;
        const H = c.clientHeight;
        if (c.width !== W * dpr) {
          c.width = W * dpr;
          c.height = H * dpr;
        }
        const g = c.getContext("2d")!;
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, W, H);
        const L = 48, R = 10, T = 8, B = 22;
        const SB = buf.current;
        const [start, n] = SB.window(win);
        let lo = Infinity, hi = -Infinity;
        SB.data.forEach((a, ch) => {
          if (hidden.has(ch)) return;
          for (let i = start; i < n; i++) {
            const v = a[i];
            if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
          }
        });
        if (!isFinite(lo)) { lo = -1; hi = 1; }
        if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
        const pad = (hi - lo) * 0.08;
        lo -= pad; hi += pad;
        const X = (i: number) => L + ((i - start) / Math.max(1, win - 1)) * (W - L - R);
        const Y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
        // 网格
        g.strokeStyle = "#ecebe7"; g.fillStyle = "#868b90"; g.font = "10px sans-serif"; g.lineWidth = 1;
        for (let k = 0; k <= 4; k++) {
          const v0 = lo + ((hi - lo) * k) / 4;
          const v = Math.abs(v0) < (hi - lo) * 1e-6 ? 0 : v0; // 避免显示 -0.0
          const y = Y(v);
          g.beginPath(); g.moveTo(L, y); g.lineTo(W - R, y); g.stroke();
          g.textAlign = "right"; g.fillText(Math.abs(v) >= 1000 ? v.toExponential(1) : v.toFixed(Math.abs(hi - lo) < 1 ? 3 : 1), L - 4, y + 3);
        }
        g.textAlign = "left"; g.fillText(`最近 ${win} 点`, L, H - 6);
        // 曲线
        SB.data.forEach((a, ch) => {
          if (hidden.has(ch)) return;
          g.strokeStyle = COLORS[ch % COLORS.length]; g.lineWidth = 1.5; g.beginPath();
          let pen = false;
          for (let i = start; i < n; i++) {
            const v = a[i];
            if (!isFinite(v)) { pen = false; continue; }
            pen ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v));
            pen = true;
          }
          g.stroke();
        });
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [win, hidden]);

  const exportCsv = () => {
    const B = buf.current;
    let s = B.data.map((_, i) => B.names[i] ?? `ch${i}`).join(",") + "\n";
    for (let i = 0; i < B.total; i++) s += B.data.map((a) => (isFinite(a[i]) ? a[i] : "")).join(",") + "\n";
    const url = URL.createObjectURL(new Blob([s], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `scope-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const fmt = (v: number) => (isFinite(v) ? (Math.abs(v) >= 1000 ? v.toExponential(2) : (Math.abs(v) < 5e-4 ? 0 : v).toFixed(3)) : "—");

  return (
    <div className="space-y-3">
      {!supported && (
        <div className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
          {secure ? "这个浏览器不支持 Web Serial，请用 Chrome 或 Edge。" : "Web Serial 只能在 https 或 localhost 下使用。从局域网访问时，请在接串口的那台电脑上用 http://127.0.0.1 打开。"}
          可以先用「演示数据」看效果。
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2 text-[12px]">
        <label>协议<div className="w-44"><Select value={proto} disabled={state !== "idle"} onChange={(e) => setProto(e.target.value as Proto)}><option value="text">文本（FireWater）</option><option value="justfloat">二进制（JustFloat）</option></Select></div></label>
        <label>波特率<div className="w-32"><Select value={baud} disabled={state !== "idle"} onChange={(e) => setBaud(Number(e.target.value))}>{BAUDS.map((b) => <option key={b} value={b}>{b}</option>)}</Select></div></label>
        {proto === "justfloat" && <label>通道数<div className="w-20"><Select value={nch} disabled={state !== "idle"} onChange={(e) => setNch(Number(e.target.value))}>{[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n}>{n}</option>)}</Select></div></label>}
        <label>显示点数<div className="w-28"><Select value={win} onChange={(e) => setWin(Number(e.target.value))}>{[200, 500, 1000, 2000, 5000, 10000].map((n) => <option key={n} value={n}>{n}</option>)}</Select></div></label>
        {state === "idle" ? (
          <>
            <Button variant="primary" disabled={!supported} onClick={connect}><Plug size={14} /> 连接串口</Button>
            <Button onClick={demo}><PlugZap size={14} /> 演示数据</Button>
          </>
        ) : (
          <Button variant="danger" onClick={stop}>断开</Button>
        )}
        <Button onClick={() => setPaused(!paused)}>{paused ? <Play size={14} /> : <Pause size={14} />} {paused ? "继续" : "暂停"}</Button>
        <Button onClick={() => { buf.current.clear(); setStats([]); }}><Trash2 size={14} /> 清空</Button>
        <Button onClick={exportCsv} disabled={!buf.current.total}><Download size={14} /> 导出 CSV</Button>
        <span className="ml-auto text-muted">{state === "serial" ? `已连接 · ${baud}` : state === "demo" ? "演示数据" : "未连接"} · {rate.toFixed(0)} 帧/秒</span>
      </div>
      {err && <div className="text-[12px] text-red-600">{err}</div>}
      <canvas ref={canvas} className="h-[340px] w-full rounded-lg border border-line bg-white" />
      {stats.length > 0 && (
        <table className="w-full text-[12px]">
          <thead className="text-left text-muted"><tr><th className="py-1 font-medium">通道</th><th className="py-1 font-medium">最新</th><th className="py-1 font-medium">最小</th><th className="py-1 font-medium">最大</th><th className="py-1 font-medium">平均</th><th className="py-1 font-medium">峰峰值</th></tr></thead>
          <tbody>
            {stats.map((s, i) => (
              <tr key={i} className={cx("border-t border-line font-mono", hidden.has(i) && "opacity-40")}>
                <td className="py-1 font-sans">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <input type="checkbox" className="accent-accent" checked={!hidden.has(i)} onChange={() => { const h = new Set(hidden); h.has(i) ? h.delete(i) : h.add(i); setHidden(h); }} />
                    <span className="inline-block h-0.5 w-4" style={{ background: COLORS[i % COLORS.length] }} />{buf.current.names[i] ?? `ch${i}`}
                  </label>
                </td>
                <td className="py-1">{fmt(s.last)}</td><td className="py-1">{fmt(s.min)}</td><td className="py-1">{fmt(s.max)}</td><td className="py-1">{fmt(s.mean)}</td><td className="py-1">{fmt(s.max - s.min)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="rounded-lg bg-stone-50 px-3 py-2 text-[12px] leading-relaxed text-stone-700">
        文本协议：每行一组数，逗号或空格分隔，可带「名字:」前缀，例如 <code className="font-mono">ia,ib,ic:1.2,-0.6,-0.6\n</code>（兼容 VOFA+ FireWater）。
        二进制协议：N 个小端 float + 帧尾 <code className="font-mono">00 00 80 7F</code>（兼容 VOFA+ JustFloat）。固件里一行 printf 或 memcpy 就能接上。
      </div>
    </div>
  );
}
