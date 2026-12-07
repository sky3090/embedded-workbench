/** 远程终端的纯逻辑：字节流 → 带样式的行（ANSI 颜色、\r 覆盖、退格、擦除行）+ 十六进制行。
 *  不依赖 DOM，测试见 tests/tools.test.mts。 */

export type Dir = "rx" | "tx" | "sys";

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  ul?: boolean;
}

export interface Span extends Style {
  text: string;
}

export interface Line {
  n: number; // 行号（从 1 开始，清屏后继续累加）
  t: number; // 行开始的时间（秒，Unix 时间）
  dir: Dir;
  spans: Span[];
  text: string;
  colored: boolean; // 设备自己带了颜色（这时不再按关键字着色）
}

export interface HexRow {
  n: number;
  t: number;
  dir: Dir;
  off: number; // 在本次接收块里的偏移
  bytes: Uint8Array;
  text?: string; // sys 行
}

/* ------------------------------------------------------------------ ANSI 颜色（深色背景） */

const BASE16 = [
  "#7d8590", "#f47067", "#57c785", "#e6c24f", "#6cb6ff", "#dc8ef0", "#56d4dd", "#d1d7e0",
  "#9aa4b0", "#ff938a", "#6bdf9a", "#f5d76e", "#8ecbff", "#e9a8f5", "#7ee6ee", "#f0f3f6",
];

