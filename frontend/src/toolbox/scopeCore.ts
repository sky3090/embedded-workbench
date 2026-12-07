/** 示波器核心：数据缓冲、协议解析、窗口统计。和界面无关，可单独测试。 */

export const JUSTFLOAT_TAIL = [0x00, 0x00, 0x80, 0x7f];

export interface ChannelStats {
  last: number;
  min: number;
  max: number;
  mean: number;
}

export class ScopeBuffer {
  data: number[][] = []; // 每通道一个数组，长度都等于 total
  total = 0;
  names: string[] = [];
  count = 0; // 累计收到的帧数（不受容量上限影响），用来算帧率
  cap: number;
  constructor(cap = 20000) {
    this.cap = cap;
  }

  push(vals: number[]): void {
    vals.forEach((v, i) => {
      if (!this.data[i]) this.data[i] = Array(this.total).fill(NaN);
      this.data[i].push(v);
    });
    for (let i = vals.length; i < this.data.length; i++) this.data[i].push(NaN);
    this.total++;
    this.count++;
    if (this.total > this.cap) {
      const drop = this.total - this.cap;
      this.data.forEach((a) => a.splice(0, drop));
      this.total = this.cap;
    }
  }

  clear(): void {
    this.data = [];
    this.total = 0;
    this.names = [];
  }

  /** 最近 win 个点的下标范围 [start, end) */
  window(win: number): [number, number] {
    return [Math.max(0, this.total - win), this.total];
  }

  stats(win: number): ChannelStats[] {
    const [s, e] = this.window(win);
    return this.data.map((a) => {
      let mn = Infinity, mx = -Infinity, sum = 0, cnt = 0, last = NaN;
      for (let i = s; i < e; i++) {
        const v = a[i];
        if (!isFinite(v)) continue;
        if (v < mn) mn = v;
        if (v > mx) mx = v;
        sum += v;
        cnt++;
        last = v;
      }
      return cnt ? { last, min: mn, max: mx, mean: sum / cnt } : { last: NaN, min: NaN, max: NaN, mean: NaN };
    });
  }
}

/** 文本协议（兼容 VOFA+ FireWater）：每行一组数，逗号/空格/分号分隔；可带 "名字:" 前缀，
 *  前缀里的名字个数与数值个数一致时当作通道名。 */
export class TextParser {
  private buf = "";
  private out: ScopeBuffer;
  constructor(out: ScopeBuffer) {
    this.out = out;
  }
  feed(chunk: string): void {
    this.buf += chunk;
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop() ?? "";
    for (const line of lines) {
      const cut = line.lastIndexOf(":");
      const body = cut >= 0 ? line.slice(cut + 1) : line;
      const vals = body.split(/[,\s;]+/).filter(Boolean).map(Number);
      if (!vals.length || !vals.every((v) => isFinite(v))) continue;
      if (cut > 0) {
        const ns = line.slice(0, cut).split(/[,\s;]+/).filter(Boolean);
        if (ns.length === vals.length) this.out.names = ns;
      }
      this.out.push(vals);
    }
    if (this.buf.length > 4096) this.buf = ""; // 长时间没有换行：丢弃，防止内存增长
  }
}

/** 二进制协议（兼容 VOFA+ JustFloat）：nch 个小端 float + 帧尾 00 00 80 7F；失步时逐字节找帧尾。 */
export class JustFloatParser {
  private buf: number[] = [];
  private out: ScopeBuffer;
  private nch: number;
  constructor(out: ScopeBuffer, nch: number) {
    this.out = out;
    this.nch = nch;
  }
  feed(bytes: Uint8Array): void {
    const b = this.buf;
    for (const x of bytes) b.push(x);
    const frame = this.nch * 4 + 4;
    let i = 0;
    while (b.length - i >= frame) {
      const t = i + this.nch * 4;
      if (b[t] === JUSTFLOAT_TAIL[0] && b[t + 1] === JUSTFLOAT_TAIL[1] && b[t + 2] === JUSTFLOAT_TAIL[2] && b[t + 3] === JUSTFLOAT_TAIL[3]) {
        const dv = new DataView(new Uint8Array(b.slice(i, t)).buffer);
        this.out.push(Array.from({ length: this.nch }, (_, k) => dv.getFloat32(k * 4, true)));
        i += frame;
      } else {
        i++;
      }
    }
    this.buf = b.slice(i);
  }
}

/** 演示信号：三相正弦 + 噪声，按文本协议输出，返回 [文本, 新的 t] */
export function demoChunk(t: number, samples: number, fs = 1000, f = 5, amp = 5, noise = 0.2): [string, number] {
  let s = "";
  for (let k = 0; k < samples; k++) {
    t += 1 / fs;
    const w = 2 * Math.PI * f * t;
    const n = () => (Math.random() - 0.5) * noise;
    s += `ia,ib,ic:${(amp * Math.cos(w) + n()).toFixed(3)},${(amp * Math.cos(w - 2.094) + n()).toFixed(3)},${(amp * Math.cos(w + 2.094) + n()).toFixed(3)}\n`;
  }
  return [s, t];
}
