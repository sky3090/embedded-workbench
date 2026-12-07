/** 轻量 SVG 曲线图：细线、浅网格、悬停十字线 + 数值提示、≥2 条时图例 + 线尾直接标注。
 *  配色按 dataviz 规范：分类色固定顺序（蓝、橙、青），文字一律用文字色，不用系列色。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

export const SERIES = ["#257de0", "#f47230", "#00b894"]; // 已用 validate_palette 校验（all-pairs，浅色）
export const INK = "#1c1e20";
export const MUTED = "#868b90";
export const GRID = "#ecebe7";

export interface Series {
  key: string;
  label: string;
  color: string;
  xs: number[];
  ys: number[];
  dash?: string;
}

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(320);
  // 挂载时同步量一次（不依赖 ResizeObserver 回调时机），之后尺寸变化交给 ResizeObserver
  useLayoutEffect(() => {
    if (ref.current) setW(Math.max(240, ref.current.getBoundingClientRect().width));
  }, []);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver((e) => setW(Math.max(240, e[0].contentRect.width)));
    ro.observe(ref.current);
    const onResize = () => ref.current && setW(Math.max(240, ref.current.getBoundingClientRect().width));
    window.addEventListener("resize", onResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, []);
  return [ref, w];
}

function niceTicks(min: number, max: number, n = 5): number[] {
  if (!isFinite(min) || !isFinite(max) || min === max) return [min];
  const span = max - min;
  const step0 = span / n;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= step0) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-6; v += step) out.push(+v.toFixed(10));
  return out;
}

export function fmt(v: number, digits = 3): string {
  if (!isFinite(v)) return "—";
  if (Math.abs(v) < 1e-9) return "0"; // 浮点误差（如 8.88e-16）按 0 显示
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e5 || a < 1e-3)) return v.toExponential(2);
  return +v.toFixed(digits) + "";
}

export function LinePlot({
  series,
  height = 220,
  xLabel,
  yLabel,
  xDomain,
  yDomain,
  logX = false,
  cursorX,
  markers = [],
  hlines = [],
  xFmt = (v) => fmt(v),
  yFmt = (v) => fmt(v),
  title,
}: {
  series: Series[];
  height?: number;
  xLabel?: string;
  yLabel?: string;
  xDomain?: [number, number];
  yDomain?: [number, number];
  logX?: boolean;
  cursorX?: number;
  markers?: { x: number; label: string }[];
  hlines?: { y: number; label?: string }[];
  xFmt?: (v: number) => string;
  yFmt?: (v: number) => string;
  title?: ReactNode;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const m = { l: 46, r: series.length >= 2 ? 44 : 14, t: 10, b: 30 };
  const iw = width - m.l - m.r;
  const ih = height - m.t - m.b;

  const allX = series.flatMap((s) => s.xs);
  const allY = series.flatMap((s) => s.ys).filter((v) => isFinite(v));
  const [x0, x1] = xDomain ?? [Math.min(...allX), Math.max(...allX)];
  let [y0, y1] = yDomain ?? [Math.min(...allY), Math.max(...allY)];
  if (!yDomain) {
    const pad = (y1 - y0 || 1) * 0.08;
    y0 -= pad;
    y1 += pad;
  }
  const tx = (x: number) => (logX ? (Math.log10(x) - Math.log10(x0)) / (Math.log10(x1) - Math.log10(x0)) : (x - x0) / (x1 - x0)) * iw;
  const ty = (y: number) => ih - ((y - y0) / (y1 - y0)) * ih;
  const fromPx = (px: number) => (logX ? Math.pow(10, Math.log10(x0) + (px / iw) * (Math.log10(x1) - Math.log10(x0))) : x0 + (px / iw) * (x1 - x0));

  const xticks = useMemo(() => {
    if (!logX) return niceTicks(x0, x1, Math.max(3, Math.floor(iw / 80)));
    const out: number[] = [];
    for (let e = Math.floor(Math.log10(x0)); e <= Math.ceil(Math.log10(x1)); e++) {
      const v = Math.pow(10, e);
      if (v >= x0 && v <= x1) out.push(v);
    }
    return out;
  }, [x0, x1, iw, logX]);
  const yticks = niceTicks(y0, y1, Math.max(3, Math.floor(ih / 45)));

  const path = (s: Series) => {
    let d = "";
    s.xs.forEach((x, i) => {
      const y = s.ys[i];
      if (!isFinite(y)) return;
      const px = tx(x);
      const py = Math.max(-2, Math.min(ih + 2, ty(y)));
      d += (d ? "L" : "M") + px.toFixed(1) + "," + py.toFixed(1);
    });
    return d;
  };

  // 悬停：找最近的采样点（各系列共享 x 时用第一条的下标）
  const hoverIdx = hover === null || !series.length ? null : (() => {
    const xv = fromPx(hover);
    const xs = series[0].xs;
    let best = 0;
    for (let i = 1; i < xs.length; i++) if (Math.abs(xs[i] - xv) < Math.abs(xs[best] - xv)) best = i;
    return best;
  })();

  return (
    <div ref={ref} className="relative w-full min-w-0 select-none overflow-hidden">
      {(title || series.length >= 2) && (
        <div className="mb-1 flex flex-wrap items-center gap-x-4 gap-y-1 pl-1 text-[12px]">
          {title && <span className="font-medium text-ink">{title}</span>}
          {series.length >= 2 &&
            series.map((s) => (
              <span key={s.key} className="flex items-center gap-1.5 text-muted">
                <svg width="16" height="6">
                  <line x1="0" y1="3" x2="16" y2="3" stroke={s.color} strokeWidth="2" strokeDasharray={s.dash} />
                </svg>
                {s.label}
              </span>
            ))}
        </div>
      )}
      <svg width={width} height={height} onMouseLeave={() => setHover(null)}>
        <g transform={`translate(${m.l},${m.t})`}>
          {yticks.map((v) => (
            <g key={"y" + v}>
              <line x1={0} x2={iw} y1={ty(v)} y2={ty(v)} stroke={GRID} />
              <text x={-6} y={ty(v)} dy="0.32em" textAnchor="end" fontSize="10" fill={MUTED}>
                {yFmt(v)}
              </text>
            </g>
          ))}
          {xticks.map((v) => (
            <g key={"x" + v}>
              <line x1={tx(v)} x2={tx(v)} y1={0} y2={ih} stroke={GRID} />
              <text x={tx(v)} y={ih + 14} textAnchor="middle" fontSize="10" fill={MUTED}>
                {xFmt(v)}
              </text>
            </g>
          ))}
          {y0 < 0 && y1 > 0 && <line x1={0} x2={iw} y1={ty(0)} y2={ty(0)} stroke="#c9c7c2" />}
          {hlines.map((h, i) => (
            <g key={"h" + i}>
              <line x1={0} x2={iw} y1={ty(h.y)} y2={ty(h.y)} stroke={MUTED} strokeDasharray="4 3" />
              {h.label && (
                <text x={4} y={ty(h.y) - 4} fontSize="10" fill={MUTED}>
                  {h.label}
                </text>
              )}
            </g>
          ))}
          {markers.map((mk, i) =>
            mk.x >= x0 && mk.x <= x1 ? (
              <g key={"m" + i}>
                <line x1={tx(mk.x)} x2={tx(mk.x)} y1={0} y2={ih} stroke={INK} strokeDasharray="3 3" opacity={0.5} />
                <text x={tx(mk.x) + 4} y={10} fontSize="10" fill={INK}>
                  {mk.label}
                </text>
              </g>
            ) : null,
          )}
          {series.map((s) => (
            <path key={s.key} d={path(s)} fill="none" stroke={s.color} strokeWidth={2} strokeDasharray={s.dash} strokeLinejoin="round" />
          ))}
          {/* 线尾直接标注（≥2 条） */}
          {series.length >= 2 &&
            (() => {
              // 按 y 排序后向下推开，保证相邻标签至少隔 12px
              const items = series
                .map((s) => ({ s, y: isFinite(s.ys[s.ys.length - 1]) ? Math.max(6, Math.min(ih - 2, ty(s.ys[s.ys.length - 1]))) : NaN }))
                .filter((it) => isFinite(it.y))
                .sort((a, b) => a.y - b.y);
              for (let k = 1; k < items.length; k++) items[k].y = Math.max(items[k].y, items[k - 1].y + 12);
              const over = items.length ? items[items.length - 1].y - (ih + 4) : 0;
              if (over > 0) items.forEach((it) => (it.y -= over));
              return items.map(({ s, y }) => (
                <text key={"lbl" + s.key} x={iw + 4} y={y} dy="0.32em" fontSize="10.5" fill={INK}>
                  {s.label.length > 6 ? s.label.slice(0, 6) : s.label}
                </text>
              ));
            })()}
          {cursorX !== undefined && cursorX >= x0 && cursorX <= x1 && (
            <line x1={tx(cursorX)} x2={tx(cursorX)} y1={0} y2={ih} stroke="#e4572e" strokeWidth={1.5} />
          )}
          {hoverIdx !== null && (
            <g>
              <line x1={tx(series[0].xs[hoverIdx])} x2={tx(series[0].xs[hoverIdx])} y1={0} y2={ih} stroke={INK} opacity={0.35} />
              {series.map((s) =>
                isFinite(s.ys[hoverIdx]) ? (
                  <circle key={"c" + s.key} cx={tx(s.xs[hoverIdx])} cy={ty(s.ys[hoverIdx])} r={4} fill={s.color} stroke="#fff" strokeWidth={2} />
                ) : null,
              )}
            </g>
          )}
          <rect
            x={0}
            y={0}
            width={iw}
            height={ih}
            fill="transparent"
            onMouseMove={(e) => setHover(e.clientX - (e.currentTarget.getBoundingClientRect().left))}
          />
          {xLabel && (
            <text x={iw} y={ih + 27} textAnchor="end" fontSize="10" fill={MUTED}>
              {xLabel}
            </text>
          )}
          {yLabel && (
            <text x={-40} y={-2} fontSize="10" fill={MUTED}>
              {yLabel}
            </text>
          )}
        </g>
      </svg>
      {hoverIdx !== null && (
        <div
          className="pointer-events-none absolute z-10 rounded-lg border border-line bg-white/95 px-2.5 py-1.5 text-[11px] shadow"
          style={{ left: Math.min(width - 150, m.l + tx(series[0].xs[hoverIdx]) + 10), top: 24 }}
        >
          <div className="mb-0.5 text-muted">
            {xLabel ?? "x"} = {xFmt(series[0].xs[hoverIdx])}
          </div>
          {series.map((s) => (
            <div key={"t" + s.key} className="flex items-center gap-1.5 text-ink">
              <span className="inline-block h-0.5 w-3" style={{ background: s.color }} />
              {s.label}：<span className="font-mono">{yFmt(s.ys[hoverIdx])}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 滑块 + 数值 */
export function Slider({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
  hint,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (v: number) => void;
  hint?: string;
}) {
  return (
    <label className="block">
      <div className="flex items-baseline justify-between text-[12px]">
        <span className="text-ink">{label}</span>
        <span className="font-mono text-ink">
          {fmt(value, 4)}
          {unit && <span className="ml-0.5 text-muted">{unit}</span>}
        </span>
      </div>
      <input type="range" className="mt-1 w-full accent-accent" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
      {hint && <div className="text-[11px] text-muted">{hint}</div>}
    </label>
  );
}

/** 数值读数表 */
export function Readout({ rows }: { rows: [string, ReactNode, string?][] }) {
  return (
    <table className="w-full text-[12px]">
      <tbody>
        {rows.map(([k, v, note]) => (
          <tr key={k} className="border-t border-line first:border-0">
            <td className="py-1 pr-3 text-muted">{k}</td>
            <td className="py-1 text-right font-mono text-ink">{v}</td>
            {note !== undefined && <td className="py-1 pl-3 text-[11px] text-muted">{note}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export const deg = (r: number) => (r * 180) / Math.PI;
export const rad = (d: number) => (d * Math.PI) / 180;
export const range = <T,>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
