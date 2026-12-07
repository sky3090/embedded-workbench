import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Check, Code2, Loader2, NotebookPen, Sparkles } from "lucide-react";
import { Suspense, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { Card, Select, Textarea, cx } from "../components/ui";
import { TOPICS } from "../kb/topics";

type Status = "todo" | "learning" | "done";
const STATUS: Record<Status, { label: string; dot: string }> = {
  todo: { label: "未开始", dot: "bg-stone-300" },
  learning: { label: "学习中", dot: "bg-amber-400" },
  done: { label: "已掌握", dot: "bg-emerald-500" },
};

function Notes({ k, initial }: { k: string; initial: string }) {
  const qc = useQueryClient();
  const [text, setText] = useState(initial);
  const [saved, setSaved] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const save = useMutation({
    mutationFn: (notes: string) => api.kbSave(k, { notes }),
    onSuccess: () => {
      setSaved(true);
      qc.invalidateQueries({ queryKey: ["kb"] });
    },
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <div>
      <Textarea
        className="min-h-36 font-mono text-[12.5px]"
        value={text}
        placeholder="记下理解、推导、踩过的坑、上板观察到的现象……（自动保存）"
        onChange={(e) => {
          setText(e.target.value);
          setSaved(false);
          clearTimeout(timer.current);
          const v = e.target.value;
          timer.current = setTimeout(() => save.mutate(v), 800);
        }}
      />
      <div className="mt-1 text-right text-[11px] text-muted">{save.isPending ? "保存中…" : saved ? "已保存" : "未保存"}</div>
    </div>
  );
}

/** 「标签 | 路径[:行号] [| 备注]」一行一个 */
function parseLinks(text: string) {
  return text.split("\n").map((ln) => ln.trim()).filter((ln) => ln && !ln.startsWith("#")).map((ln) => {
    const [label, loc = "", note = ""] = ln.split("|").map((x) => x.trim());
    const m = loc.match(/^(.*?)(?::(\d+))?$/);
    return { label: label || loc, path: m?.[1] ?? loc, line: m?.[2] ? Number(m[2]) : undefined, note };
  }).filter((c) => c.path);
}

function MyCode({ k, initial, codePid }: { k: string; initial: string; codePid: number }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(initial);
  const save = useMutation({
    mutationFn: () => api.kbSave(k, { links: text }),
    onSuccess: () => {
      setEditing(false);
      qc.invalidateQueries({ queryKey: ["kb"] });
    },
  });
  const links = parseLinks(initial);
  if (editing)
    return (
      <div>
        <Textarea className="min-h-28 font-mono text-[12px]" value={text} placeholder={"一行一个：标签 | 路径:行号 | 备注\n例：Clarke 变换 | src/foc/transform.c:42 | 等幅值"} onChange={(e) => setText(e.target.value)} />
        <div className="mt-2 flex justify-end gap-2">
          <button className="text-[12px] text-muted hover:text-ink" onClick={() => { setText(initial); setEditing(false); }}>取消</button>
          <button className="text-[12px] font-medium text-accent hover:underline" disabled={save.isPending} onClick={() => save.mutate()}>保存</button>
        </div>
      </div>
    );
  return (
    <div>
      {links.length === 0 ? (
        <div className="text-[12px] text-muted">还没有记录这个知识点在你工程里的实现位置。</div>
      ) : (
        <ul className="space-y-1.5">
          {links.map((c, i) => (
            <li key={i} className="text-[13px]">
              {codePid ? (
                <Link to={`/source?project=${codePid}&file=${encodeURIComponent(c.path)}${c.line ? `&line=${c.line}` : ""}`} className="text-accent hover:underline">{c.label}</Link>
              ) : (
                c.label
              )}
              <div className="font-mono text-[11px] text-muted">{c.path}{c.line ? `:${c.line}` : ""}{c.note ? ` · ${c.note}` : ""}</div>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex items-center justify-between text-[11px] text-muted">
        <span>点链接跳到「源码浏览」。位置只保存在本机。</span>
        <button className="text-accent hover:underline" onClick={() => { setText(initial); setEditing(true); }}>编辑</button>
      </div>
    </div>
  );
}

export default function Knowledge() {
  const [params, setParams] = useSearchParams();
  const key = params.get("t") || TOPICS[0].key;
  const topic = TOPICS.find((t) => t.key === key) ?? TOPICS[0];
  const qc = useQueryClient();
  const { data: kb = {}, isLoading } = useQuery({ queryKey: ["kb"], queryFn: api.kb });
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const usable = projects.filter((p) => p.path_ok);
  const [pid, setPid] = useState<number>(0);
  const codePid = pid || usable.find((p) => p.focus)?.id || usable[0]?.id || 0;
  const setStatus = useMutation({
    mutationFn: (s: Status) => api.kbSave(topic.key, { status: s }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["kb"] }),
  });

  const done = TOPICS.filter((t) => kb[t.key]?.status === "done").length;
  const entry = kb[topic.key];
  const status = (entry?.status as Status) ?? "todo";
  const Diagram = topic.diagram;
  const stages = Array.from(new Set(TOPICS.map((t) => t.stage)));

  return (
    <div className="flex h-full">
      <div className="flex w-[260px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line px-4 py-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Assets / Knowledge</div>
          <div className="mt-1 text-lg font-bold">FOC 学习路线</div>
          <div className="mt-2 flex items-center gap-2 text-[11px] text-muted">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-stone-100">
              <div className="h-full rounded-full bg-accent" style={{ width: `${(done / TOPICS.length) * 100}%` }} />
            </div>
            已掌握 {done}/{TOPICS.length}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-2">
          {stages.map((stg) => (
            <div key={stg} className="mb-2">
              <div className="px-4 py-1 text-[11px] text-muted">{stg}</div>
              {TOPICS.filter((t) => t.stage === stg).map((t) => {
                const st = (kb[t.key]?.status as Status) ?? "todo";
                return (
                  <button
                    key={t.key}
                    onClick={() => setParams({ t: t.key })}
                    className={cx("flex w-full items-center gap-2 px-4 py-2 text-left text-[13px] hover:bg-stone-50", t.key === topic.key && "bg-accent-soft font-medium hover:bg-accent-soft")}
                  >
                    <span className={cx("h-2 w-2 shrink-0 rounded-full", STATUS[st].dot)} />
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                    {t.diagram && <Sparkles size={12} className="shrink-0 text-accent" aria-label="有交互图" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1180px] px-8 py-6">
          <div className="flex items-start justify-between gap-6">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">{topic.stage}</div>
              <h1 className="mt-1 text-[26px] font-bold leading-tight">{topic.title}</h1>
              <p className="mt-1.5 text-sm text-muted">{topic.summary}</p>
            </div>
            <div className="flex shrink-0 gap-1 rounded-lg bg-stone-100 p-1 text-[12px]">
              {(Object.keys(STATUS) as Status[]).map((s) => (
                <button
                  key={s}
                  disabled={isLoading}
                  onClick={() => setStatus.mutate(s)}
                  className={cx("flex items-center gap-1 rounded-md px-2.5 py-1", status === s ? "bg-white font-medium shadow-sm" : "text-muted hover:text-ink")}
                >
                  {status === s && s === "done" && <Check size={12} />}
                  {STATUS[s].label}
                </button>
              ))}
            </div>
          </div>

          <Card className="mt-5 p-5">
            <div className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold">
              <BookOpen size={15} /> 要点
            </div>
            <ul className="space-y-1.5">
              {topic.points.map((p, i) => (
                <li key={i} className="flex gap-2 text-[13.5px] leading-relaxed">
                  <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-stone-300" />
                  <span>{p}</span>
                </li>
              ))}
            </ul>
          </Card>

          {Diagram && (
            <Card className="mt-5 p-5">
              <div className="mb-3 flex items-center gap-1.5 text-[13px] font-semibold">
                <Sparkles size={15} className="text-accent" /> 交互图
                <span className="font-normal text-muted">（拖动滑块，悬停曲线看数值）</span>
              </div>
              <Suspense fallback={<div className="flex items-center gap-2 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> 加载中…</div>}>
                <Diagram />
              </Suspense>
            </Card>
          )}

          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Card className="p-5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold">
                  <Code2 size={15} /> 我的代码
                </div>
                {usable.length > 1 && (
                  <div className="w-44">
                    <Select value={codePid} onChange={(e) => setPid(Number(e.target.value))}>
                      {usable.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </Select>
                  </div>
                )}
              </div>
              {isLoading ? null : <MyCode key={topic.key} k={topic.key} initial={entry?.links ?? ""} codePid={codePid} />}
            </Card>
            <Card className="p-5">
              <div className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold">
                <NotebookPen size={15} /> 笔记
              </div>
              {isLoading ? null : <Notes key={topic.key} k={topic.key} initial={entry?.notes ?? ""} />}
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
