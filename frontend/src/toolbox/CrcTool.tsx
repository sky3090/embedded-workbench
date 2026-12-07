import { useEffect, useMemo, useState } from "react";
import { Select, Textarea, cx } from "../components/ui";
import { CHECK_INPUT, PRESETS, bytesHex, crc, crc32Table, crc32WithTable, hex, parseHex, parseTableOverrides } from "./crc";

export default function CrcTool() {
  const [mode, setMode] = useState<"text" | "hex" | "file">("hex");
  const [text, setText] = useState("123456789");
  const [hexText, setHexText] = useState("31 32 33 34 35 36 37 38 39");
  const [file, setFile] = useState<{ name: string; data: Uint8Array } | null>(null);
  const [sel, setSel] = useState("all");

  const data: Uint8Array | null = mode === "text" ? new TextEncoder().encode(text) : mode === "hex" ? parseHex(hexText) : file?.data ?? null;
  const rows = useMemo(() => {
    if (!data) return [];
    return PRESETS.filter((p) => sel === "all" || p.key === sel).map((p) => ({ p, v: crc(data, p), selfOk: p.variant === "hw-word" ? null : crc(CHECK_INPUT, p) === p.check }));
  }, [data, sel]);
  const std = data ? crc(data, PRESETS.find((p) => p.key === "crc32")!) : 0;
  // 自定义查表：只存在这个浏览器里，不上传、不进仓库
  const [tableText, setTableText] = useState(() => localStorage.getItem("wb.crc.table") ?? "");
  useEffect(() => localStorage.setItem("wb.crc.table", tableText), [tableText]);
  const ov = useMemo(() => parseTableOverrides(tableText), [tableText]);
  const custom = data && ov.entries.length && !ov.error ? crc32WithTable(data, crc32Table(ov.entries)) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-lg bg-stone-100 p-1 text-[12px]">
          {([["hex", "十六进制"], ["text", "文本（UTF-8）"], ["file", "文件"]] as const).map(([k, l]) => (
            <button key={k} onClick={() => setMode(k)} className={cx("rounded-md px-3 py-1", mode === k ? "bg-white font-medium shadow-sm" : "text-muted")}>{l}</button>
          ))}
        </div>
        <div className="w-80">
          <Select value={sel} onChange={(e) => setSel(e.target.value)}>
            <option value="all">全部算法</option>
            {PRESETS.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
          </Select>
        </div>
      </div>
      {mode === "hex" && <Textarea className="min-h-20 font-mono text-[12.5px]" value={hexText} onChange={(e) => setHexText(e.target.value)} />}
      {mode === "text" && <Textarea className="min-h-20 font-mono text-[12.5px]" value={text} onChange={(e) => setText(e.target.value)} />}
      {mode === "file" && (
        <div className="text-[12px]">
          <input
            type="file"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setFile({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
            }}
          />
          {file && <span className="ml-2 text-muted">{file.name}，{file.data.length} 字节（在浏览器本地计算，不上传）</span>}
        </div>
      )}
      {data === null ? (
        <div className="text-[12px] text-red-600">不是合法的十六进制字节</div>
      ) : (
        <>
          <div className="text-[11px] text-muted">{data.length} 字节{data.length > 0 && data.length <= 32 ? `：${bytesHex(data)}` : ""}</div>
          <table className="w-full text-[12.5px]">
            <thead className="text-left text-[11px] text-muted">
              <tr>
                <th className="py-1 font-medium">算法</th>
                <th className="py-1 font-medium">结果</th>
                <th className="py-1 font-medium">参数（poly / init / refin·refout / xorout）</th>
                <th className="py-1 font-medium">自检</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ p, v, selfOk }) => (
                <tr key={p.key} className="border-t border-line align-top">
                  <td className="py-1.5 pr-3">
                    {p.name}
                    {p.note && <div className="text-[11px] leading-snug text-muted">{p.note}</div>}
                  </td>
                  <td className="py-1.5 pr-3 font-mono font-semibold">{p.variant === "hw-word" && data.length % 4 ? <span className="font-sans font-normal text-amber-700">长度不是 4 的倍数</span> : hex(v, p.width)}</td>
                  <td className="py-1.5 pr-3 font-mono text-[11px] text-muted">
                    {hex(p.poly, p.width)} / {hex(p.init, p.width)} / {p.refin ? "是" : "否"} / {hex(p.xorout, p.width)}
                  </td>
                  <td className="py-1.5 text-[11px]">{selfOk === null ? "—" : selfOk ? <span className="text-emerald-700">✓ 123456789</span> : <span className="text-red-600">✗</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="rounded-lg bg-stone-50 px-3 py-2.5 text-[12px] text-stone-700">
            <div className="font-medium text-ink">自定义查表的 CRC-32</div>
            <div className="mt-0.5 text-[11px] text-muted">有的固件故意改动了 CRC-32 查表里的几项。在下面写改动的表项（一行一个「索引 = 值」，如 <span className="font-mono">17 = 0x12345678</span>），其余和标准表相同。只保存在这个浏览器里。</div>
            <Textarea className="mt-1.5 min-h-14 font-mono text-[12px]" placeholder="索引 = 值" value={tableText} onChange={(e) => setTableText(e.target.value)} />
            {ov.error && <div className="mt-1 text-red-600">{ov.error}</div>}
            {custom !== null && (
              <div className="mt-1.5">
                标准 CRC-32 = <span className="font-mono">{hex(std, 32)}</span>；自定义查表（改了 {ov.entries.length} 项）= <span className="font-mono font-semibold">{hex(custom, 32)}</span>
                {custom === std && <span className="ml-1 text-muted">（这段数据没有查到改动的表项）</span>}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
