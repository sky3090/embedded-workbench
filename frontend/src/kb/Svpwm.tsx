import { Pause, Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { INK, LinePlot, MUTED, Readout, SERIES, Slider, fmt, rad, range } from "./plot";

const [CA, CB, CC] = SERIES;
const VEC = ["100", "110", "010", "011", "001", "101"]; // V1..V6 开关状态 (a b c)

/** 最大值最小值法（零序注入）。
 *  m：调制比 = |Vref| / (Vdc/√3)，m ≤ 1 为线性区。返回三相占空比 0..1（过调制时钳位）。 */
function minMaxDuty(m: number, th: number): [number, number, number] {
  const v = m / Math.sqrt(3); // 以 Vdc 为单位的相电压幅值
  const va = v * Math.cos(th);
  const vb = v * Math.cos(th - (2 * Math.PI) / 3);
  const vc = v * Math.cos(th + (2 * Math.PI) / 3);
  const vcom = (Math.max(va, vb, vc) + Math.min(va, vb, vc)) / 2;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return [clamp(0.5 + va - vcom), clamp(0.5 + vb - vcom), clamp(0.5 + vc - vcom)];
}

/** 按扇区计算：T1 = m·Ts·sin(60°−α)，T2 = m·Ts·sin(α)，T0 = Ts − T1 − T2 */
function sectorTimes(m: number, thDeg: number) {
  const t = ((thDeg % 360) + 360) % 360;
  const sector = Math.floor(t / 60) + 1;
  const a = rad(t - (sector - 1) * 60);
  let T1 = m * Math.sin(Math.PI / 3 - a);
  let T2 = m * Math.sin(a);
  let over = false;
  if (T1 + T2 > 1) {
    over = true;
    const k = T1 + T2;
    T1 /= k;
    T2 /= k;
  }
  return { sector, alpha: t - (sector - 1) * 60, T1, T2, T0: Math.max(0, 1 - T1 - T2), over };
}

export default function Svpwm() {
  const [m, setM] = useState(0.8);
  const [theta, setTheta] = useState(40);
  const [playing, setPlaying] = useState(false);
  const fsw = 20; // kHz，示例 PWM 频率
  const Ts = 1000 / fsw; // µs

  useEffect(() => {
    if (!playing) return;
    let last = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      setTheta((v) => (v + ((t - last) / 1000) * 45) % 360);
      last = t;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  const st = sectorTimes(m, theta);
  const [da, db, dc] = minMaxDuty(m, rad(theta));
  const sorted = [da, db, dc].sort((x, y) => y - x);

  const saddle = useMemo(() => {
    const xs = range(181, (i) => i * 2);
    const d = xs.map((x) => minMaxDuty(m, rad(x)));
    return [
      { key: "a", label: "da", color: CA, xs, ys: d.map((v) => v[0]) },
      { key: "b", label: "db", color: CB, xs, ys: d.map((v) => v[1]) },
      { key: "c", label: "dc", color: CC, xs, ys: d.map((v) => v[2]) },
    ];
  }, [m]);

  // ---- 六边形
  const S = 300;
  const Rv = 120; // 基本矢量长度（2/3 Vdc）对应像素
  const c = S / 2;
  const P = (ang: number, len: number) => [c + len * Math.cos(ang), c - len * Math.sin(ang)];
  const hex = range(6, (k) => P(rad(k * 60), Rv));
  const rCircle = Rv * (Math.sqrt(3) / 2); // 线性区内切圆：Vdc/√3
  const vLen = m * rCircle;
  const [vx, vy] = P(rad(theta), vLen);
  const k1 = st.sector - 1;
  const [ax, ay] = P(rad(k1 * 60), st.T1 * Rv);
  const [bx, by] = [vx - (ax - c), vy - (ay - c)];
  const sectorPoly = [P(rad(k1 * 60), Rv), P(rad((k1 + 1) * 60), Rv)];

  // ---- 七段式时序：中心对齐，一个周期内各相高电平居中
  const W = 520;
  const H = 150;
  const px = (t: number) => 40 + (t / Ts) * (W - 100);
  const rows: [string, number, string][] = [
    ["A", da, CA],
    ["B", db, CB],
    ["C", dc, CC],
  ];
  // 七段边界：按占空比从大到小排出切换时刻
  const edges = Array.from(new Set([0, ...[da, db, dc].flatMap((d) => [(1 - d) / 2, (1 + d) / 2]), 1].map((x) => +x.toFixed(4)))).sort((x, y) => x - y);
  const stateAt = (t: number) => rows.map(([, d]) => (t >= (1 - d) / 2 && t <= (1 + d) / 2 ? "1" : "0")).join("");

  return (
    <div className="grid grid-cols-1 gap-5 xl:grid-cols-[320px_1fr]">
      <div>
        <svg width={S} height={S} className="mx-auto block">
          <polygon points={`${c},${c} ${sectorPoly[0].join(",")} ${sectorPoly[1].join(",")}`} fill="#fdece6" />
          <polygon points={hex.map((p) => p.join(",")).join(" ")} fill="none" stroke={MUTED} />
          <circle cx={c} cy={c} r={rCircle} fill="none" stroke={MUTED} strokeDasharray="4 4" />
          {hex.map(([x, y], k) => (
            <g key={k}>
              <line x1={c} y1={c} x2={x} y2={y} stroke="#d6d4ce" />
              <text x={c + (x - c) * 1.13} y={c + (y - c) * 1.13} dy="0.32em" textAnchor="middle" fontSize="10.5" fill={INK}>
                V{k + 1}
              </text>
              <text x={c + (x - c) * 1.13} y={c + (y - c) * 1.13 + 12} dy="0.32em" textAnchor="middle" fontSize="9" fill={MUTED}>
                {VEC[k]}
              </text>
            </g>
          ))}
          {/* 分解：T1/Ts·Vk + T2/Ts·Vk+1 */}
          <line x1={c} y1={c} x2={ax} y2={ay} stroke={CA} strokeWidth={2.5} />
          <line x1={ax} y1={ay} x2={vx} y2={vy} stroke={CC} strokeWidth={2.5} />
          <line x1={c} y1={c} x2={bx} y2={by} stroke={CC} strokeDasharray="3 3" />
          <line x1={bx} y1={by} x2={vx} y2={vy} stroke={CA} strokeDasharray="3 3" />
          <line x1={c} y1={c} x2={vx} y2={vy} stroke={INK} strokeWidth={2.5} />
          <circle cx={vx} cy={vy} r={4.5} fill={st.over ? "#ec4647" : INK} stroke="#fff" strokeWidth={2} />
          <text x={8} y={16} fontSize="11" fill={MUTED}>
            扇区 {st.sector}，扇区内角 {st.alpha.toFixed(0)}°
          </text>
          <text x={8} y={S - 8} fontSize="10" fill={MUTED}>
            虚线圆 = 线性区边界 Vdc/√3；六边形 = 最大可达
          </text>
        </svg>
        <div className="mt-2 flex items-center gap-2">
          <button onClick={() => setPlaying(!playing)} className="flex h-8 items-center gap-1 rounded-lg border border-line px-3 text-[12px] hover:bg-stone-50">
            {playing ? <Pause size={13} /> : <Play size={13} />} {playing ? "暂停" : "旋转"}
          </button>
          <span className="text-[11px] text-muted">
            <span style={{ color: CA }}>━</span> T1/Ts·V{st.sector} <span style={{ color: CC }}>━</span> T2/Ts·V{(st.sector % 6) + 1}
          </span>
        </div>
      </div>

      <div className="min-w-0 space-y-4">
        <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-2">
          <Slider label="参考矢量角 θ" value={+theta.toFixed(0)} min={0} max={359} step={1} unit="°" onChange={(v) => { setPlaying(false); setTheta(v); }} />
          <Slider label="调制比 m = |Vref| / (Vdc/√3)" value={m} min={0} max={1.2} step={0.01} onChange={setM} hint={m > 1 ? "超过 1：进入过调制，输出不再是圆形轨迹" : "≤ 1：线性区"} />
        </div>

        <div>
          <div className="mb-1 pl-1 text-[12px] font-medium text-ink">一个 PWM 周期（{fsw} kHz，中心对齐七段式）</div>
          <svg viewBox={`0 0 ${W} ${H}`} className="w-full max-w-[640px]">
            {/* 三角载波：两端谷底（下管全通 000），中间峰值（上管全通 111） */}
            <polyline points={`${px(0)},${44} ${px(Ts / 2)},${18} ${px(Ts)},${44}`} fill="none" stroke={MUTED} />
            <text x={4} y={30} fontSize="10" fill={MUTED}>载波</text>
            {rows.map(([name, d, color], i) => {
              const y = 58 + i * 26;
              return (
                <g key={name}>
                  <text x={4} y={y + 10} fontSize="11" fill={INK}>{name}</text>
                  <line x1={px(0)} x2={px(Ts)} y1={y + 16} y2={y + 16} stroke="#e6e4df" />
                  <rect x={px(((1 - d) / 2) * Ts)} y={y} width={Math.max(0, px(d * Ts) - px(0))} height={16} rx={2} fill={color} opacity={0.85} />
                  <text x={px(Ts) + 4} y={y + 12} fontSize="10" fill={INK}>{(d * 100).toFixed(1)}%</text>
                </g>
              );
            })}
            {edges.slice(0, -1).map((e, i) => {
              const mid = (e + edges[i + 1]) / 2;
              const s = stateAt(mid);
              const zero = s === "000" || s === "111";
              return (
                <g key={i}>
                  <line x1={px(e * Ts)} x2={px(e * Ts)} y1={52} y2={136} stroke="#d6d4ce" strokeDasharray="2 2" />
                  {edges[i + 1] - e > 0.03 && (
                    <text x={px(mid * Ts)} y={146} textAnchor="middle" fontSize="9" fill={zero ? MUTED : INK}>
                      {s}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          <div className="pl-1 text-[11px] text-muted">底部是每段的开关状态：两端 000、中间 111 是零矢量，其余是两个相邻的有效矢量。</div>
        </div>

        <LinePlot title="三相占空比（马鞍波）" series={saddle} height={170} xLabel="θ (°)" xDomain={[0, 360]} yDomain={[0, 1]} cursorX={theta} xFmt={(v) => v.toFixed(0)} yFmt={(v) => (v * 100).toFixed(0) + "%"} />

        <Readout
          rows={[
            ["按扇区：T1 / T2 / T0", `${fmt(st.T1 * Ts, 2)} / ${fmt(st.T2 * Ts, 2)} / ${fmt(st.T0 * Ts, 2)} µs`, st.over ? "过调制：按比例缩小 T1、T2，T0 = 0" : `Ts = ${Ts} µs`],
            ["最大值最小值法：da / db / dc", `${(da * 100).toFixed(1)}% / ${(db * 100).toFixed(1)}% / ${(dc * 100).toFixed(1)}%`, "零序注入的写法"],
            ["两种方法对照", `${fmt((sorted[0] - sorted[1]) * Ts, 2)} / ${fmt((sorted[1] - sorted[2]) * Ts, 2)} µs`, st.sector % 2 ? "最大−中间、中间−最小占空比之差，分别等于 T1、T2" : "最大−中间、中间−最小占空比之差，偶数扇区里分别等于 T2、T1"],
            ["最大占空比", `${(sorted[0] * 100).toFixed(1)}%`, sorted[0] > 0.9 ? "超过 90%：下桥采样窗口不够（见「死区与采样窗口」）" : ""],
            ["输出相电压幅值", `${fmt(Math.min(m, 1.155) / Math.sqrt(3), 3)} × Vdc`, `48 V 母线 ≈ ${fmt((48 * Math.min(m, 1.155)) / Math.sqrt(3), 1)} V`],
          ]}
        />
      </div>
    </div>
  );
}
