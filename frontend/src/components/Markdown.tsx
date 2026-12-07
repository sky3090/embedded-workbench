import "katex/dist/katex.min.css";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { normalizeMath } from "../lib/markdown";
import { cx } from "./ui";

/** agent 回复、总结用的 Markdown 渲染（GFM 表格 + KaTeX 公式）。链接新窗口打开。 */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cx("md text-[13.5px] leading-relaxed text-ink", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: false }]]}
        components={{
          h1: (p) => <h3 className="mb-2 mt-3 text-[15px] font-bold first:mt-0" {...p} />,
          h2: (p) => <h3 className="mb-2 mt-3 text-[14.5px] font-bold first:mt-0" {...p} />,
          h3: (p) => <h4 className="mb-1.5 mt-3 text-[14px] font-semibold first:mt-0" {...p} />,
          h4: (p) => <h5 className="mb-1 mt-2 text-[13.5px] font-semibold first:mt-0" {...p} />,
          p: (p) => <p className="my-1.5 first:mt-0 last:mb-0" {...p} />,
          ul: (p) => <ul className="my-1.5 list-disc space-y-0.5 pl-5" {...p} />,
          ol: (p) => <ol className="my-1.5 list-decimal space-y-0.5 pl-5" {...p} />,
          a: (p) => <a className="text-accent hover:underline" target="_blank" rel="noreferrer" {...p} />,
          blockquote: (p) => <blockquote className="my-2 border-l-2 border-line pl-3 text-muted" {...p} />,
          table: (p) => (
            <div className="my-2 overflow-x-auto">
              <table className="w-full border-collapse text-[12.5px]" {...p} />
            </div>
          ),
          th: (p) => <th className="border border-line bg-stone-50 px-2 py-1 text-left font-medium" {...p} />,
          td: (p) => <td className="border border-line px-2 py-1 align-top" {...p} />,
          pre: (p) => <pre className="my-2 overflow-x-auto rounded-lg bg-[#1e2124] p-3 font-mono text-[12px] leading-relaxed text-stone-200" {...p} />,
          code: ({ className: c, children, ...p }) =>
            c ? (
              <code className={c} {...p}>{children}</code>
            ) : (
              <code className="rounded bg-stone-100 px-1 py-0.5 font-mono text-[12px] text-[#b4441f]" {...p}>{children}</code>
            ),
        }}
      >
        {normalizeMath(text)}
      </ReactMarkdown>
    </div>
  );
}
