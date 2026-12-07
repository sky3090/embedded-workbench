/** 模型常用 \[...\]、\(...\) 写公式，remark-math 只认 $$...$$、$...$：在代码块之外转换一下。
 *  另外去掉 \boxed{}：它的边框和 Tailwind 的全局 border 重置冲突，会画出一条穿过公式的竖线。 */
export function normalizeMath(src: string): string {
  return src
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2 === 1
        ? part // 代码块 / 行内代码原样保留
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`)
            .replace(/\\boxed\s*\{/g, "{"),
    )
    .join("");
}
