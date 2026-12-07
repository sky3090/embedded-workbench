/** 工具箱纯逻辑的回归测试：node --experimental-strip-types tests/tools.test.mts（Node ≥ 22） */
import { PRESETS, crc, CHECK_INPUT, hex, crc32Table, crc32WithTable, parseTableOverrides } from "../src/toolbox/crc.ts";
import { solve, LIMITS } from "../src/toolbox/canTiming.ts";
import { ScopeBuffer, TextParser, JustFloatParser, demoChunk } from "../src/toolbox/scopeCore.ts";
import { crc32 } from "node:zlib";
import { normalizeMath } from "../src/lib/markdown.ts";
import { StreamBuf, decimate, fmtValue } from "../src/analysis/watchBuffer.ts";
import { TermBuffer, keyToSeq, levelOf, parseMacros, toAscii, toHex } from "../src/lib/termBuffer.ts";

let ok = true;
const check = (name: string, cond: boolean, info = "") => { console.log(cond ? "PASS" : "FAIL", name, info); ok &&= cond; };

// ---------------- CRC
{
  
  for (const p of PRESETS) {
    if (p.variant === "hw-word") continue;
    const v = crc(CHECK_INPUT, p);
    const pass = v === p.check; ok &&= pass;
    console.log(pass ? "PASS" : "FAIL", p.name.padEnd(40), hex(v, p.width), "expect", hex(p.check, p.width));
  }
  // 用一段确定的伪随机数据：改动查表的一项后结果必须和标准 CRC-32 不同；不改时必须相同
  let seed = 1; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24;
  const bin = Buffer.from(Array.from({ length: 4096 }, rnd));
  const d = new Uint8Array(bin);
  const std = crc(d, PRESETS.find(p => p.key === "crc32")!);
  const ov = parseTableOverrides("# 示例\n17 = 0x12345678\n0x20: 1");
  const custom = crc32WithTable(d, crc32Table(ov.entries));
  console.log("4 KB 伪随机数据：zlib", hex(crc32(bin), 32), "| 工具 CRC-32", hex(std, 32), "| 改两项的查表", hex(custom, 32));
  // 硬件 CRC 单元：用一个已知例子核对——单个字 0x12345678（小端字节 78 56 34 12），MPEG-2 对字节序列 12 34 56 78 的结果
  const hw = crc(new Uint8Array([0x78, 0x56, 0x34, 0x12]), PRESETS.find(p => p.key === "hw-word")!);
  const mp = crc(new Uint8Array([0x12, 0x34, 0x56, 0x78]), PRESETS.find(p => p.key === "crc32-mpeg2")!);
  console.log("硬件字输入 0x12345678:", hex(hw, 32), "= MPEG-2(12 34 56 78):", hex(mp, 32), hw === mp ? "PASS" : "FAIL");
  check("CRC-32 与 node:zlib 一致", std === (crc32(bin) >>> 0));
  check("查表不改时与标准 CRC-32 相同", crc32WithTable(d, crc32Table()) === std);
  check("改动查表后与标准 CRC-32 不同", ov.entries.length === 2 && custom !== std);
  check("查表改动的格式检查", parseTableOverrides("300 = 1").error !== "" && parseTableOverrides("abc").error !== "");
  check("硬件 CRC 单元 = 字节倒序后的 MPEG-2", hw === mp);
  check("CRC 汇总", ok);
}

