/** CAN / CAN FD 位时序求解。一位 = 1（同步段）+ TSEG1 + TSEG2 个 TQ；采样点 = (1 + TSEG1) / 总 TQ。
 *  寄存器里一般写 “TQ 数 − 1”。 */
export interface Limits {
  brpMax: number;
  tseg1Max: number;
  tseg2Max: number;
  sjwMax: number;
  tqMin: number;
}

export interface Solution {
  brp: number;
  tq: number;
  tseg1: number;
  tseg2: number;
  sjw: number;
  bitrate: number;
  errPpm: number;
  sp: number;
  spErr: number;
  tqNs: number;
}

export const LIMITS: Record<string, { label: string; nominal: Limits; data: Limits }> = {
  gd32: {
    label: "GD32 CAN / CAN FD（常用范围，具体以手册为准）",
    nominal: { brpMax: 1024, tseg1Max: 64, tseg2Max: 32, sjwMax: 32, tqMin: 8 },
    data: { brpMax: 32, tseg1Max: 16, tseg2Max: 8, sjwMax: 8, tqMin: 5 },
  },
  bxcan: {
    label: "经典 bxCAN（STM32F1/F4 等：BS1 ≤ 16，BS2 ≤ 8，SJW ≤ 4）",
    nominal: { brpMax: 1024, tseg1Max: 16, tseg2Max: 8, sjwMax: 4, tqMin: 8 },
    data: { brpMax: 1024, tseg1Max: 16, tseg2Max: 8, sjwMax: 4, tqMin: 8 },
  },
  mcan: {
    label: "Bosch M_CAN（STM32G4/H7 FDCAN 等）",
    nominal: { brpMax: 512, tseg1Max: 256, tseg2Max: 128, sjwMax: 128, tqMin: 8 },
    data: { brpMax: 32, tseg1Max: 32, tseg2Max: 16, sjwMax: 16, tqMin: 5 },
  },
};

/** 列出可行解：比特率误差优先，其次采样点误差，再其次 TQ 多（分辨率高）。 */
export function solve(clkHz: number, bitrate: number, spTarget: number, lim: Limits, tolPpm = 0): Solution[] {
  const out: Solution[] = [];
  const maxTq = 1 + lim.tseg1Max + lim.tseg2Max;
  for (let brp = 1; brp <= lim.brpMax; brp++) {
    const tqExact = clkHz / (brp * bitrate);
    const tq = Math.round(tqExact);
    if (tq < lim.tqMin || tq > maxTq) continue;
    const actual = clkHz / (brp * tq);
    const errPpm = ((actual - bitrate) / bitrate) * 1e6;
    if (Math.abs(errPpm) > tolPpm + 1e-6) continue;
    // 采样点尽量贴近目标
    let best: Solution | null = null;
    for (let tseg2 = 1; tseg2 <= lim.tseg2Max; tseg2++) {
      const tseg1 = tq - 1 - tseg2;
      if (tseg1 < 1 || tseg1 > lim.tseg1Max) continue;
      const sp = (1 + tseg1) / tq;
      const spErr = sp - spTarget;
      if (!best || Math.abs(spErr) < Math.abs(best.spErr)) {
        best = { brp, tq, tseg1, tseg2, sjw: Math.min(tseg2, lim.sjwMax), bitrate: actual, errPpm, sp, spErr, tqNs: (brp / clkHz) * 1e9 };
      }
    }
    if (best) out.push(best);
  }
  out.sort((a, b) => Math.abs(a.errPpm) - Math.abs(b.errPpm) || Math.abs(a.spErr) - Math.abs(b.spErr) || b.tq - a.tq);
  return out;
}
