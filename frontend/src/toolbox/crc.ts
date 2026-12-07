/** 通用 CRC（宽度 8/16/32），参数按 Rocksoft 模型：width / poly / init / refin / refout / xorout。
 *  只支持 refin === refout（常见算法都是这样）。 */
export interface CrcPreset {
  key: string;
  name: string;
  width: 8 | 16 | 32;
  poly: number;
  init: number;
  refin: boolean;
  refout: boolean;
  xorout: number;
  check: number; // "123456789" 的结果，用于自检
  note?: string;
  /** 特殊实现：按 32 位小端字输入（硬件 CRC 单元） */
  variant?: "hw-word";
}

export const PRESETS: CrcPreset[] = [
  { key: "crc8", name: "CRC-8", width: 8, poly: 0x07, init: 0x00, refin: false, refout: false, xorout: 0x00, check: 0xf4 },
  { key: "crc8-maxim", name: "CRC-8/MAXIM（1-Wire）", width: 8, poly: 0x31, init: 0x00, refin: true, refout: true, xorout: 0x00, check: 0xa1 },
  { key: "crc8-j1850", name: "CRC-8/SAE-J1850", width: 8, poly: 0x1d, init: 0xff, refin: false, refout: false, xorout: 0xff, check: 0x4b },
  { key: "crc16-ccitt-false", name: "CRC-16/CCITT-FALSE", width: 16, poly: 0x1021, init: 0xffff, refin: false, refout: false, xorout: 0x0000, check: 0x29b1 },
  { key: "crc16-xmodem", name: "CRC-16/XMODEM", width: 16, poly: 0x1021, init: 0x0000, refin: false, refout: false, xorout: 0x0000, check: 0x31c3, note: "CANopen SDO 块传输用的就是这个（CANopenNode crc16-ccitt.c，初值 0）" },
  { key: "crc16-modbus", name: "CRC-16/MODBUS", width: 16, poly: 0x8005, init: 0xffff, refin: true, refout: true, xorout: 0x0000, check: 0x4b37 },
  { key: "crc16-kermit", name: "CRC-16/KERMIT", width: 16, poly: 0x1021, init: 0x0000, refin: true, refout: true, xorout: 0x0000, check: 0x2189 },
  { key: "crc32", name: "CRC-32（zlib / ISO-HDLC）", width: 32, poly: 0x04c11db7, init: 0xffffffff, refin: true, refout: true, xorout: 0xffffffff, check: 0xcbf43926, note: "Python zlib.crc32、FlashDB fdb_calc_crc32 的算法" },
  { key: "crc32c", name: "CRC-32C（Castagnoli）", width: 32, poly: 0x1edc6f41, init: 0xffffffff, refin: true, refout: true, xorout: 0xffffffff, check: 0xe3069283 },
  { key: "crc32-mpeg2", name: "CRC-32/MPEG-2", width: 32, poly: 0x04c11db7, init: 0xffffffff, refin: false, refout: false, xorout: 0x00000000, check: 0x0376e6e7 },
  {
    key: "hw-word", name: "GD32/STM32 硬件 CRC 单元（32 位字输入）", width: 32, poly: 0x04c11db7, init: 0xffffffff, refin: false, refout: false, xorout: 0, check: 0, variant: "hw-word",
    note: "复位值 0xFFFFFFFF、按 32 位字输入；内存是小端，所以每 4 字节先倒序再按 MPEG-2 计算（数据长度需为 4 的倍数）",
  },
];

const mask = (w: number) => (w === 32 ? 0xffffffff : (1 << w) - 1);

function reflect(v: number, w: number): number {
  let r = 0;
  for (let i = 0; i < w; i++) if (v & (1 << i)) r |= 1 << (w - 1 - i);
  return r >>> 0;
}

/** 标准 CRC-32（反射，0xEDB88320）的 256 项查表，可以替换其中若干项：
 *  有的固件为了和标准实现区分，会故意改动查表里的几项。 */
export function crc32Table(overrides: [number, number][] = []): number[] {
  const t: number[] = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    t.push(c >>> 0);
  }
  for (const [i, v] of overrides) t[i] = v >>> 0;
  return t;
}

/** 用给定查表算 CRC-32（初值 0xFFFFFFFF、结果取反，和 zlib 相同的流程） */
export function crc32WithTable(data: Uint8Array, t: number[]): number {
  let c = 0xffffffff;
  for (const b of data) c = ((c >>> 8) ^ t[(c ^ b) & 0xff]) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

/** 解析「索引 = 值」，一行一个，# 后是注释。例：17 = 0x12345678 */
export function parseTableOverrides(text: string): { entries: [number, number][]; error: string } {
  const entries: [number, number][] = [];
  for (const [n, raw] of text.split("\n").entries()) {
    const line = raw.split("#")[0].trim();
    if (!line) continue;
    const m = line.match(/^(0x[0-9a-f]+|\d+)\s*[=:]\s*(0x[0-9a-f]+|\d+)$/i);
    if (!m) return { entries: [], error: `第 ${n + 1} 行要写成「索引 = 值」` };
    const i = Number(m[1]), v = Number(m[2]);
    if (!(i >= 0 && i < 256)) return { entries: [], error: `第 ${n + 1} 行：索引要在 0~255` };
    if (!(v >= 0 && v <= 0xffffffff)) return { entries: [], error: `第 ${n + 1} 行：值超过 32 位` };
    entries.push([i, v]);
  }
  return { entries, error: "" };
}

export function crc(data: Uint8Array, p: CrcPreset): number {
  let bytes = data;
  if (p.variant === "hw-word") {
    bytes = new Uint8Array(data.length - (data.length % 4));
    for (let i = 0; i + 3 < data.length; i += 4) {
      bytes[i] = data[i + 3];
      bytes[i + 1] = data[i + 2];
      bytes[i + 2] = data[i + 1];
      bytes[i + 3] = data[i];
    }
  }
  const w = p.width;
  const m = mask(w);
  if (p.refin) {
    const rp = reflect(p.poly, w);
    let c = reflect(p.init, w);
    for (const b of bytes) {
      c = (c ^ b) >>> 0;
      for (let k = 0; k < 8; k++) c = c & 1 ? ((c >>> 1) ^ rp) >>> 0 : c >>> 1;
    }
    return ((c ^ p.xorout) & m) >>> 0;
  }
  const top = w === 32 ? 0x80000000 : 1 << (w - 1);
  let c = p.init & m;
  for (const b of bytes) {
    c = (c ^ (b << (w - 8))) >>> 0;
    for (let k = 0; k < 8; k++) c = (c & top ? ((c << 1) ^ p.poly) : c << 1) & m;
    c >>>= 0;
  }
  return ((c ^ p.xorout) & m) >>> 0;
}

export const CHECK_INPUT = new TextEncoder().encode("123456789");

/** "01 02 0x03,04" / "010203" → 字节；非法返回 null */
export function parseHex(s: string): Uint8Array | null {
  const t = s.replace(/0x/gi, "").replace(/[\s,;:]+/g, "");
  if (t.length === 0) return new Uint8Array();
  if (!/^[0-9a-fA-F]*$/.test(t) || t.length % 2) return null;
  const out = new Uint8Array(t.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(t.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const hex = (v: number, w: number) => "0x" + (v >>> 0).toString(16).toUpperCase().padStart(w / 4, "0");
export const bytesHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, "0")).join(" ");
