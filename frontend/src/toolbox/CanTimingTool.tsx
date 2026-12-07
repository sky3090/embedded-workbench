import { useEffect, useMemo, useState } from "react";
import { Input, Select, cx } from "../components/ui";
import { LIMITS, solve, type Solution } from "./canTiming";

const RATES = [10e3, 20e3, 50e3, 100e3, 125e3, 250e3, 500e3, 800e3, 1e6];
const DATA_RATES = [1e6, 2e6, 4e6, 5e6, 8e6];
const fmtRate = (r: number) => (r >= 1e6 ? `${r / 1e6} Mbps` : `${r / 1e3} kbps`);

// 「我的配置」：用户自己填的 BRP/TSEG1/TSEG2（多组逗号分隔），在结果里打标记；只存在这个浏览器里
type Mine = { brp: number; tseg1: number; tseg2: number }[];
function parseMine(text: string): Mine {
  return text.split(/[,，;\s]+/).map((x) => x.split("/").map(Number)).filter((a) => a.length === 3 && a.every((n) => n > 0)).map(([brp, tseg1, tseg2]) => ({ brp, tseg1, tseg2 }));
}

function Table({ sols, mine }: { sols: Solution[]; mine: Mine }) {
  if (!sols.length) return <div className="rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-700">没有整数分频的解：换一个时钟或放宽限制</div>;
  return (
    <table className="w-full text-[12px]">
      <thead className="text-left text-muted">
        <tr>
          <th className="py-1 pr-2 font-medium">分频 BRP</th>
          <th className="py-1 pr-2 font-medium">TQ 数</th>
          <th className="py-1 pr-2 font-medium">TSEG1</th>
          <th className="py-1 pr-2 font-medium">TSEG2</th>
          <th className="py-1 pr-2 font-medium">SJW</th>
          <th className="py-1 pr-2 font-medium">采样点</th>
          <th className="py-1 pr-2 font-medium">TQ 宽度</th>
          <th className="py-1 font-medium">寄存器（TQ−1）</th>
        </tr>
      </thead>
      <tbody>
        {sols.slice(0, 10).map((s, i) => {
          const isMine = mine.some((p) => p.brp === s.brp && p.tseg1 === s.tseg1 && p.tseg2 === s.tseg2);
          return (
            <tr key={s.brp} className={cx("border-t border-line font-mono", i === 0 && "bg-emerald-50/50")}>
              <td className="py-1 pr-2">{s.brp}</td>
              <td className="py-1 pr-2">{s.tq}</td>
              <td className="py-1 pr-2">{s.tseg1}</td>
              <td className="py-1 pr-2">{s.tseg2}</td>
              <td className="py-1 pr-2">{s.sjw}</td>
              <td className={cx("py-1 pr-2", Math.abs(s.spErr) > 0.02 && "text-amber-700")}>{(s.sp * 100).toFixed(1)}%</td>
              <td className="py-1 pr-2">{s.tqNs.toFixed(1)} ns</td>
              <td className="py-1 text-muted">
                BS1={s.tseg1 - 1} BS2={s.tseg2 - 1} SJW={s.sjw - 1}
                {isMine && <span className="ml-2 rounded bg-accent px-1 py-0.5 font-sans text-[10px] text-white">我的配置</span>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export default function CanTimingTool() {
  const [mine, setMine] = useState(() => localStorage.getItem("wb.can.mine") ?? "");
  const [mineData, setMineData] = useState(() => localStorage.getItem("wb.can.mineData") ?? "");
  useEffect(() => localStorage.setItem("wb.can.mine", mine), [mine]);
  useEffect(() => localStorage.setItem("wb.can.mineData", mineData), [mineData]);
  const [clk, setClk] = useState(280);
  const [lim, setLim] = useState("gd32");
  const [rate, setRate] = useState(1e6);
  const [sp, setSp] = useState(80);
  const [fd, setFd] = useState(true);
  const [drate, setDrate] = useState(5e6);
  const [dsp, setDsp] = useState(75);

  const L = LIMITS[lim];
  const nom = useMemo(() => solve(clk * 1e6, rate, sp / 100, L.nominal), [clk, rate, sp, L]);
  const dat = useMemo(() => (fd ? solve(clk * 1e6, drate, dsp / 100, L.data) : []), [clk, drate, dsp, fd, L]);

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <label className="text-[12px]">
          CAN 时钟（MHz）
          <Input type="number" value={clk} onChange={(e) => setClk(Number(e.target.value) || 1)} />
        </label>
        <label className="col-span-2 text-[12px] md:col-span-3">
          控制器限制
          <Select value={lim} onChange={(e) => setLim(e.target.value)}>
            {Object.entries(LIMITS).map(([k, v]) => (
              <option key={k} value={k}>{v.label}</option>
            ))}
          </Select>
        </label>
        <label className="text-[12px]">
          仲裁段波特率
          <Select value={rate} onChange={(e) => setRate(Number(e.target.value))}>
            {RATES.map((r) => <option key={r} value={r}>{fmtRate(r)}</option>)}
          </Select>
        </label>
        <label className="text-[12px]">
          目标采样点（%）
          <Input type="number" value={sp} onChange={(e) => setSp(Number(e.target.value))} />
        </label>
        <label className="flex items-end gap-2 pb-2 text-[12px]">
          <input type="checkbox" checked={fd} onChange={(e) => setFd(e.target.checked)} className="accent-accent" /> CAN FD 数据段
        </label>
        {fd && (
          <>
            <label className="text-[12px]">
              数据段波特率
              <Select value={drate} onChange={(e) => setDrate(Number(e.target.value))}>
                {DATA_RATES.map((r) => <option key={r} value={r}>{fmtRate(r)}</option>)}
              </Select>
            </label>
            <label className="text-[12px]">
              数据段采样点（%）
              <Input type="number" value={dsp} onChange={(e) => setDsp(Number(e.target.value))} />
            </label>
          </>
        )}
      </div>

      <div>
        <div className="mb-1 text-[13px] font-semibold">仲裁段 {fmtRate(rate)}（第一行为推荐：误差最小、采样点最近、TQ 最多）</div>
        <Table sols={nom} mine={parseMine(mine)} />
      </div>
      {fd && (
        <div>
          <div className="mb-1 text-[13px] font-semibold">数据段 {fmtRate(drate)}</div>
          <Table sols={dat} mine={parseMine(mineData)} />
          {drate > 1e6 && (
            <div className="mt-2 text-[11px] text-muted">数据段 &gt; 1 Mbps 时一般要开发送延时补偿（TDC）。仲裁段和数据段分频相同时 TDC 更容易配置。</div>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <span className="text-muted">标记我的配置（BRP/TSEG1/TSEG2，多组用逗号）</span>
        <div className="w-48"><Input className="h-8 font-mono text-[12px]" placeholder="仲裁段，如 10/13/2" value={mine} onChange={(e) => setMine(e.target.value)} /></div>
        {fd && <div className="w-48"><Input className="h-8 font-mono text-[12px]" placeholder="数据段，如 2/5/2" value={mineData} onChange={(e) => setMineData(e.target.value)} /></div>}
        <span className="text-[11px] text-muted">只保存在这个浏览器里</span>
      </div>
      <div className="rounded-lg bg-stone-50 px-3 py-2 text-[12px] leading-relaxed text-stone-700">
        一位 = 1（同步段）+ TSEG1 + TSEG2 个 TQ，采样点 = (1 + TSEG1) / 总 TQ。CANopen（CiA 301）推荐采样点约 87.5%，CAN FD 数据段常用 70%~80%；
        总线上各节点采样点要接近。寄存器字段通常写「TQ 数 − 1」，具体以芯片手册为准。
      </div>
    </div>
  );
}
