import { useMemo, useState } from "react";
import { LinePlot, MUTED, Readout, SERIES, Slider, fmt, range } from "./plot";

/** 电流环：被控对象 G(s) = 1/(Ls + R)，PI 写成 C(s) = Kp·(1 + ki/s)，ki = R/L（零极点对消）。
 *  控制延时 Td（计算 1 拍 + PWM 半拍 ≈ 1.5·Ts）。对消后开环 = ωc/s · e^(−sTd)，相位裕度 = 90° − ωc·Td。 */
export default function CurrentPi() {
  const [R, setR] = useState(0.32);        // Ω（相值）
  const [Lm, setLm] = useState(0.28);      // mH
  const [fs, setFs] = useState(20);        // kHz
  const [usePolicy, setUsePolicy] = useState(true); // 用示例整定公式 ωc = 1/(6·Ts)
  const [fcSet, setFcSet] = useState(800); // Hz，自定义带宽
  const [tdK, setTdK] = useState(1.5);     // 延时（Ts 的倍数）
  const [rAct, setRAct] = useState(1);     // 实际 R / 标称
  const [lAct, setLAct] = useState(1);     // 实际 L / 标称
  const [vdc, setVdc] = useState(48);
  const [step, setStep] = useState(5);

  const L = Lm / 1000;
  const Ts = 1 / (fs * 1000);
  const wcDesign = usePolicy ? 1 / (6 * Ts) : 2 * Math.PI * fcSet;
  const Kp = L * wcDesign;
  const ki = R / L; // 积分系数，等效积分增益 Ki = Kp·ki
  const Td = tdK * Ts;
  const Ra = R * rAct;
  const La = L * lAct;

  const bode = useMemo(() => {
    const fmax = (fs * 1000) / 2;
    const fsList = range(240, (i) => Math.pow(10, 1 + (i / 239) * (Math.log10(fmax) - 1)));
    const mag: number[] = [];
    const pha: number[] = [];
    let fc = NaN;
    let pm = NaN;
    fsList.forEach((f) => {
      const w = 2 * Math.PI * f;
      // C = Kp(1 + ki/(jw)) = Kp·(jw + ki)/(jw)；G = 1/(jw·La + Ra)
      const cRe = Kp, cIm = -(Kp * ki) / w;
      const gDen = { re: Ra, im: w * La };
      const gMag = 1 / Math.hypot(gDen.re, gDen.im);
      const gPh = -Math.atan2(gDen.im, gDen.re);
      const cMag = Math.hypot(cRe, cIm);
      const cPh = Math.atan2(cIm, cRe);
      const m = cMag * gMag;
      const p = cPh + gPh - w * Td;
      mag.push(20 * Math.log10(m));
      pha.push((p * 180) / Math.PI);
    });
    for (let i = 1; i < fsList.length; i++) {
      if (mag[i - 1] >= 0 && mag[i] < 0) {
        const k = mag[i - 1] / (mag[i - 1] - mag[i]);
        fc = fsList[i - 1] * Math.pow(fsList[i] / fsList[i - 1], k);
        pm = 180 + pha[i - 1] + k * (pha[i] - pha[i - 1]);
        break;
      }
    }
    return { fsList, mag, pha, fc, pm };
  }, [Kp, ki, Ra, La, Td, fs]);

  const sim = useMemo(() => {
    const a = Math.exp((-Ra * Ts) / La);
    const b = (1 - a) / Ra;
    const N = Math.min(600, Math.max(40, Math.ceil(10 / wcDesign / Ts)));
    const delay = Math.max(0, Math.round(tdK - 0.5)); // ZOH 本身约半拍，其余按整拍
    const umax = vdc / Math.sqrt(3);
    const buf: number[] = Array(delay).fill(0);
    let i = 0;
    let integ = 0;
    const t: number[] = [], y: number[] = [], r: number[] = [], u: number[] = [];
    for (let k = 0; k <= N; k++) {
      t.push((k * Ts) * 1000);
      y.push(i);
      r.push(step);
      const e = step - i;
      let cmd = Kp * e + integ;
      const sat = Math.abs(cmd) > umax;
      if (sat) cmd = Math.sign(cmd) * umax;
      else integ += Kp * ki * Ts * e; // 饱和时停积分（抗饱和）
      u.push(cmd);
      buf.push(cmd);
      const applied = buf.shift() ?? 0;
      i = a * i + b * applied;
    }
    const peak = Math.max(...y);
    const over = Math.max(0, ((peak - step) / step) * 100);
    const t10 = t[y.findIndex((v) => v >= 0.1 * step)];
    const t90 = t[y.findIndex((v) => v >= 0.9 * step)];
    let ts2 = NaN;
    for (let k = y.length - 1; k >= 0; k--) if (Math.abs(y[k] - step) > 0.02 * step) { ts2 = t[Math.min(k + 1, t.length - 1)]; break; }
    return { t, y, r, u, over, rise: t90 - t10, ts2, satAny: u.some((v) => Math.abs(v) >= umax - 1e-9), umax };
  }, [Ra, La, Ts, wcDesign, tdK, vdc, Kp, ki, step]);

  const fcDesign = wcDesign / (2 * Math.PI);
  const pmIdeal = 90 - (wcDesign * Td * 180) / Math.PI;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-x-6 gap-y-3 md:grid-cols-3">
        <Slider label="相电阻 R（标称）" value={R} min={0.05} max={3} step={0.01} unit="Ω" onChange={setR} />
        <Slider label="相电感 L（标称）" value={Lm} min={0.05} max={5} step={0.01} unit="mH" onChange={setLm} />
        <Slider label="电流环频率 fs" value={fs} min={5} max={40} step={1} unit="kHz" onChange={setFs} />
        <div className="text-[12px]">
          <div className="text-ink">带宽设计</div>
          <div className="mt-1 flex gap-1 rounded-lg bg-stone-100 p-1">
            <button onClick={() => setUsePolicy(true)} className={`flex-1 rounded-md py-1 ${usePolicy ? "bg-white font-medium shadow-sm" : "text-muted"}`}>示例公式</button>
            <button onClick={() => setUsePolicy(false)} className={`flex-1 rounded-md py-1 ${!usePolicy ? "bg-white font-medium shadow-sm" : "text-muted"}`}>自定义</button>
          </div>
          <div className="mt-1 text-[11px] text-muted">{usePolicy ? "Kp = L/(6·Ts)，即 ωc = fs/6 rad/s" : "Kp = L·ωc"}</div>
        </div>
        {!usePolicy && <Slider label="目标带宽 fc" value={fcSet} min={50} max={3000} step={10} unit="Hz" onChange={setFcSet} />}
        <Slider label="控制延时 Td" value={tdK} min={0.5} max={3} step={0.5} unit="×Ts" onChange={setTdK} hint="计算 1 拍 + PWM 保持半拍 ≈ 1.5" />
        <Slider label="实际 R / 标称" value={rAct} min={0.5} max={2} step={0.05} onChange={setRAct} hint="绕组发热 R 变大" />
        <Slider label="实际 L / 标称" value={lAct} min={0.3} max={1.5} step={0.05} onChange={setLAct} hint="大电流饱和 L 变小" />
        <Slider label="母线电压 Vdc" value={vdc} min={12} max={100} step={1} unit="V" onChange={setVdc} />
        <Slider label="阶跃指令" value={step} min={0.5} max={30} step={0.5} unit="A" onChange={setStep} />
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="min-w-0 space-y-3">
          <LinePlot
            title="开环 Bode · 幅值"
            series={[{ key: "m", label: "|L(jω)|", color: SERIES[0], xs: bode.fsList, ys: bode.mag }]}
            height={170}
            logX
            xLabel="Hz"
            yLabel="dB"
            hlines={[{ y: 0 }]}
            markers={isFinite(bode.fc) ? [{ x: bode.fc, label: `fc ${fmt(bode.fc, 0)} Hz` }] : []}
            xFmt={(v) => (v >= 1000 ? `${v / 1000}k` : `${v}`)}
            yFmt={(v) => v.toFixed(0)}
          />
          <LinePlot
            title="开环 Bode · 相位"
            series={[{ key: "p", label: "∠L(jω)", color: SERIES[0], xs: bode.fsList, ys: bode.pha }]}
            height={170}
            logX
            xLabel="Hz"
            yLabel="°"
            hlines={[{ y: -180, label: "−180°" }]}
            markers={isFinite(bode.fc) ? [{ x: bode.fc, label: `PM ${fmt(bode.pm, 1)}°` }] : []}
            xFmt={(v) => (v >= 1000 ? `${v / 1000}k` : `${v}`)}
            yFmt={(v) => v.toFixed(0)}
          />
        </div>
        <div className="min-w-0 space-y-3">
          <LinePlot
            title="阶跃响应（离散仿真，含延时和电压饱和）"
            series={[
              { key: "r", label: "指令", color: MUTED, xs: sim.t, ys: sim.r, dash: "4 3" },
              { key: "y", label: "电流", color: SERIES[0], xs: sim.t, ys: sim.y },
            ]}
            height={200}
            xLabel="ms"
            yLabel="A"
            xFmt={(v) => fmt(v, 2)}
          />
          <Readout
            rows={[
              ["Kp", fmt(Kp, 4), usePolicy ? "示例电机：kp ≈ 0.93" : "V/A"],
              ["ki = R/L", fmt(ki, 1), "示例电机：ki ≈ 1140；等效积分增益 Kp·ki = " + fmt(Kp * ki, 1)],
              ["设计带宽", `${fmt(fcDesign, 1)} Hz`, `ωc = ${fmt(wcDesign, 0)} rad/s`],
              ["实际穿越频率 / 相位裕度", `${fmt(bode.fc, 1)} Hz / ${fmt(bode.pm, 1)}°`, `理想对消时 PM = 90° − ωc·Td = ${fmt(pmIdeal, 1)}°`],
              ["超调 / 上升 / 2% 调节", `${fmt(sim.over, 1)}% / ${fmt(sim.rise, 3)} / ${fmt(sim.ts2, 3)} ms`, sim.satAny ? `电压饱和（±${fmt(sim.umax, 1)} V），响应受限` : ""],
            ]}
          />
        </div>
      </div>
      <div className="rounded-lg bg-stone-50 px-3 py-2 text-[12px] leading-relaxed text-stone-700">
        零极点对消：取 ki = R/L 让 PI 的零点抵消电机的电气极点，开环就只剩积分器 ωc/s（加上延时）。带宽受延时限制：ωc 越大，ωc·Td 吃掉的相位越多。
        把「实际 L / 标称」调小（电感饱和），穿越频率会升高、相位裕度下降，超调变大；调「实际 R」主要影响低频，对消失配时会出现缓慢爬升的尾巴。
      </div>
    </div>
  );
}
