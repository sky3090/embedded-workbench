import { useState } from "react";
import { Readout, fmt } from "../kb/plot";
import { Input, Select } from "../components/ui";

const CYCLES = [1.5, 2.5, 3.5, 7.5, 12.5, 13.5, 28.5, 41.5, 55.5, 71.5, 144.5, 239.5, 479.5];

/** ADC 采样：采样电容经 (Rs + Rain) 充电，要建立到 1/2 LSB 以内：
 *  t_s ≥ (Rs + Rain) · Cadc · ln(2^(N+1))。反推允许的最大源阻抗。 */
export default function AdcTool() {
  const [fadc, setFadc] = useState(35);     // MHz
  const [cyc, setCyc] = useState(1.5);
  const [bits, setBits] = useState(12);
  const [rs, setRs] = useState(50);         // Ω，信号源输出阻抗（运放输出约几十 Ω）
  const [rain, setRain] = useState(1000);   // Ω，ADC 内部开关电阻（查手册）
  const [cadc, setCadc] = useState(7);      // pF，采样电容（查手册）
  // 电流采样链
  const [shunt, setShunt] = useState(2);    // mΩ
  const [gain, setGain] = useState(20);
  const [vref, setVref] = useState(3.3);
  const [bias, setBias] = useState(1.65);

  const tclk = 1000 / fadc; // ns
  const ts = cyc * tclk;
  const tconv = (cyc + bits + 0.5) * tclk;
  const k = Math.log(Math.pow(2, bits + 1));
  const tau = ((rs + rain) * cadc * 1e-12) * 1e9; // ns
  const need = tau * k;
  const rsMax = (ts * 1e-9) / (cadc * 1e-12 * k) - rain;
  const effBits = ts / tau / Math.LN2 - 1; // 实际能建立到的精度（位）

  const ipos = (vref - bias) / (gain * shunt * 1e-3);
  const ineg = bias / (gain * shunt * 1e-3);
  const lsb = (vref / Math.pow(2, bits)) / (gain * shunt * 1e-3);

  return (
    <div className="space-y-5">
      <div className="text-[13px] font-semibold">采样时间是否足够</div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <label className="text-[12px]">ADC 时钟（MHz）<Input type="number" value={fadc} onChange={(e) => setFadc(Number(e.target.value) || 1)} /></label>
        <label className="text-[12px]">
          采样周期数
          <Select value={cyc} onChange={(e) => setCyc(Number(e.target.value))}>
            {CYCLES.map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
        </label>
        <label className="text-[12px]">分辨率（位）<Input type="number" value={bits} onChange={(e) => setBits(Number(e.target.value) || 12)} /></label>
        <label className="text-[12px]">源阻抗 Rs（Ω）<Input type="number" value={rs} onChange={(e) => setRs(Number(e.target.value) || 0)} /></label>
        <label className="text-[12px]">内部电阻 Rain（Ω）<Input type="number" value={rain} onChange={(e) => setRain(Number(e.target.value) || 0)} /></label>
        <label className="text-[12px]">采样电容（pF）<Input type="number" value={cadc} onChange={(e) => setCadc(Number(e.target.value) || 0)} /></label>
      </div>
      <Readout
        rows={[
          ["采样时间", `${fmt(ts, 4)} ns`, `${cyc} × ${fmt(tclk, 4)} ns`],
          ["单次转换总时间", `${fmt(tconv, 4)} ns`, `采样 + ${bits}.5 个转换周期`],
          ["建立到 ½ LSB 需要", <span key="n" className={need <= ts ? "text-emerald-700" : "text-red-600"}>{fmt(need, 4)} ns</span>, `τ = (Rs + Rain)·C = ${fmt(tau, 3)} ns，×ln(2^${bits + 1})`],
          ["实际建立精度", `${fmt(Math.max(0, effBits), 3)} 位`, need <= ts ? "够" : "不够：采到的是没充满的电压，结果偏小且受上一通道影响"],
          ["允许的最大源阻抗", rsMax > 0 ? `${fmt(rsMax, 4)} Ω` : "无（采样时间连 Rain 都不够）", "超过就要加采样周期或在输入端加缓冲电容"],
        ]}
      />
      <div className="text-[11px] text-muted">
        例如 ADC 时钟约 35 MHz 时 1.5 个采样周期 ≈ 43 ns。Rain、采样电容请以芯片数据手册为准，这里的默认值只是典型量级。
      </div>

      <div className="border-t border-line pt-4 text-[13px] font-semibold">电流采样链：量程与分辨率</div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <label className="text-[12px]">采样电阻（mΩ）<Input type="number" value={shunt} onChange={(e) => setShunt(Number(e.target.value) || 0.1)} /></label>
        <label className="text-[12px]">运放增益（V/V）<Input type="number" value={gain} onChange={(e) => setGain(Number(e.target.value) || 1)} /></label>
        <label className="text-[12px]">ADC 参考（V）<Input type="number" value={vref} onChange={(e) => setVref(Number(e.target.value) || 1)} /></label>
        <label className="text-[12px]">零电流偏置（V）<Input type="number" value={bias} onChange={(e) => setBias(Number(e.target.value) || 0)} /></label>
      </div>
      <Readout
        rows={[
          ["正向满量程", `+${fmt(ipos, 4)} A`, "(Vref − 偏置) / (增益 × R)"],
          ["反向满量程", `−${fmt(ineg, 4)} A`, "偏置 / (增益 × R)"],
          ["1 LSB 对应电流", `${fmt(lsb * 1000, 4)} mA`, `${bits} 位 ADC`],
          ["采样电阻功耗（10 A 时）", `${fmt(100 * shunt * 1e-3, 3)} W`, "I² × R"],
        ]}
      />
      <div className="text-[11px] text-muted">采样电阻和增益是示例值，填上你板子的实际参数。量程要覆盖峰值电流和过流保护阈值，并留出余量。</div>
    </div>
  );
}