function xterm256(n: number): string {
  if (n < 16) return BASE16[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const c = (x: number) => (x ? 55 + x * 40 : 0);
  return `rgb(${c(Math.floor(i / 36))},${c(Math.floor(i / 6) % 6)},${c(i % 6)})`;
}

function applySgr(st: Style, params: number[]): Style {
  const s: Style = { ...st };
  if (params.length === 0) params = [0];
  for (let i = 0; i < params.length; i++) {
    const p = params[i];
    if (p === 0) {
      delete s.fg; delete s.bg; delete s.bold; delete s.dim; delete s.ul;
    } else if (p === 1) s.bold = true;
    else if (p === 2) s.dim = true;
    else if (p === 4) s.ul = true;
    else if (p === 22) { delete s.bold; delete s.dim; }
    else if (p === 24) delete s.ul;
    else if (p >= 30 && p <= 37) s.fg = BASE16[p - 30];
    else if (p >= 90 && p <= 97) s.fg = BASE16[p - 90 + 8];
    else if (p === 39) delete s.fg;
    else if (p >= 40 && p <= 47) s.bg = BASE16[p - 40];
    else if (p >= 100 && p <= 107) s.bg = BASE16[p - 100 + 8];
    else if (p === 49) delete s.bg;
    else if ((p === 38 || p === 48) && params[i + 1] === 5 && params[i + 2] !== undefined) {
      s[p === 38 ? "fg" : "bg"] = xterm256(params[i + 2]);
      i += 2;
    } else if ((p === 38 || p === 48) && params[i + 1] === 2 && params[i + 4] !== undefined) {
      s[p === 38 ? "fg" : "bg"] = `rgb(${params[i + 2]},${params[i + 3]},${params[i + 4]})`;
      i += 4;
    }
  }
  return s;
}

const sameStyle = (a: Style, b: Style) =>
  a === b || (a.fg === b.fg && a.bg === b.bg && !!a.bold === !!b.bold && !!a.dim === !!b.dim && !!a.ul === !!b.ul);

/* ------------------------------------------------------------------ 关键字着色 */

// 大写关键字出现在任意位置，或者行首的 error: / [E] / E/ 这类前缀；不匹配 "error : 0x0000" 这种状态字段
const ERR_KW = /\b(ERROR|ERR|FATAL|FAULT|HARDFAULT|PANIC|ASSERT|FAILED|FAIL)\b/;
const ERR_PRE = /^\s*((error|fatal|fail(ed)?|panic|assert(ion)?( failed)?)[:!]|\[E\]|E\/|E:|<E>|\[ERR(OR)?\])/i;
const WARN_KW = /\b(WARN|WARNING)\b/;
const WARN_PRE = /^\s*(warn(ing)?[:!]|\[W\]|W\/|W:|<W>|\[WARN(ING)?\])/i;

export function levelOf(text: string): "E" | "W" | null {
  if (ERR_KW.test(text) || ERR_PRE.test(text)) return "E";
  if (WARN_KW.test(text) || WARN_PRE.test(text)) return "W";
  return null;
}

/* ------------------------------------------------------------------ 缓冲 */

export interface BufferOptions {
  encoding?: string; // utf-8 / gbk / latin1 …（TextDecoder 支持的名字）
  crIsNewline?: boolean; // 单独的 \r 当换行（只发 \r 的设备）；默认 \r 回到行首覆盖
  maxLines?: number;
  maxHexRows?: number;
}

type Cell = { ch: string; st: Style };

export class TermBuffer {
  lines: Line[] = [];
  hex: HexRow[] = [];
  version = 0;
  private opts: Required<BufferOptions>;
  private dec: TextDecoder;
  private cells: Cell[] = [];
  private col = 0;
  private curT = 0;
  private st: Style = {};
  private esc = 0; // 0 普通 1 ESC 2 CSI 3 OSC 4 ESC 后跟一个字符集字符
  private csi = "";
  private lastCR = false;
  private nextN = 1;
  private nextHexN = 1;

  constructor(opts: BufferOptions = {}) {
    this.opts = { encoding: "utf-8", crIsNewline: false, maxLines: 50000, maxHexRows: 50000, ...opts };
    this.dec = TermBuffer.decoder(this.opts.encoding);
  }

  static decoder(enc: string): TextDecoder {
    try {
      return new TextDecoder(enc, { fatal: false });
    } catch {
      return new TextDecoder("utf-8");
    }
  }

  get encoding() {
    return this.opts.encoding;
  }

  /** 改编码 / 换行规则只影响之后收到的数据（页面会用原始数据重建）。 */
  reset(opts: BufferOptions = {}) {
    this.opts = { ...this.opts, ...opts };
    this.dec = TermBuffer.decoder(this.opts.encoding);
    this.lines = [];
    this.hex = [];
    this.cells = [];
    this.col = 0;
    this.st = {};
    this.esc = 0;
    this.csi = "";
    this.lastCR = false;
    this.version++;
  }

  feed(data: Uint8Array, t: number, dir: Dir) {
    this.version++;
    this.pushHex(data, t, dir);
    if (dir === "sys") {
      this.insertLine(t, "sys", [{ text: new TextDecoder().decode(data) }]);
      return;
    }
    if (dir === "tx") {
      const text = TermBuffer.visible(this.txDecode(data));
      this.insertLine(t, "tx", [{ text }]);
      return;
    }
    const s = this.dec.decode(data, { stream: true });
    for (const ch of s) this.put(ch, t);
  }

  private txDecode(data: Uint8Array) {
    return TermBuffer.decoder(this.opts.encoding).decode(data);
  }

  /** 把发送内容里的控制字符显示出来：\r\n → ↵，其余 → \xNN。 */
  static visible(s: string): string {
    return s
      .replace(/\r\n|\r|\n/g, "↵")
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (c) => (c === "\t" ? "\t" : "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0")));
  }

  /** 已完成的行之外，正在接收的这一行（提示符、还没换行的输出）。 */
  current(): Line | null {
    if (!this.cells.length) return null;
    return this.makeLine(this.nextN, this.curT, "rx", this.cells);
  }

  private put(ch: string, t: number) {
    if (this.esc === 1) {
      if (ch === "[") { this.esc = 2; this.csi = ""; }
      else if (ch === "]") this.esc = 3;
      else if (ch === "(" || ch === ")" || ch === "#") this.esc = 4;
      else this.esc = 0;
      return;
    }
    if (this.esc === 4) { this.esc = 0; return; }
    if (this.esc === 3) {
      if (ch === "\x07") this.esc = 0;
      else if (ch === "\x1b") this.esc = 1; // ESC \ 结束：ESC 之后的 \ 被状态 1 吞掉
      return;
    }
    if (this.esc === 2) {
      const c = ch.charCodeAt(0);
      if (c >= 0x40 && c <= 0x7e) {
        this.esc = 0;
        this.doCsi(ch, this.csi);
      } else if (this.csi.length < 32) this.csi += ch;
      else this.esc = 0;
      return;
    }
    const wasCR = this.lastCR;
    this.lastCR = false;
    switch (ch) {
      case "\x1b":
        this.esc = 1;
        return;
      case "\n":
        if (wasCR && this.opts.crIsNewline) return; // \r\n 只算一次
        this.newline(t);
        return;
      case "\r":
        this.lastCR = true;
        if (this.opts.crIsNewline) this.newline(t);
        else this.col = 0;
        return;
      case "\b":
        this.col = Math.max(0, this.col - 1);
        return;
      case "\t": {
        const to = (Math.floor(this.col / 8) + 1) * 8;
        while (this.col < to) this.write(" ", t);
        return;
      }
    }
    if (ch < " " || ch === "\x7f") return; // 其他控制字符不显示
    this.write(ch, t);
  }

  private write(ch: string, t: number) {
    if (!this.cells.length) this.curT = t;
    while (this.cells.length < this.col) this.cells.push({ ch: " ", st: {} });
    const cell = { ch, st: this.st };
    if (this.col < this.cells.length) this.cells[this.col] = cell;
    else this.cells.push(cell);
    this.col++;
  }

  private doCsi(final: string, raw: string) {
    const params = raw.replace(/^[?>=]/, "").split(";").filter((x) => x !== "").map((x) => parseInt(x, 10) || 0);
    const n = params[0] ?? 0;
    switch (final) {
      case "m":
        this.st = applySgr(this.st, params);
        break;
      case "K":
        if (n === 0) this.cells.length = Math.min(this.cells.length, this.col);
        else if (n === 1) for (let i = 0; i < Math.min(this.col, this.cells.length); i++) this.cells[i] = { ch: " ", st: {} };
        else this.cells = [];
        break;
      case "D":
        this.col = Math.max(0, this.col - (n || 1));
        break;
      case "C":
        this.col += n || 1;
        break;
      case "G":
        this.col = Math.max(0, (n || 1) - 1);
        break;
      // 光标上下移动、清屏等多行操作在日志视图里没有意义，忽略
    }
  }

  private newline(t: number) {
    const tt = this.cells.length ? this.curT : t;
    this.pushLine(this.makeLine(this.nextN++, tt, "rx", this.cells));
    this.cells = [];
    this.col = 0;
  }

  /** 发送 / 系统行插在正在接收的行之前，不打断它（提示符后的回显还能接上）。 */
  private insertLine(t: number, dir: Dir, spans: Span[]) {
    const text = spans.map((s) => s.text).join("");
    this.pushLine({ n: this.nextN++, t, dir, spans, text, colored: true });
  }

  private makeLine(n: number, t: number, dir: Dir, cells: Cell[]): Line {
    const spans: Span[] = [];
    let colored = false;
    for (const c of cells) {
      const last = spans[spans.length - 1];
      if (last && sameStyle(last, c.st)) last.text += c.ch;
      else {
        spans.push({ ...c.st, text: c.ch });
        if (c.st.fg || c.st.bg) colored = true;
      }
    }
    return { n, t, dir, spans, text: cells.map((c) => c.ch).join(""), colored };
  }

  private pushLine(l: Line) {
    this.lines.push(l);
    if (this.lines.length > this.opts.maxLines) this.lines.splice(0, Math.ceil(this.opts.maxLines / 10));
  }

  private pushHex(data: Uint8Array, t: number, dir: Dir) {
    if (dir === "sys") {
      this.hex.push({ n: this.nextHexN++, t, dir, off: 0, bytes: new Uint8Array(0), text: new TextDecoder().decode(data) });
    } else {
      for (let off = 0; off < data.length; off += 16) {
        this.hex.push({ n: this.nextHexN++, t, dir, off, bytes: data.subarray(off, off + 16) });
      }
    }
    if (this.hex.length > this.opts.maxHexRows) this.hex.splice(0, Math.ceil(this.opts.maxHexRows / 10));
  }
}

