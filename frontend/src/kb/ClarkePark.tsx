import { Pause, Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { INK, LinePlot, MUTED, Readout, SERIES, Slider, fmt, rad, range } from "./plot";

const [CA, CB, CC] = SERIES;
const CD = "#6a4ce2"; // d 轴（紫）
const CQ = "#008a17"; // q 轴（绿）

/** 等幅值 Clarke：iα = ia，iβ = (ib − ic)/√3；Park：id = iα cosθ + iβ sinθ，iq = −iα sinθ + iβ cosθ */
export default function ClarkePark() {
  const [I, setI] = useState(5);
  const [theta, setTheta] = useState(30);
  const [gamma, setGamma] = useState(90); // 电流矢量超前 d 轴的角度：90° = 纯 q 轴（id = 0 控制）
  const [err, setErr] = useState(0); // 角度估计误差
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(60); // °/s

  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      setTheta((v) => (v + ((t - last) / 1000) * speed) % 360);
      last = t;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed]);

  const th = rad(theta);
  const ph = th + rad(gamma); // 电流矢量角
  const ia = I * Math.cos(ph);
  const ib = I * Math.cos(ph - (2 * Math.PI) / 3);
  const ic = I * Math.cos(ph + (2 * Math.PI) / 3);
  const ial = ia;
  const ibe = (ib - ic) / Math.sqrt(3);
  const the = th + rad(err); // 控制器以为的角度
  const id = ial * Math.cos(the) + ibe * Math.sin(the);
  const iq = -ial * Math.sin(the) + ibe * Math.cos(the);

  const wave = useMemo(() => {
    const xs = range(181, (i) => i * 2);
    const f = (off: number) => xs.map((x) => I * Math.cos(rad(x) + rad(gamma) + off));
    return [
      { key: "a", label: "ia", color: CA, xs, ys: f(0) },
      { key: "b", label: "ib", color: CB, xs, ys: f((-2 * Math.PI) / 3) },
      { key: "c", label: "ic", color: CC, xs, ys: f((2 * Math.PI) / 3) },
    ];
  }, [I, gamma]);

  // ---- 矢量图
  const S = 300;
  const R = 120;
  const sc = R / Math.max(I, 1);
  const P = (ang: number, len: number) => [S / 2 + len * Math.cos(ang), S / 2 - len * Math.sin(ang)];
  const axis = (ang: number, color: string, label: string, dash = "4 4", w = 1) => {
    const [x2, y2] = P(ang, R + 18);
    const [x1, y1] = P(ang + Math.PI, R + 18);
    return (
      <g>
        <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeDasharray={dash} strokeWidth={w} />
        <text x={x2} y={y2} dx={ang > Math.PI / 2 && ang < (3 * Math.PI) / 2 ? -14 : 4} dy={-4} fontSize="11" fill={INK}>
          {label}
        </text>
      </g>
    );
  };
  const arrow = (ang: number, len: number, color: string, w = 2.5) => {
    const [x, y] = P(ang, len);
    const a1 = P(ang - 0.25, len - 10);
    const a2 = P(ang + 0.25, len - 10);
    return (
      <g>
        <line x1={S / 2} y1={S / 2} x2={x} y2={y} stroke={color} strokeWidth={w} />
        {len > 12 && <polygon points={`${x},${y} ${a1[0]},${a1[1]} ${a2[0]},${a2[1]}`} fill={color} />}
      </g>
    );
  };
  const proj = (axisAng: number, val: number, color: string) => {
    const [x, y] = P(axisAng, val * sc);
    const [vx, vy] = P(ph, I * sc);
    return (
      <g>
        <line x1={vx} y1={vy} x2={x} y2={y} stroke={color} strokeDasharray="2 3" />
        <circle cx={x} cy={y} r={4} fill={color} stroke="#fff" strokeWidth={2} />
      </g>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-5 xl:grid-cols-[320px_1fr]">
      <div>
        <svg width={S} height={S} className="mx-auto block">
          <circle cx={S / 2} cy={S / 2} r={I * sc} fill="none" stroke="#e6e4df" />
          {axis(0, CA, "a", "5 4")}
          {axis((2 * Math.PI) / 3, CB, "b", "5 4")}
          {axis((-2 * Math.PI) / 3, CC, "c", "5 4")}
          {axis(Math.PI / 2, MUTED, "β", "1 3")}
          {axis(the, CD, "d", "0", 1.5)}
          {axis(the + Math.PI / 2, CQ, "q", "0", 1.5)}
          {proj(0, ia, CA)}
          {proj((2 * Math.PI) / 3, ib, CB)}
          {proj((-2 * Math.PI) / 3, ic, CC)}
          {proj(the, id, CD)}
          {proj(the + Math.PI / 2, iq, CQ)}
          {arrow(ph, I * sc, INK)}
          <text x={8} y={16} fontSize="11" fill={MUTED}>
            θ = {theta.toFixed(0)}°{err ? `，控制器用 θ̂ = θ ${err > 0 ? "+" : "−"} ${Math.abs(err)}°` : ""}
          </text>
          <text x={8} y={S - 8} fontSize="10" fill={MUTED}>
            黑色箭头：电流矢量 is；圆点：在各轴上的投影
          </text>
        </svg>
        <div className="mt-2 flex items-center gap-2">
          <button onClick={() => setPlaying(!playing)} className="flex h-8 items-center gap-1 rounded-lg border border-line px-3 text-[12px] hover:bg-stone-50">
            {playing ? <Pause size={13} /> : <Play size={13} />} {playing ? "暂停" : "旋转"}
          </button>
          <div className="flex-1">
            <Slider label="转速" value={speed} min={10} max={360} step={10} unit="°/s" onChange={setSpeed} />
          </div>
        </div>
      </div>

      <div className="min-w-0 space-y-4">
        <LinePlot
          title="三相电流（随电角度）"
          series={wave}
          height={190}
          xLabel="θe (°)"
          yLabel="A"
          xDomain={[0, 360]}
          cursorX={theta}
          xFmt={(v) => v.toFixed(0)}
        />
        <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
          <Slider label="电角度 θe" value={+theta.toFixed(0)} min={0} max={359} step={1} unit="°" onChange={(v) => { setPlaying(false); setTheta(v); }} />
          <Slider label="电流幅值 |is|" value={I} min={0.5} max={20} step={0.5} unit="A" onChange={setI} />
          <Slider label="电流角 γ（相对 d 轴）" value={gamma} min={0} max={180} step={1} unit="°" onChange={setGamma} hint="90° = 纯 q 轴（id = 0 控制）；>90° = 弱磁（负 id）" />
          <Slider label="角度估计误差 Δθ" value={err} min={-90} max={90} step={1} unit="°" onChange={setErr} hint="编码器零位偏、角度外推不准时会出现" />
        </div>
        <Readout
          rows={[
            ["ia / ib / ic", `${fmt(ia, 2)} / ${fmt(ib, 2)} / ${fmt(ic, 2)}`, `和 = ${fmt(ia + ib + ic, 3)}（三相平衡恒为 0）`],
            ["iα / iβ（Clarke）", `${fmt(ial, 2)} / ${fmt(ibe, 2)}`, "静止坐标系，仍是正弦量"],
            ["id / iq（Park）", `${fmt(id, 2)} / ${fmt(iq, 2)}`, err ? "角度有误差：电流漏到了 d 轴" : "旋转坐标系，稳态是直流量"],
            ["实际转矩分量", `${fmt(I * Math.sin(rad(gamma)), 2)} A`, `= |is|·sin γ；控制器以为是 ${fmt(iq, 2)} A`],
            ["转矩误差", `${fmt((Math.sin(rad(gamma)) * I - iq), 2)} A`, Math.abs(err) > 0 ? `Δθ = ${err}° 时转矩按 cos(Δθ) = ${fmt(Math.cos(rad(err)), 3)} 打折，并产生 d 轴分量` : "无"],
          ]}
        />
      </div>
    </div>
  );
}
