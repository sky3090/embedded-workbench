import { useMemo, useState } from "react";
import { INK, LinePlot, MUTED, Readout, SERIES, Slider, fmt, range } from "./plot";

/** 中心对齐 PWM、下桥电阻在计数谷底采样（常见做法：定时器中心对齐，一个比较通道在谷底触发 ADC）。
 *  时间轴以谷底为 0，范围 ±Ts/2。上管在 |t| ≥ (1−d)·Ts/2 时导通；死区插在每个开通沿上。
 *  下管导通区间 [−(1−d)Ts/2 + DT, +(1−d)Ts/2]，采样从 0 开始持续 ts。
 *  条件：振铃在采样前结束 → (1−d)Ts/2 − DT ≥ t_settle；采样在下管关断前完成 → (1−d)Ts/2 ≥ ts。 */
export default function Deadtime() {
  const [fsw, setFsw] = useState(20);        // kHz
  const [dtNs, setDtNs] = useState(300);     // 死区 ns
  const [duty, setDuty] = useState(0.9);     // 该相占空比（上管）
  const [settle, setSettle] = useState(3);   // 采样放大器建立时间 µs
  const [tsNs, setTsNs] = useState(43);      // ADC 采样时间 ns

  const Ts = 1000 / fsw;                     // µs
  const DT = dtNs / 1000;
  const ts = tsNs / 1000;
  const half = ((1 - duty) * Ts) / 2;        // 谷底到开关沿的时间
  const lOn = -half + DT;                    // 下管开通时刻（谷底前，负值）
  const before = half - DT;                  // 下管开通到采样点
  const marginBefore = before - settle;
  const marginAfter = half - ts;
  const ok = marginBefore >= 0 && marginAfter >= 0;
  const dMax = Math.max(0, 1 - (2 * Math.max(settle + DT, ts)) / Ts);

  const curve = useMemo(() => {
    const xs = range(101, (i) => 0.5 + i * 0.005);
    return [{ key: "m", label: "采样前余量", color: SERIES[0], xs, ys: xs.map((d) => ((1 - d) * Ts) / 2 - DT - settle) }];
  }, [Ts, DT, settle]);

  // ---- 时序图（viewBox 缩放）
  const W = 620;
  const L = 56;
  const R = 16;
  const tx = (t: number) => L + ((t + Ts / 2) / Ts) * (W - L - R);
  const row = (i: number) => 22 + i * 34;
  const hLevel = (on: boolean, y: number) => (on ? y : y + 18);
  const hOn = (t: number) => t <= -half || t >= half + DT;
  const lOnF = (t: number) => t >= lOn && t <= half;
  const ts_ = range(601, (i) => -Ts / 2 + (i * Ts) / 600);
  const wave = (f: (t: number) => boolean, y: number) =>
    ts_.map((t, i) => `${i ? "L" : "M"}${tx(t).toFixed(1)},${hLevel(f(t), y)}`).join("");
  // 采样电阻上的信号：下管导通时有电流，开通后有衰减振铃
  const tau = Math.max(settle / 4, 0.05);
  const shunt = ts_
    .map((t, i) => {
      const y0 = row(3) + 22;
      let v = 0;
      if (lOnF(t)) {
        const dtOn = t - lOn;
        v = 1 + Math.exp(-dtOn / tau) * Math.cos((dtOn / tau) * 3.5) * 0.9;
      }
      return `${i ? "L" : "M"}${tx(t).toFixed(1)},${(y0 - v * 14).toFixed(1)}`;
    })
    .join("");
  const cmp = 1 - duty; // 载波归一化后的比较值

  return (
    <div className="space-y-4">
      <svg viewBox={`0 0 ${W} 200`} className="w-full max-w-[760px]">
        {/* 载波（谷底在中间） */}
        <text x={4} y={row(0) + 12} fontSize="10.5" fill={INK}>载波</text>
        <polyline points={`${tx(-Ts / 2)},${row(0)} ${tx(0)},${row(0) + 24} ${tx(Ts / 2)},${row(0)}`} fill="none" stroke={MUTED} />
        <line x1={tx(-Ts / 2)} x2={tx(Ts / 2)} y1={row(0) + 24 * (1 - cmp)} y2={row(0) + 24 * (1 - cmp)} stroke={MUTED} strokeDasharray="3 3" />
        <text x={tx(Ts / 2) - 2} y={row(0) + 24 * (1 - cmp) - 3} textAnchor="end" fontSize="9" fill={MUTED}>比较值</text>
        {/* 上管 / 下管 */}
        <text x={4} y={row(1) + 12} fontSize="10.5" fill={INK}>上管</text>
        <path d={wave(hOn, row(1))} fill="none" stroke={SERIES[1]} strokeWidth={2} />
        <text x={4} y={row(2) + 12} fontSize="10.5" fill={INK}>下管</text>
        <path d={wave(lOnF, row(2))} fill="none" stroke={SERIES[0]} strokeWidth={2} />
        {/* 死区阴影 */}
        {[[-half, lOn], [half, half + DT]].map(([a, b], i) => (
          <rect key={i} x={tx(a)} y={row(1) - 2} width={Math.max(0.5, tx(b) - tx(a))} height={row(2) + 22 - row(1)} fill="#ec4647" opacity={0.15} />
        ))}
        {/* 采样电阻信号 */}
        <text x={4} y={row(3) + 14} fontSize="10.5" fill={INK}>采样信号</text>
        <path d={shunt} fill="none" stroke={SERIES[2]} strokeWidth={2} />
        {/* 振铃建立区 */}
        <rect x={tx(lOn)} y={row(3) - 2} width={Math.max(0, tx(Math.min(lOn + settle, Ts / 2)) - tx(lOn))} height={26} fill="#f2a600" opacity={0.15} />
        {/* ADC 采样窗口 */}
        <rect x={tx(0)} y={row(3) - 4} width={Math.max(2, tx(ts) - tx(0))} height={30} fill={ok ? "#00b894" : "#ec4647"} opacity={0.55} />
        <line x1={tx(0)} x2={tx(0)} y1={8} y2={row(3) + 30} stroke={INK} strokeDasharray="2 3" />
        <text x={tx(0) + 4} y={10} fontSize="10" fill={INK}>谷底：ADC 触发</text>
        <text x={tx(-Ts / 2)} y={196} fontSize="10" fill={MUTED}>−Ts/2</text>
        <text x={tx(Ts / 2)} y={196} textAnchor="end" fontSize="10" fill={MUTED}>+Ts/2（{Ts} µs 周期）</text>
        <text x={tx(0)} y={196} textAnchor="middle" fontSize="10" fill={MUTED}>
          红：死区 · 黄：振铃建立 · {ok ? "绿" : "红"}：采样
        </text>
      </svg>

      <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-3">
        <Slider label="该相占空比 d（上管）" value={duty} min={0.5} max={1} step={0.005} onChange={setDuty} hint="SVPWM 满调制时顶部两相都约 89%" />
        <Slider label="PWM 频率" value={fsw} min={5} max={40} step={1} unit="kHz" onChange={setFsw} />
        <Slider label="死区" value={dtNs} min={0} max={2000} step={10} unit="ns" onChange={setDtNs} hint="示例：约 300 ns" />
        <Slider label="采样放大器建立时间" value={settle} min={0} max={8} step={0.1} unit="µs" onChange={setSettle} hint="CSA + 100 pF 估 3~5 µs（未实测）" />
        <Slider label="ADC 采样时间" value={tsNs} min={10} max={3000} step={1} unit="ns" onChange={setTsNs} hint="示例：1.5 个周期 ≈ 43 ns" />
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 [&>*]:min-w-0">
        <Readout
          rows={[
            ["下管开通 → 采样点", `${fmt(before, 3)} µs`, "= (1−d)·Ts/2 − 死区"],
            ["振铃余量", <span key="b" className={marginBefore >= 0 ? "text-emerald-700" : "text-red-600"}>{fmt(marginBefore, 3)} µs</span>, marginBefore >= 0 ? "采样前已建立" : "采样时信号还没稳定"],
            ["采样结束余量", <span key="a" className={marginAfter >= 0 ? "text-emerald-700" : "text-red-600"}>{fmt(marginAfter, 3)} µs</span>, "采样结束到下管关断"],
            ["最大可用占空比", `${(dMax * 100).toFixed(1)}%`, "超过它，这一相的电流就采不准"],
            ["示例设置", "限幅 1.0 / 钳位 95%", `95% 时窗口仅 ${fmt(((1 - 0.95) * Ts) / 2 - DT, 2)} µs`],
          ]}
        />
        <LinePlot
          title="采样前余量 vs 占空比"
          series={curve}
          height={180}
          xLabel="占空比"
          yLabel="µs"
          xFmt={(v) => (v * 100).toFixed(0) + "%"}
          cursorX={duty}
          hlines={[{ y: 0, label: "0：刚好够" }]}
        />
      </div>
      <div className="rounded-lg bg-stone-50 px-3 py-2 text-[12px] leading-relaxed text-stone-700">
        三电阻采样每个周期只需要两相：丢掉占空比最大的那一相（动态选相）。但 SVPWM 在扇区边界附近，顶部两相占空比几乎相等（满调制约 89%），两相窗口都不够——这就是《高调制比过流》文档里
        “即使做了动态选相，扇区边界附近仍然采不准”，尖峰频率是电频率的 6 倍。办法：限制调制比、加长采样窗口（降频 / 减小死区 / 换更快的运放），或在窗口不够时用上一拍的值。
      </div>
    </div>
  );
}