// ---------------- CAN 位时序（280 MHz 时钟下几组已知可行的配置）
{
  const L = LIMITS.gd32;
  const show = (s: any) => `BRP ${s.brp} TQ ${s.tq} TSEG1 ${s.tseg1}(${s.tseg1 - 1}) TSEG2 ${s.tseg2}(${s.tseg2 - 1}) SP ${(s.sp * 100).toFixed(1)}% err ${s.errPpm.toFixed(0)}ppm`;
  // 280 MHz：1M@80%：BRP14 TSEG1=15 TSEG2=4；125k：BRP140 13/2（87.5%）；FD 数据段 5M：BRP7 5/2（75%）
  const cases: [string, number, number, any, (s: any) => boolean][] = [
    ["1M 80%", 1e6, 0.8, L.nominal, (s) => s.brp === 14 && s.tseg1 === 15 && s.tseg2 === 4],
    ["125k 87.5%", 125e3, 0.875, L.nominal, (s) => s.brp === 140 && s.tseg1 === 13 && s.tseg2 === 2],
    ["FD data 5M 75%", 5e6, 0.75, L.data, (s) => s.brp === 7 && s.tseg1 === 5 && s.tseg2 === 2],
  ];
  
  for (const [name, br, sp, lim, isKnown] of cases) {
    const sols = solve(280e6, br, sp, lim);
    const hit = sols.find(isKnown);
    console.log(name.padEnd(16), "可行解", sols.length, "| 首选:", show(sols[0]), "| 已知配置在列表中:", hit ? "是（第 " + (sols.indexOf(hit) + 1) + " 个）" : "否");
    check(name + " 含已知配置", !!hit);
  }
}

// ---------------- 示波器核心
{
  
  
  
  // 1) 演示信号 6 秒（6000 点），窗口 1000 点 = 5 个周期
  const buf = new ScopeBuffer();
  const tp = new TextParser(buf);
  let t = 0;
  for (let k = 0; k < 300; k++) { const [s, nt] = demoChunk(t, 20); t = nt; tp.feed(s); }
  check("点数", buf.total === 6000, String(buf.total));
  check("通道名", buf.names.join() === "ia,ib,ic", buf.names.join());
  const st = buf.stats(1000);
  check("窗口统计 min/max ≈ ±5", st.every((s) => s.min < -4.9 && s.max > 4.9), JSON.stringify(st.map((s) => [s.min.toFixed(2), s.max.toFixed(2)])));
  check("窗口均值 ≈ 0", st.every((s) => Math.abs(s.mean) < 0.05), JSON.stringify(st.map((s) => s.mean.toFixed(3))));
  const [a, b] = buf.window(1000);
  let cross = 0;
  for (let i = a + 1; i < b; i++) if (buf.data[0][i - 1] < 0 && buf.data[0][i] >= 0) cross++;
  check("窗口内周期数 = 5", cross === 5, `上升过零 ${cross} 次`);
  
  // 2) 分包、CRLF、无前缀、非法行
  const b2 = new ScopeBuffer(); const p2 = new TextParser(b2);
  p2.feed("1,2\r\n3,"); p2.feed("4\r\nabc\n5 6\n");
  check("分包与 CRLF", b2.total === 3 && b2.data[0].join() === "1,3,5" && b2.data[1].join() === "2,4,6", JSON.stringify(b2.data));
  
  // 3) JustFloat：两帧中间夹垃圾字节，能重新同步
  const frame = (vals: number[]) => { const dv = new DataView(new ArrayBuffer(vals.length * 4 + 4)); vals.forEach((v, i) => dv.setFloat32(i * 4, v, true)); [0, 0, 0x80, 0x7f].forEach((x, i) => dv.setUint8(vals.length * 4 + i, x)); return new Uint8Array(dv.buffer); };
  const b3 = new ScopeBuffer(); const p3 = new JustFloatParser(b3, 2);
  const f1 = frame([1.5, -2]), f2 = frame([3.25, 4]);
  p3.feed(new Uint8Array([0xaa, 0x55, ...f1.slice(0, 5)])); p3.feed(new Uint8Array([...f1.slice(5), 0x11, ...f2]));
  check("JustFloat 失步重同步", b3.total === 2 && b3.data[0].join() === "1.5,3.25" && b3.data[1].join() === "-2,4", JSON.stringify(b3.data));
  
  // 4) 容量上限
  const b4 = new ScopeBuffer(100); for (let i = 0; i < 250; i++) b4.push([i]);
  check("容量上限滚动", b4.total === 100 && b4.data[0][0] === 150 && b4.data[0][99] === 249);
}

