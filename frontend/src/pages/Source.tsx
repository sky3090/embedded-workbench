import Editor, { type OnMount } from "@monaco-editor/react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, FileCode2, FileText, Folder, FolderOpen, GitCommit, Loader2, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, type TreeEntry } from "../api";
import { Empty, ErrorNote, Select, cx } from "../components/ui";
import { fmtSize, relTime } from "../lib/format";
import { languageOf } from "../monaco";

type EditorInstance = Parameters<OnMount>[0];

function TreeNode({
  pid,
  entry,
  depth,
  selected,
  onOpen,
  expandTo,
}: {
  pid: number;
  entry: TreeEntry;
  depth: number;
  selected: string;
  onOpen: (path: string) => void;
  expandTo: string;
}) {
  const isDir = entry.type === "dir";
  const [open, setOpen] = useState(false);
  // 从搜索结果打开文件时，自动展开所在目录
  useEffect(() => {
    if (isDir && expandTo.startsWith(entry.path + "/")) setOpen(true);
  }, [expandTo, entry.path, isDir]);
  const { data, isLoading } = useQuery({
    queryKey: ["tree", pid, entry.path],
    queryFn: () => api.tree(pid, entry.path),
    enabled: isDir && open,
  });
  const active = selected === entry.path;
  return (
    <>
      <button
        onClick={() => (isDir ? setOpen(!open) : onOpen(entry.path))}
        className={cx(
          "flex h-7 w-full items-center gap-1 truncate pr-2 text-left text-[13px] hover:bg-stone-100",
          active && "bg-accent-soft font-medium text-accent hover:bg-accent-soft",
        )}
        style={{ paddingLeft: 8 + depth * 14 }}
        title={entry.path}
      >
        {isDir ? (
          <>
            {open ? <ChevronDown size={14} className="shrink-0 text-stone-400" /> : <ChevronRight size={14} className="shrink-0 text-stone-400" />}
            {open ? <FolderOpen size={15} className="shrink-0 text-amber-500" /> : <Folder size={15} className="shrink-0 text-amber-500" />}
          </>
        ) : (
          <>
            <span className="w-3.5 shrink-0" />
            {/\.(c|h|cpp|hpp|s|py|ts|tsx)$/i.test(entry.name) ? (
              <FileCode2 size={15} className="shrink-0 text-sky-600" />
            ) : (
              <FileText size={15} className="shrink-0 text-stone-400" />
            )}
          </>
        )}
        <span className="truncate">{entry.name}</span>
        {isLoading && <Loader2 size={12} className="ml-1 shrink-0 animate-spin text-stone-400" />}
      </button>
      {isDir &&
        open &&
        data?.entries.map((e) => (
          <TreeNode key={e.path} pid={pid} entry={e} depth={depth + 1} selected={selected} onOpen={onOpen} expandTo={expandTo} />
        ))}
    </>
  );
}

