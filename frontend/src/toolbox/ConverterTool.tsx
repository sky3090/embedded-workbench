import { useMemo, useState } from "react";
import { Input, Select, cx } from "../components/ui";
import { bytesHex, parseHex } from "./crc";

type T = "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "u64" | "i64" | "f32" | "f64";
const SIZE: Record<T, number> = { u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, f32: 4, f64: 8 };
const TYPES = Object.keys(SIZE) as T[];
const CNAME: Record<T, string> = { u8: "uint8_t", i8: "int8_t", u16: "uint16_t", i16: "int16_t", u32: "uint32_t", i32: "int32_t", u64: "uint64_t", i64: "int64_t", f32: "float", f64: "double" };

function toBytes(v: string, t: T, le: boolean): Uint8Array | string {
  const dv = new DataView(new ArrayBuffer(SIZE[t]));
  const s = v.trim();
  try {
    if (t === "f32" || t === "f64") {
      const x = Number(s);
      if (!isFinite(x) && !/^[-+]?(inf|nan)/i.test(s)) return "不是数字";
      t === "f32" ? dv.setFloat32(0, x, le) : dv.setFloat64(0, x, le);
    } else if (t === "u64" || t === "i64") {
      const x = BigInt(s);
      t === "u64" ? dv.setBigUint64(0, BigInt.asUintN(64, x), le) : dv.setBigInt64(0, BigInt.asIntN(64, x), le);
    } else {
      if (!/^[-+]?(0x[0-9a-f]+|0b[01]+|\d+)$/i.test(s)) return "不是整数（支持 0x / 0b 前缀）";
      const x = Number(s.startsWith("-") ? -Number(s.slice(1)) : Number(s));
      const bits = SIZE[t] * 8;
      const min = t.startsWith("i") ? -(2 ** (bits - 1)) : 0;
      const max = t.startsWith("i") ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
      if (x < min || x > max) return `超出 ${CNAME[t]} 范围 [${min}, ${max}]`;
      ({ u8: () => dv.setUint8(0, x), i8: () => dv.setInt8(0, x), u16: () => dv.setUint16(0, x, le), i16: () => dv.setInt16(0, x, le), u32: () => dv.setUint32(0, x, le), i32: () => dv.setInt32(0, x, le) } as Record<string, () => void>)[t]();
    }
  } catch {
    return "无法解析";
  }
  return new Uint8Array(dv.buffer);
}

function read(b: Uint8Array, t: T, le: boolean): string {
  if (b.length < SIZE[t]) return "—";
  const dv = new DataView(b.buffer, b.byteOffset, SIZE[t]);
  switch (t) {
    case "u8": return String(dv.getUint8(0));
    case "i8": return String(dv.getInt8(0));
    case "u16": return String(dv.getUint16(0, le));
    case "i16": return String(dv.getInt16(0, le));
    case "u32": return String(dv.getUint32(0, le));
    case "i32": return String(dv.getInt32(0, le));
    case "u64": return dv.getBigUint64(0, le).toString();
    case "i64": return dv.getBigInt64(0, le).toString();
    case "f32": return String(dv.getFloat32(0, le));
    case "f64": return String(dv.getFloat64(0, le));
  }
}

