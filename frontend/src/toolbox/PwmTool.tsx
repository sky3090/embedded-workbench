import { useMemo, useState } from "react";
import { Readout, fmt } from "../kb/plot";
import { Input, Select } from "../components/ui";

/** 高级定时器死区发生器 DTG[7:0]（GD32 / STM32 通用编码），tDTS = 1 / 定时器时钟（CKDIV = 1）：
 *  0xxxxxxx：DT = DTG[6:0] × tDTS
 *  10xxxxxx：DT = (64 + DTG[5:0]) × 2 × tDTS
 *  110xxxxx：DT = (32 + DTG[4:0]) × 8 × tDTS
 *  111xxxxx：DT = (32 + DTG[4:0]) × 16 × tDTS */
export function encodeDtg(ticks: number): { dtg: number; actual: number } | null {
  const t = Math.round(ticks);
  if (t <= 127) return { dtg: t, actual: t };
  if (t <= (64 + 63) * 2) {
    const k = Math.max(0, Math.round(t / 2) - 64);
    return { dtg: 0x80 | k, actual: (64 + k) * 2 };
  }
  if (t <= (32 + 31) * 8) {
    const k = Math.max(0, Math.round(t / 8) - 32);
    return { dtg: 0xc0 | k, actual: (32 + k) * 8 };
  }
  if (t <= (32 + 31) * 16) {
    const k = Math.max(0, Math.round(t / 16) - 32);
    return { dtg: 0xe0 | k, actual: (32 + k) * 16 };
  }
  return null;
}

export default function PwmTool() {
  const [clk, setClk] = useState(280);
  const [mode, setMode] = useState<"center" | "edge">("center");
  const [f, setF] = useState(20);
  const [bits, setBits] = useState(16);
  const [dtNs, setDtNs] = useState(300);
  const [vdc, setVdc] = useState(48);

  const r = useMemo(() => {
    const fclk = clk * 1e6;
    const target = f * 1e3;
    const max = bits === 32 ? 0xffffffff : 0xffff;
    for (let psc = 0; psc <= 0xffff; psc++) {
      const fcnt = fclk / (psc + 1);
      const arr = mode === "center" ? Math.round(fcnt / (2 * target)) : Math.round(fcnt / target) - 1;
      if (arr <= max && arr >= 1) {
        const actual = mode === "center" ? fcnt / (2 * arr) : fcnt / (arr + 1);
        const steps = mode === "center" ? arr : arr + 1;
        return { psc, arr, actual, err: ((actual - target) / target) * 1e6, steps, tick: 1e9 / fcnt };
      }
    }
    return null;
  }, [clk, mode, f, bits]);

  const tdts = 1e3 / clk; // ns
  const dtg = encodeDtg(dtNs / tdts);
  const dtActual = dtg ? dtg.actual * tdts : NaN;
  const Ts = 1e6 / (f * 1e3); // µs

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <label className="text-[12px]">定时器时钟（MHz）<Input type="number" value={clk} onChange={(e) => setClk(Number(e.target.value) || 1)} /></label>
        <label className="text-[12px]">
          计数模式
          <Select value={mode} onChange={(e) => setMode(e.target.value as "center" | "edge")}>
            <option value="center">中心对齐</option>
            <option value="edge">边沿对齐</option>
          </Select>
        </label>
        <label className="text-[12px]">PWM 频率（kHz）<Input type="number" value={f} onChange={(e) => setF(Number(e.target.value) || 1)} /></label>
        <label className="text-[12px]">
          计数器位宽
          <Select value={bits} onChange={(e) => setBits(Number(e.target.value))}>
            <option value={16}>16 位</option>
            <option value={32}>32 位</option>
          </Select>
        </label>
        <label className="text-[12px]">死区（ns）<Input type="number" value={dtNs} onChange={(e) => setDtNs(Number(e.target.value) || 0)} /></label>
        <label className="text-[12px]">母线电压（V）<Input type="number" value={vdc} onChange={(e) => setVdc(Number(e.target.value) || 0)} /></label>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div>
          <div className="mb-1 text-[13px] font-semibold">计数器</div>
          {r ? (
            <Readout
              rows={[
                ["PSC（预分频，寄存器值）", r.psc, `计数时钟 ${fmt(clk / (r.psc + 1), 4)} MHz`],
                ["ARR（自动重装载）", r.arr, mode === "center" ? "中心对齐：周期 = 2·ARR 个计数" : "边沿对齐：周期 = ARR+1 个计数"],
                ["实际频率", `${fmt(r.actual / 1e3, 5)} kHz`, `误差 ${fmt(r.err, 1)} ppm`],
                ["占空比分辨率", `${r.steps} 级（${fmt(Math.log2(r.steps), 3)} 位）`, `CCR 每步 ${fmt((r.tick * (mode === "center" ? 2 : 1)), 3)} ns 脉宽`],
                ["示例", "280 MHz 中心对齐 ARR = 7000", "→ 20 kHz"],
              ]}
            />
          ) : (
            <div className="text-[12px] text-red-600">找不到合适的 PSC/ARR</div>
          )}
        </div>
        <div>
          <div className="mb-1 text-[13px] font-semibold">死区（DTG 编码，tDTS = {fmt(tdts, 4)} ns）</div>
          {dtg ? (
            <Readout
              rows={[
                ["DTG 寄存器值", `${dtg.dtg}（0x${dtg.dtg.toString(16).toUpperCase().padStart(2, "0")}）`, dtg.dtg < 128 ? "直接计数段：DT = DTG × tDTS" : "分段编码"],
                ["实际死区", `${fmt(dtActual, 4)} ns`, `目标 ${dtNs} ns`],
                ["占 PWM 周期", `${fmt((dtActual / 1000 / Ts) * 100, 3)}%`, `周期 ${fmt(Ts, 4)} µs`],
                ["死区电压误差", `≈ ${fmt((dtActual / 1000 / Ts) * vdc, 3)} V`, "≈ DT/Ts × Vdc，方向随电流符号变（死区补偿要补的就是它）"],
                ["示例", "deadtime = 84", "84 × 3.571 ns ≈ 300 ns"],
              ]}
            />
          ) : (
            <div className="text-[12px] text-red-600">死区太长，超出 DTG 最大编码（{fmt(((32 + 31) * 16 * tdts) / 1000, 3)} µs），需要加大 CKDIV</div>
          )}
        </div>
      </div>
    </div>
  );
}