// ---------------- 公式分隔符转换
{
  const m1 = normalizeMath("行间 \\[ K_p = L/(6T_s) \\] 结束");
  check("\\[...\\] → $$...$$", m1.includes("$$\nK_p = L/(6T_s)\n$$"), JSON.stringify(m1));
  const m2 = normalizeMath("行内 \\(f_{BW}\\approx 530\\) Hz");
  check("\\(...\\) → $...$", m2 === "行内 $f_{BW}\\approx 530$ Hz", JSON.stringify(m2));
  const code = "```c\nx = a \\[0\\];\n```";
  check("代码块里不转换", normalizeMath(code) === code);
  check("去掉 \\boxed", normalizeMath("\\[\\boxed{f=1}\\]").includes("{f=1}") && !normalizeMath("\\[\\boxed{f=1}\\]").includes("boxed"));
  check("行内代码里不转换", normalizeMath("`\\(keep\\)`") === "`\\(keep\\)`");
}

// ---------------- 远程终端缓冲
{
  const enc = (s: string) => new TextEncoder().encode(s);
  const b = new TermBuffer();
  b.feed(enc("\x1b[1;32mdemo>\x1b[0m "), 1, "rx");
  check("提示符是正在接收的行", b.lines.length === 0 && b.current()?.text === "demo> " && b.current()!.spans[0].bold === true);
  b.feed(enc("ver\r"), 2, "tx");
  check("发送行插在提示符之前", b.lines.length === 1 && b.lines[0].dir === "tx" && b.lines[0].text === "ver↵" && b.current()?.text === "demo> ");
  b.feed(enc("ve"), 2.1, "rx");
  b.feed(enc("r\r\nv1.2.3.0\r\n"), 2.2, "rx");
  check("回显接在提示符后", b.lines[1].text === "demo> ver" && b.lines[1].t === 1 && b.lines[2].text === "v1.2.3.0");
  // 中文 UTF-8 被拆在两个块里
  const zh = enc("电流\n");
  b.feed(zh.subarray(0, 4), 3, "rx"); b.feed(zh.subarray(4), 3, "rx");
  check("跨块的多字节字符", b.lines[3].text === "电流");
  // \r 覆盖、退格、擦除行
  b.feed(enc("50%\r60%\r\n"), 4, "rx");
  check("\\r 回到行首覆盖", b.lines[4].text === "60%");
  b.feed(enc("abc\b\bX\n"), 4, "rx");
  check("退格后覆盖", b.lines[5].text === "aXc");
  b.feed(enc("demo> sta\r\x1b[K\x1b[33m[W] adc: drift\x1b[0m\r\ndemo> sta"), 5, "rx");
  check("擦除行后打日志再重画提示符", b.lines[6].text === "[W] adc: drift" && b.lines[6].colored && b.lines[6].spans[0].fg === "#e6c24f" && b.current()?.text === "demo> sta");
  b.feed(enc("\r\n"), 6, "rx");
  b.feed(enc("\x1b[38;5;196mR\x1b[38;2;1;2;3mG\x1b[0m\n"), 6, "rx");
  check("256 色和真彩色", b.lines[7].text === "demo> sta" && b.lines[8].spans[0].fg === "rgb(255,0,0)" && b.lines[8].spans[1].fg === "rgb(1,2,3)");
  b.feed(enc("\x1b]0;title\x07tab\there\n"), 7, "rx");
  check("OSC 被忽略、Tab 展开到 8 列", b.lines[9].text === "tab     here");
  // GBK
  const g = new TermBuffer({ encoding: "gbk" });
  g.feed(new Uint8Array([0xb5, 0xe7, 0xc1, 0xf7, 0x0a]), 1, "rx");
  check("GBK 解码", g.lines[0].text === "电流", g.lines[0].text);
  // 只发 \r 的设备
  const cr = new TermBuffer({ crIsNewline: true });
  cr.feed(enc("a\rb\r\nc\r"), 1, "rx");
  check("\\r 当换行（\\r\\n 只算一次）", cr.lines.map((l) => l.text).join("|") === "a|b|c");
  // 十六进制行
  const h = new TermBuffer();
  h.feed(new Uint8Array(20).map((_, i) => i + 0x41), 1, "rx");
  check("十六进制按 16 字节分行", h.hex.length === 2 && h.hex[1].off === 16 && toHex(h.hex[1].bytes) === "51 52 53 54" && toAscii(h.hex[0].bytes.subarray(0, 3)) === "ABC");
  // 行数上限
  const m = new TermBuffer({ maxLines: 100 });
  for (let i = 0; i < 250; i++) m.feed(enc(`l${i}\n`), i, "rx");
  check("超过上限丢掉最早的行、行号连续", m.lines.length <= 100 && m.lines[m.lines.length - 1].n === 250 && m.lines[m.lines.length - 1].text === "l249");
  check("关键字级别", levelOf("[E] 12.3 can: timeout") === "E" && levelOf("Warning: vbus") === "W" && levelOf("ok") === null && levelOf("errors=0") === null && levelOf("error    : 0x0000") === null && levelOf("  fault     注入一个模拟故障") === null && levelOf("error: adc timeout") === "E" && levelOf("HardFault_Handler") === null && levelOf("HARDFAULT at 0x0800") === "E");
  check("按键：Ctrl+C / 方向键 / 回车", keyToSeq({ key: "c", ctrlKey: true }) === "\x03" && keyToSeq({ key: "ArrowUp" }) === "\x1b[A" && keyToSeq({ key: "Enter" }, "\r\n") === "\r\n" && keyToSeq({ key: "Shift" }) === null && keyToSeq({ key: "v", metaKey: true }) === null);
  const ms = parseMacros("# 注释\n版本 = ver\n复位 = hex: AA 55 01\nstatus\n");
  check("快捷命令解析", ms.length === 3 && ms[0].name === "版本" && ms[1].hex && ms[1].cmd === "AA 55 01" && ms[2].name === "status");
}