function SearchPanel({ pid, onPick }: { pid: number; onPick: (path: string, line: number) => void }) {
  const [input, setInput] = useState("");
  const [q, setQ] = useState("");
  const { data, isFetching, error } = useQuery({
    queryKey: ["search", pid, q],
    queryFn: () => api.search(pid, q),
    enabled: q.length > 0,
  });
  // 结果按文件分组
  const groups = new Map<string, { line: number; text: string }[]>();
  data?.results.forEach((h) => groups.set(h.path, [...(groups.get(h.path) ?? []), h]));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setQ(input.trim());
        }}
        className="relative p-2"
      >
        <Search size={14} className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-stone-400" />
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="全文搜索，回车执行"
          className="h-8 w-full rounded-md border border-line pl-7 pr-7 text-[13px] outline-none focus:border-accent"
        />
        {q && (
          <button
            type="button"
            onClick={() => {
              setInput("");
              setQ("");
            }}
            className="absolute right-4 top-1/2 -translate-y-1/2 text-stone-400"
          >
            <X size={14} />
          </button>
        )}
      </form>
      {q && (
        <div className="min-h-0 flex-1 overflow-y-auto border-t border-line text-[12px]">
          {isFetching && <div className="p-3 text-muted">搜索中…</div>}
          {error && <div className="p-3 text-red-600">{(error as Error).message}</div>}
          {data && (
            <div className="px-3 py-2 text-muted">
              {data.results.length} 处匹配{data.truncated ? "（结果过多，已截断）" : ""}
            </div>
          )}
          {[...groups.entries()].map(([path, hits]) => (
            <div key={path} className="mb-1">
              <div className="truncate bg-stone-50 px-3 py-1 font-medium" title={path}>
                {path}
              </div>
              {hits.map((h) => (
                <button
                  key={h.line}
                  onClick={() => onPick(path, h.line)}
                  className="flex w-full gap-2 px-3 py-0.5 text-left font-mono hover:bg-accent-soft"
                >
                  <span className="w-8 shrink-0 text-right text-stone-400">{h.line}</span>
                  <span className="truncate">{h.text.trim()}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Source() {
  const [params, setParams] = useSearchParams();
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const usable = projects.filter((p) => p.path_ok);
  const pid = Number(params.get("project")) || usable.find((p) => p.focus)?.id || usable[0]?.id || 0;
  const filePath = params.get("file") ?? "";
  const line = Number(params.get("line")) || 0;
  const [sideTab, setSideTab] = useState<"files" | "search" | "git">("files");
  const editorRef = useRef<EditorInstance | null>(null);

  const { data: root, error: rootErr } = useQuery({ queryKey: ["tree", pid, ""], queryFn: () => api.tree(pid, ""), enabled: !!pid });
  const { data: file, isFetching: fileLoading, error: fileErr } = useQuery({
    queryKey: ["file", pid, filePath],
    queryFn: () => api.file(pid, filePath),
    enabled: !!pid && !!filePath,
  });
  const { data: git } = useQuery({ queryKey: ["git", pid], queryFn: () => api.git(pid), enabled: !!pid });

  const open = (path: string, ln?: number) => {
    const next = new URLSearchParams(params);
    next.set("project", String(pid));
    next.set("file", path);
    if (ln) next.set("line", String(ln));
    else next.delete("line");
    setParams(next);
  };

  // 跳到指定行。等编辑器完成布局后再滚动，否则首次打开时高度为 0，滚动无效
  const revealLine = (ed: EditorInstance, ln: number) => {
    if (!ln) return;
    requestAnimationFrame(() => {
      ed.layout();
      ed.revealLineInCenter(ln);
      ed.setSelection({ startLineNumber: ln, startColumn: 1, endLineNumber: ln, endColumn: 1000 });
    });
  };
  useEffect(() => {
    if (editorRef.current && file) revealLine(editorRef.current, line);
  }, [file, line]);

  if (usable.length === 0) {
    return (
      <div className="p-10">
        <Empty
          icon={<FileCode2 size={40} />}
          title="没有可浏览的项目"
          hint="到「项目」页新建项目并填写本地仓库路径（后端所在机器上的路径）。"
        />
      </div>
    );
  }

  const crumbs = filePath ? filePath.split("/") : [];

  return (
    <div className="flex h-full">
      {/* 左侧：项目选择 + 文件树 / 搜索 / 提交记录 */}
      <div className="flex w-[300px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line p-3">
          <Select value={pid} onChange={(e) => setParams({ project: e.target.value })}>
            {usable.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          {git?.is_repo && git.branch && (
            <div className="mt-2 flex items-center gap-2 text-[11px] text-muted">
              <span className="rounded bg-stone-100 px-1.5 py-0.5 font-mono">{git.branch}</span>
              {!!git.dirty_files && <span className="text-amber-600">{git.dirty_files} 个文件有改动</span>}
            </div>
          )}
        </div>
        <div className="flex border-b border-line text-[12px]">
          {(
            [
              ["files", "文件"],
              ["search", "搜索"],
              ["git", "提交"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setSideTab(k)}
              className={cx("-mb-px flex-1 border-b-2 py-2", sideTab === k ? "border-accent font-semibold" : "border-transparent text-muted")}
            >
              {label}
            </button>
          ))}
        </div>
        {sideTab === "files" && (
          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            {rootErr && <div className="p-3 text-xs text-red-600">{(rootErr as Error).message}</div>}
            {root?.entries.map((e) => (
              <TreeNode key={e.path} pid={pid} entry={e} depth={0} selected={filePath} onOpen={(p) => open(p)} expandTo={filePath} />
            ))}
          </div>
        )}
        {sideTab === "search" && <SearchPanel key={pid} pid={pid} onPick={(p, l) => open(p, l)} />}
        {sideTab === "git" && (
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!git?.is_repo && <div className="p-3 text-xs text-muted">不是 git 仓库</div>}
            {git?.error && <div className="p-3 text-xs text-red-600">{git.error}</div>}
            {git?.commits?.map((c) => (
              <div key={c.hash} className="border-b border-line px-3 py-2">
                <div className="flex items-start gap-2 text-[13px]">
                  <GitCommit size={14} className="mt-0.5 shrink-0 text-stone-400" />
                  <span className="leading-snug">{c.subject}</span>
                </div>
                <div className="mt-1 pl-6 text-[11px] text-muted">
                  <span className="font-mono">{c.hash}</span> · {c.author} · {relTime(c.date)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 右侧：代码 */}
      <div className="flex min-w-0 flex-1 flex-col bg-white">
        <div className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-4 text-[13px]">
          {crumbs.length === 0 ? (
            <span className="text-muted">选择左侧文件查看</span>
          ) : (
            crumbs.map((c, i) => (
              <span key={i} className="flex items-center gap-1">
                {i > 0 && <ChevronRight size={13} className="text-stone-300" />}
                <span className={i === crumbs.length - 1 ? "font-semibold" : "text-muted"}>{c}</span>
              </span>
            ))
          )}
          {file && !file.binary && !file.too_large && (
            <span className="ml-auto flex gap-3 text-[11px] text-muted">
              <span>{fmtSize(file.size)}</span>
              <span>{file.encoding.toUpperCase()}</span>
              <span>{file.eol}</span>
              <span>{languageOf(filePath)}</span>
              <span>只读</span>
            </span>
          )}
          {fileLoading && <Loader2 size={14} className="ml-2 animate-spin text-stone-400" />}
        </div>
        <div className="min-h-0 flex-1">
          {fileErr ? (
            <div className="p-6">
              <ErrorNote error={fileErr} />
            </div>
          ) : !filePath ? (
            <Empty icon={<FileCode2 size={40} />} title="未打开文件" hint="在左侧文件树中选择文件，或用「搜索」查找代码。" />
          ) : file?.binary ? (
            <Empty title="二进制文件" hint={`${fmtSize(file.size)}，不支持预览`} />
          ) : file?.too_large ? (
            <Empty title="文件过大" hint={`${fmtSize(file.size)}，超过预览上限`} />
          ) : file ? (
            <Editor
              path={`${pid}/${filePath}`}
              value={file.content}
              language={languageOf(filePath)}
              theme="workbench"
              onMount={(ed) => {
                editorRef.current = ed;
                revealLine(ed, line);
              }}
              options={{
                readOnly: true,
                domReadOnly: true,
                fontSize: 13,
                fontFamily: "JetBrains Mono, Cascadia Code, Consolas, SF Mono, monospace",
                minimap: { enabled: true, scale: 1 },
                scrollBeyondLastLine: false,
                renderWhitespace: "selection",
                smoothScrolling: true,
                automaticLayout: true,
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