/* ------------------------------------------------------------------ 辅助 */

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, "0")).join(" ");
export const toAscii = (b: Uint8Array) => Array.from(b, (x) => (x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : "·")).join("");

export function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

/** 按键直通模式：把按键翻译成终端字节（和常见终端一致）。返回 null 表示不处理。 */
export function keyToSeq(e: KeyLike, enter = "\r", backspace = "\x7f"): string | null {
  if (e.metaKey) return null; // ⌘C / ⌘V 留给浏览器
  const map: Record<string, string> = {
    Enter: enter, Backspace: backspace, Tab: "\t", Escape: "\x1b",
    ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
    Home: "\x1b[H", End: "\x1b[F", Delete: "\x1b[3~", PageUp: "\x1b[5~", PageDown: "\x1b[6~", Insert: "\x1b[2~",
  };
  if (map[e.key] !== undefined) return map[e.key];
  if (e.ctrlKey && !e.altKey && e.key.length === 1) {
    const c = e.key.toUpperCase().charCodeAt(0);
    if (c >= 64 && c <= 95) return String.fromCharCode(c - 64); // Ctrl+A..Z, Ctrl+[ \ ] ^ _
    if (e.key === " ") return "\x00";
    return null;
  }
  if (e.key.length === 1 || [...e.key].length === 1) return (e.altKey ? "\x1b" : "") + e.key;
  return null;
}

/** 快捷命令：一行一个 `名称 = 命令`；`hex:` 开头按十六进制发；# 开头是注释。 */
export interface Macro {
  name: string;
  cmd: string;
  hex: boolean;
}

export function parseMacros(text: string): Macro[] {
  const out: Macro[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    let name = i > 0 ? line.slice(0, i).trim() : line;
    let cmd = i > 0 ? line.slice(i + 1).trim() : line;
    const hex = /^hex:/i.test(cmd);
    if (hex) cmd = cmd.slice(4).trim();
    if (!name) name = cmd;
    out.push({ name, cmd, hex });
  }
  return out;
}