// ---------------- 变量监视缓冲
{
  const b = new StreamBuf(1000);
  b.append({ key: "mem", names: ["a", "b"], seq: 3, gap: false, t: [0, 0.1, 0.2], cols: [[1, 2, 3], [5, null, 7]] });
  check("watch append", b.length === 3 && b.seq === 3 && isNaN(b.cols[1].a[1]));
  b.append({ key: "mem", names: ["a", "b"], seq: 10, gap: true, t: [0.5, 0.6], cols: [[9, 10], [1, 1]] });
  check("watch gap inserts NaN row", b.length === 6 && isNaN(b.cols[0].a[3]));
  const st = b.stats(0, 0, 0.2);
  check("watch stats window", st.n === 3 && st.mean === 2 && st.min === 1 && st.max === 3 && st.last === 3);
  check("watch nearest", b.nearest(0.14) === 1 && b.nearest(0.16) === 2 && b.nearest(99) === 5);
  b.append({ key: "mem", names: ["x"], seq: 1, gap: false, t: [1], cols: [[4]] });
  check("watch reset on new names", b.length === 1 && b.names[0] === "x");
  // 抽样：10 万点画到 100 像素，尖峰必须还在
  const big = new StreamBuf(120000);
  const N = 100000, t = Array.from({ length: N }, (_, i) => i / N), v = t.map((_, i) => (i === 54321 ? 100 : Math.sin(i / 1000)));
  big.append({ key: "j", names: ["v"], seq: N, gap: false, t, cols: [v] });
  const d = decimate(big, 0, 0, 1, 100);
  check("decimate keeps spike", d.length <= 2 * 101 + 4 && d.some(([, y]) => y === 100), `${d.length} 点`);
  check("decimate in x order", d.every((p, i) => i === 0 || p[0] >= d[i - 1][0]));
  big.append({ key: "j", names: ["v"], seq: N + 50000, gap: false, t: Array.from({ length: 50000 }, (_, i) => 1 + i / N), cols: [Array(50000).fill(0)] });
  check("watch cap trims old points", big.length <= 120000 && big.tStart > 0, `${big.length}`);
  check("fmtValue", fmtValue(3, { enumMap: { "3": "RUN" } }) === "3 RUN" && fmtValue(255, { hex: true }) === "0x000000FF" && fmtValue(1.23456789) === "1.2346");
}

console.log(ok ? "\n全部通过" : "\n有失败");

process.exit(ok ? 0 : 1);
