/** 实时曲线（canvas）：细线、浅网格；「分开」时每个变量一条泳道（各自纵轴，单位不同也不会互相压扁），
 *  「叠加」时共用一个纵轴。悬停显示十字线和各变量在该时刻的值。数据量大时按像素列做 min/max 抽样。 */
import { useEffect, useRef, useState } from "react";
import { decimate, type StreamBuf } from "./watchBuffer";

export interface ChartSeries {
  id: string;
  stream: string;
  col: number;
  label: string;
  color: string;
}

const GRID = "#ecebe7";
const MUTED = "#868b90";
const INK = "#1c1e20";
const L = 58, R = 12, TOP = 6, BOT = 20;

function niceTicks(lo: number, hi: number, n: number): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const step0 = span / n;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= step0) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(+v.toPrecision(12));
  return out;
}

const tickFmt = (v: number, span: number) => {
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-4)) return v.toExponential(1);
  const d = span < 0.01 ? 5 : span < 0.1 ? 4 : span < 1 ? 3 : span < 10 ? 2 : span < 100 ? 1 : 0;
  return (+v.toFixed(d)).toString();
};

export default function LiveChart({
  bufs,
  series,
  windowS,
  split,
  frozenEnd,
  laneH = 96,
  overlayH = 320,
  fmt,
}: {
  bufs: Record<string, StreamBuf>;
  series: ChartSeries[];
  windowS: number; // 0 = 全部
  split: boolean;
  frozenEnd: number | null;
  laneH?: number;
  overlayH?: number;
  fmt: (s: ChartSeries, v: number) => string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const hoverRef = useRef(hover);
  hoverRef.current = hover;
  const domain = useRef<[number, number]>([0, 1]);
  const [tip, setTip] = useState<{ t: number; rows: { s: ChartSeries; v: number }[] } | null>(null);

  const lanes = split ? Math.max(1, series.length) : 1;
  const H = split ? lanes * laneH + BOT : overlayH;

  useEffect(() => {
    let raf = 0;
    let lastTip = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvas.current;
      if (!c) return;
      const dpr = window.devicePixelRatio || 1;
      const W = c.clientWidth;
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
        c.width = Math.round(W * dpr);
        c.height = Math.round(H * dpr);
      }
      const g = c.getContext("2d")!;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const iw = W - L - R;
      // 时间范围：所有数据流的最新时刻；暂停时固定
      let tEnd = 0, tStart = Infinity;
      for (const s of series) {
        const b = bufs[s.stream];
        if (b && b.length) {
          tEnd = Math.max(tEnd, b.tEnd);
          tStart = Math.min(tStart, b.tStart);
        }
      }
      if (frozenEnd !== null) tEnd = frozenEnd;
      if (!isFinite(tStart)) tStart = 0;
      const t1 = tEnd;
      const t0 = windowS > 0 ? t1 - windowS : Math.min(tStart, t1 - 1e-3);
      domain.current = [t0, t1];
      const X = (px: number) => L + px;

      const span = t1 - t0;
      const tticks = niceTicks(t0, t1, Math.max(3, Math.floor(iw / 90)));
      g.strokeStyle = GRID; g.lineWidth = 1;
      for (const tv of tticks) {
        const x = Math.round(X(((tv - t0) / span) * iw)) + 0.5;
        g.beginPath(); g.moveTo(x, TOP); g.lineTo(x, H - BOT); g.stroke();
      }
      const laneBox = (k: number): [number, number] => (split ? [TOP + k * laneH, laneH - 14] : [TOP, H - TOP - BOT]);
      const groups: ChartSeries[][] = split ? series.map((s) => [s]) : [series];
      g.font = "10px ui-sans-serif, system-ui, sans-serif";
      groups.forEach((grp, k) => {
        const [y0, h] = laneBox(k);
        const pts = grp.map((s) => (bufs[s.stream] ? decimate(bufs[s.stream], s.col, t0, t1, iw) : []));
        let lo = Infinity, hi = -Infinity;
        pts.forEach((p) => p.forEach(([, v]) => { if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }));
        if (!isFinite(lo)) { lo = -1; hi = 1; }
        if (hi - lo < 1e-12) { const d = Math.abs(hi) * 0.05 || 1; lo -= d; hi += d; }
        const pad = (hi - lo) * 0.08;
        lo -= pad; hi += pad;
        const Y = (v: number) => y0 + (1 - (v - lo) / (hi - lo)) * h;
        // 网格 + 纵轴刻度
        g.strokeStyle = GRID; g.lineWidth = 1; g.fillStyle = MUTED; g.textAlign = "right";
        for (const v of niceTicks(lo, hi, split ? 3 : 6)) {
          const y = Math.round(Y(v)) + 0.5;
          g.beginPath(); g.moveTo(L, y); g.lineTo(W - R, y); g.stroke();
          g.fillText(tickFmt(v, hi - lo), L - 5, y + 3);
        }
        if (split) {
          g.strokeStyle = "#d9d7d2";
          g.beginPath(); g.moveTo(L, y0 + h + 0.5); g.lineTo(W - R, y0 + h + 0.5); g.stroke();
          // 泳道名：文字色 + 色块，不用系列色写字
          const tw = g.measureText(grp[0].label).width;
          g.fillStyle = "rgba(255,255,255,0.85)"; g.fillRect(L + 2, y0 + 1, tw + 24, 13);
          g.fillStyle = grp[0].color; g.fillRect(L + 6, y0 + 4, 10, 3);
          g.fillStyle = INK; g.textAlign = "left"; g.fillText(grp[0].label, L + 20, y0 + 9);
        }
        // 曲线
        g.save();
        g.beginPath(); g.rect(L, y0, iw, h); g.clip();
        grp.forEach((s, j) => {
          g.strokeStyle = s.color; g.lineWidth = 1.5; g.lineJoin = "round"; g.beginPath();
          let pen = false;
          const p = pts[j];
          for (let i = 0; i < p.length; i++) {
            const [x, v] = p[i];
            if (!isFinite(v)) { pen = false; continue; }
            const y = Y(v);
            if (pen) g.lineTo(X(x), y);
            else g.moveTo(X(x), y);
            pen = true;
          }
          // 只有一个点时画个点
          if (p.length === 1 && isFinite(p[0][1])) g.arc(X(p[0][0]), Y(p[0][1]), 2, 0, Math.PI * 2);
          g.stroke();
        });
        g.restore();
      });
      // 时间轴刻度
      g.fillStyle = MUTED; g.textAlign = "center";
      for (const tv of tticks) g.fillText(tickFmt(tv, span) + " s", X(((tv - t0) / span) * iw), H - 6);
      // 悬停十字线
      const hv = hoverRef.current;
      if (hv && hv.x >= L && hv.x <= W - R) {
        g.strokeStyle = INK; g.globalAlpha = 0.35;
        g.beginPath(); g.moveTo(hv.x + 0.5, TOP); g.lineTo(hv.x + 0.5, H - BOT); g.stroke();
        g.globalAlpha = 1;
        const now = performance.now();
        if (now - lastTip > 60) {
          lastTip = now;
          const tt = t0 + ((hv.x - L) / iw) * span;
          setTip({
            t: tt,
            rows: series.map((s) => {
              const b = bufs[s.stream];
              const i = b ? b.nearest(tt) : -1;
              return { s, v: i >= 0 ? b.cols[s.col]?.a[i] ?? NaN : NaN };
            }),
          });
        }
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [bufs, series, windowS, split, frozenEnd, H, laneH]);

  return (
    <div className="relative">
      <canvas
        ref={canvas}
        className="block w-full rounded-lg border border-line bg-white"
        style={{ height: H }}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setHover({ x: e.clientX - r.left, y: e.clientY - r.top });
        }}
        onMouseLeave={() => { setHover(null); setTip(null); }}
      />
      {hover && tip && series.length > 0 && (
        <div
          className="pointer-events-none absolute z-10 max-w-[280px] rounded-lg border border-line bg-white/95 px-2.5 py-1.5 text-[11px] shadow"
          style={{ left: hover.x > (canvas.current?.clientWidth ?? 0) / 2 ? hover.x - 290 : hover.x + 12, top: Math.min(hover.y + 8, H - 40) }}
        >
          <div className="mb-0.5 font-mono text-muted">t = {tip.t.toFixed(4)} s</div>
          {tip.rows.slice(0, 16).map(({ s, v }) => (
            <div key={s.id} className="flex items-center gap-1.5 text-ink">
              <span className="inline-block h-0.5 w-3 shrink-0" style={{ background: s.color }} />
              <span className="truncate">{s.label}</span>
              <span className="ml-auto pl-2 font-mono">{fmt(s, v)}</span>
            </div>
          ))}
          {tip.rows.length > 16 && <div className="text-muted">…另有 {tip.rows.length - 16} 个</div>}
        </div>
      )}
    </div>
  );
}
