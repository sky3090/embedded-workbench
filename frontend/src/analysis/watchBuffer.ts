/** 变量监视的前端缓冲：按数据流（mem / jscope）存 t + 多列，增量追加；画图时按像素列做 min/max 抽样。 */

export interface StreamChunk {
  key: string;
  names: string[];
  seq: number;
  gap: boolean;
  t: number[];
  cols: (number | null)[][];
}

class Grow {
  a: Float64Array;
  n = 0;
  constructor(cap = 4096) {
    this.a = new Float64Array(cap);
  }
  push(v: number) {
    if (this.n === this.a.length) {
      const b = new Float64Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
  drop(k: number) {
    this.a.copyWithin(0, k, this.n);
    this.n -= k;
  }
}

export class StreamBuf {
  names: string[] = [];
  t = new Grow();
  cols: Grow[] = [];
  seq = 0;
  cap: number;
  constructor(cap = 400_000) {
    this.cap = cap;
  }

  append(ch: StreamChunk) {
    if (ch.names.join("\u0001") !== this.names.join("\u0001")) {
      // 列变了（重新开始监视）：清空
      this.names = ch.names;
      this.t = new Grow();
      this.cols = ch.names.map(() => new Grow());
    }
    if (ch.gap && this.t.n) {
      // 中间丢了数据：插一行 NaN 让曲线断开，不要把两段连起来
      this.t.push(ch.t.length ? ch.t[0] : this.t.a[this.t.n - 1]);
      this.cols.forEach((c) => c.push(NaN));
    }
    for (let i = 0; i < ch.t.length; i++) {
      this.t.push(ch.t[i]);
      for (let j = 0; j < this.cols.length; j++) {
        const v = ch.cols[j]?.[i];
        this.cols[j].push(v === null || v === undefined ? NaN : v);
      }
    }
    this.seq = ch.seq;
    const over = this.t.n - this.cap;
    if (over > this.cap / 10) {
      this.t.drop(over);
      this.cols.forEach((c) => c.drop(over));
    }
  }

  get length() {
    return this.t.n;
  }
  get tEnd() {
    return this.t.n ? this.t.a[this.t.n - 1] : 0;
  }
  get tStart() {
    return this.t.n ? this.t.a[0] : 0;
  }

  /** 第一个 t >= x 的下标 */
  lowerBound(x: number) {
    let lo = 0, hi = this.t.n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.t.a[m] < x) lo = m + 1;
      else hi = m;
    }
    return lo;
  }

  /** 离 x 最近的点的下标（没有点返回 -1） */
  nearest(x: number) {
    if (!this.t.n) return -1;
    const i = this.lowerBound(x);
    if (i <= 0) return 0;
    if (i >= this.t.n) return this.t.n - 1;
    return x - this.t.a[i - 1] <= this.t.a[i] - x ? i - 1 : i;
  }

  stats(col: number, t0: number, t1: number) {
    const i0 = this.lowerBound(t0), i1 = this.lowerBound(t1 + 1e-12);
    const c = this.cols[col];
    let n = 0, sum = 0, sq = 0, min = Infinity, max = -Infinity, last = NaN;
    if (!c) return { n, last, min: NaN, max: NaN, mean: NaN, std: NaN };
    for (let i = i0; i < i1; i++) {
      const v = c.a[i];
      if (!isFinite(v)) continue;
      n++; sum += v; sq += v * v; last = v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const mean = n ? sum / n : NaN;
    return { n, last, min: n ? min : NaN, max: n ? max : NaN, mean, std: n ? Math.sqrt(Math.max(0, sq / n - mean * mean)) : NaN };
  }

  clear() {
    this.t = new Grow();
    this.cols = this.names.map(() => new Grow());
  }
}

/** 按像素列抽样：每列保留 min/max（保证尖峰不丢）。返回 [x像素, y值] 序列，NaN 表示断开。 */
export function decimate(buf: StreamBuf, col: number, t0: number, t1: number, width: number): [number, number][] {
  const c = buf.cols[col];
  if (!c || width <= 0 || t1 <= t0) return [];
  const i0 = Math.max(0, buf.lowerBound(t0) - 1), i1 = Math.min(buf.length, buf.lowerBound(t1) + 1);
  const n = i1 - i0;
  const px = (t: number) => ((t - t0) / (t1 - t0)) * width;
  const out: [number, number][] = [];
  if (n <= width * 2) {
    for (let i = i0; i < i1; i++) out.push([px(buf.t.a[i]), c.a[i]]);
    return out;
  }
  // 每个像素列保留最小值和最大值，按出现的先后顺序输出（尖峰不丢，形状不变）
  let curX = -1, mn = Infinity, mx = -Infinity, iMn = 0, iMx = 0, gap = false;
  const flush = () => {
    if (curX < 0) return;
    if (gap) out.push([curX, NaN]);
    if (mn === Infinity) return;
    if (iMn === iMx) out.push([curX, mn]);
    else if (iMn < iMx) out.push([curX, mn], [curX, mx]);
    else out.push([curX, mx], [curX, mn]);
  };
  for (let i = i0; i < i1; i++) {
    const x = Math.floor(px(buf.t.a[i]));
    if (x !== curX) {
      flush();
      curX = x; mn = Infinity; mx = -Infinity; gap = false;
    }
    const v = c.a[i];
    if (!isFinite(v)) { gap = true; continue; }
    if (v < mn) { mn = v; iMn = i; }
    if (v > mx) { mx = v; iMx = i; }
  }
  flush();
  return out;
}

/** 数值显示：枚举名 / 十六进制 / 普通 */
export function fmtValue(v: number, opts: { hex?: boolean; enumMap?: Record<string, string> | null; digits?: number } = {}) {
  if (!isFinite(v)) return "—";
  if (opts.enumMap && Number.isInteger(v) && opts.enumMap[String(v)]) return `${v} ${opts.enumMap[String(v)]}`;
  if (opts.hex && Number.isInteger(v)) return "0x" + (v >>> 0).toString(16).toUpperCase().padStart(8, "0");
  const a = Math.abs(v);
  if (Number.isInteger(v) && a < 1e12) return String(v);
  if (a !== 0 && (a >= 1e6 || a < 1e-3)) return v.toExponential(3);
  return (+v.toFixed(opts.digits ?? 4)).toString();
}

export function fmtBytes(n: number) {
  const a = Math.abs(n);
  if (a >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + " MiB";
  if (a >= 1024) return (n / 1024).toFixed(1) + " KiB";
  return n + " B";
}

export const hex8 = (v: number) => "0x" + (v >>> 0).toString(16).toUpperCase().padStart(8, "0");