function BitGrid({ bytes }: { bytes: Uint8Array }) {
  // 按大端从高位到低位展示（数值的位序，与内存字节序无关）
  const bits: number[] = [];
  for (const b of bytes) for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
  const n = bits.length;
  return (
    <div className="flex flex-wrap gap-y-2 font-mono text-[11px]">
      {Array.from({ length: n / 8 }, (_, byte) => (
        <div key={byte} className="mr-2 flex">
          {bits.slice(byte * 8, byte * 8 + 8).map((v, i) => {
            const idx = n - 1 - (byte * 8 + i);
            return (
              <div key={i} className="flex w-5 flex-col items-center">
                <span className="text-[9px] text-stone-400">{idx}</span>
                <span className={cx("flex h-5 w-5 items-center justify-center rounded-sm", v ? "bg-ink text-white" : "bg-stone-100 text-stone-400")}>{v}</span>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export default function ConverterTool() {
  const [val, setVal] = useState("1.0");
  const [type, setType] = useState<T>("f32");
  const [hexIn, setHexIn] = useState("00 00 80 3F");
  const [qn, setQn] = useState(15);
  const [qw, setQw] = useState(16);
  const [qv, setQv] = useState("0.5");

  const enc = useMemo(() => toBytes(val, type, true), [val, type]);
  const be = typeof enc === "string" ? null : Uint8Array.from(enc).reverse();
  const parsed = parseHex(hexIn);

  const q = useMemo(() => {
    const x = Number(qv);
    if (!isFinite(x)) return null;
    const scale = 2 ** qn;
    const min = -(2 ** (qw - 1));
    const max = 2 ** (qw - 1) - 1;
    let raw = Math.round(x * scale);
    const sat = raw > max || raw < min;
    raw = Math.min(max, Math.max(min, raw));
    return { raw, back: raw / scale, sat, err: raw / scale - x, range: [min / scale, max / scale], lsb: 1 / scale, hex: ((raw < 0 ? raw + 2 ** qw : raw) >>> 0).toString(16).toUpperCase().padStart(qw / 4, "0") };
  }, [qv, qn, qw]);

  return (
    <div className="space-y-6">
      <section>
        <div className="mb-2 text-[13px] font-semibold">数值 → 字节</div>
        <div className="flex flex-wrap gap-2">
          <div className="w-64"><Input className="font-mono" value={val} onChange={(e) => setVal(e.target.value)} placeholder="1.5 / -3 / 0x1F" /></div>
          <div className="w-40">
            <Select value={type} onChange={(e) => setType(e.target.value as T)}>
              {TYPES.map((t) => <option key={t} value={t}>{CNAME[t]}</option>)}
            </Select>
          </div>
        </div>
        {typeof enc === "string" ? (
          <div className="mt-2 text-[12px] text-red-600">{enc}</div>
        ) : (
          <div className="mt-3 space-y-2 text-[12px]">
            <div className="flex gap-3"><span className="w-28 text-muted">小端（内存顺序）</span><span className="font-mono">{bytesHex(enc)}</span></div>
            <div className="flex gap-3"><span className="w-28 text-muted">大端</span><span className="font-mono">{be && bytesHex(be)}</span></div>
            {type === "f32" && (
              <div className="flex gap-3">
                <span className="w-28 text-muted">IEEE 754</span>
                <span className="font-mono">
                  符号 {(be![0] >> 7) & 1} · 指数 {(((be![0] & 0x7f) << 1) | (be![1] >> 7)) - 127}（偏置后）· 尾数 0x{(((be![1] & 0x7f) << 16) | (be![2] << 8) | be![3]).toString(16).toUpperCase().padStart(6, "0")}
                </span>
              </div>
            )}
            <div className="pt-1"><BitGrid bytes={be!} /></div>
          </div>
        )}
      </section>

      <section className="border-t border-line pt-4">
        <div className="mb-2 text-[13px] font-semibold">字节 → 各种类型（比如 CAN 报文、内存 dump）</div>
        <Input className="font-mono" value={hexIn} onChange={(e) => setHexIn(e.target.value)} placeholder="00 00 80 3F" />
        {parsed === null ? (
          <div className="mt-2 text-[12px] text-red-600">不是合法的十六进制字节</div>
        ) : (
          <table className="mt-3 w-full text-[12px]">
            <thead className="text-left text-muted">
              <tr><th className="py-1 font-medium">类型</th><th className="py-1 font-medium">小端解释</th><th className="py-1 font-medium">大端解释</th></tr>
            </thead>
            <tbody>
              {TYPES.filter((t) => SIZE[t] <= Math.max(1, parsed.length)).map((t) => (
                <tr key={t} className="border-t border-line font-mono">
                  <td className="py-1 font-sans text-muted">{CNAME[t]}</td>
                  <td className="py-1">{read(parsed, t, true)}</td>
                  <td className="py-1">{read(parsed, t, false)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="border-t border-line pt-4">
        <div className="mb-2 text-[13px] font-semibold">Q 格式定点数</div>
        <div className="flex flex-wrap items-end gap-3 text-[12px]">
          <label>实数<div className="w-40"><Input className="font-mono" value={qv} onChange={(e) => setQv(e.target.value)} /></div></label>
          <label>字长<div className="w-24"><Select value={qw} onChange={(e) => setQw(Number(e.target.value))}><option value={16}>16 位</option><option value={32}>32 位</option></Select></div></label>
          <label>小数位 n（Q{qw - 1 - qn}.{qn}）<div className="w-24"><Input type="number" value={qn} onChange={(e) => setQn(Math.max(0, Math.min(qw - 1, Number(e.target.value))))} /></div></label>
        </div>
        {q && (
          <div className="mt-3 grid grid-cols-2 gap-2 font-mono text-[12px] md:grid-cols-4">
            <div><div className="font-sans text-muted">整数原始值</div>{q.raw}（0x{q.hex}）</div>
            <div><div className="font-sans text-muted">还原</div>{q.back}</div>
            <div><div className="font-sans text-muted">量化误差</div>{q.err.toExponential(2)}</div>
            <div><div className="font-sans text-muted">范围 / 分辨率</div>[{q.range[0]}, {q.range[1].toPrecision(6)}] / {q.lsb.toExponential(2)}</div>
          </div>
        )}
        {q?.sat && <div className="mt-1 text-[12px] text-red-600">超出范围，已饱和</div>}
      </section>
    </div>
  );
}
