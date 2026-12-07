import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Bot, CheckCircle2, ListPlus, Loader2, MessageSquarePlus, Square, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type ChatSession, type Priority, type ReqKind, type RunEvent } from "../api";
import { Markdown } from "../components/Markdown";
import { EventItem } from "../components/RunLog";
import { Button, Chip, Empty, ErrorNote, Select, cx } from "../components/ui";
import { PRIORITY_CHIP, REQ_KIND, relTime } from "../lib/format";

const SUGGESTIONS = [
  "电流环的 Kp、Ki 是在哪里算的？用的什么公式？",
  "梳理一下 CANopen 从收到 SDO 到写进对象字典的调用链",
  "#7 的测试报告说了什么？还差哪些需要上板验证？",
  "主循环里都做了哪些事？哪些可能影响电流环中断的实时性？",
];

type Draft = { kind: ReqKind; title: string; description: string; acceptance: string; priority: Priority };

function useChatEvents(chatId: number | null) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [running, setRunning] = useState(false);
  const cursor = useRef(0);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setEvents([]);
    cursor.current = 0;
  }, [chatId]);
  useEffect(() => {
    if (!chatId) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const r = await api.chatEvents(chatId, cursor.current);
        if (stop) return;
        if (r.events.length) setEvents((e) => [...e, ...r.events]);
        cursor.current = r.cursor;
        setRunning(r.running);
        if (r.running) timer = setTimeout(poll, 800);
      } catch {
        if (!stop) timer = setTimeout(poll, 2000);
      }
    };
    poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [chatId, tick]);
  return { events, running, refresh: () => setTick((t) => t + 1) };
}

function DraftCard({ chatId, seq, draft, created, projectId, onCreated }: { chatId: number; seq: number; draft: Draft; created?: number; projectId: number | null; onCreated: () => void }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: async () => {
      const r = await api.createRequirement({ project_id: projectId!, ...draft });
      await api.draftCreated(chatId, seq, r.id);
      return r;
    },
    onSuccess: () => {
      qc.invalidateQueries();
      onCreated();
    },
  });
  return (
    <div className="rounded-xl border-2 border-dashed border-accent/40 bg-accent-soft/40 p-4">
      <div className="flex items-center gap-2 text-[12px] text-muted">
        <ListPlus size={14} className="text-accent" /> 需求草稿
        <Chip className={REQ_KIND[draft.kind]?.chip}>{REQ_KIND[draft.kind]?.label}</Chip>
        <Chip className={PRIORITY_CHIP[draft.priority]}>{draft.priority}</Chip>
      </div>
      <div className="mt-1.5 text-[15px] font-semibold">{draft.title}</div>
      {draft.description && <div className="mt-2"><Markdown text={draft.description} className="text-[13px]" /></div>}
      {draft.acceptance && (
        <div className="mt-2 rounded-lg bg-white/70 px-3 py-2">
          <div className="text-[11px] text-muted">验收标准</div>
          <div className="whitespace-pre-wrap font-mono text-[12px]">{draft.acceptance}</div>
        </div>
      )}
      <ErrorNote error={m.error} />
      <div className="mt-3">
        {created ? (
          <Link to={`/requirements?open=${created}`} className="inline-flex items-center gap-1 text-[13px] text-emerald-700 hover:underline">
            <CheckCircle2 size={14} /> 已创建 #{created}
          </Link>
        ) : projectId ? (
          <Button size="sm" variant="primary" disabled={m.isPending} onClick={() => m.mutate()}>
            创建为需求
          </Button>
        ) : (
          <span className="text-[12px] text-muted">这个对话没有关联项目，不能直接创建</span>
        )}
      </div>
    </div>
  );
}

function Conversation({ chat }: { chat: ChatSession }) {
  const qc = useQueryClient();
  const { events, running, refresh } = useChatEvents(chat.id);
  const [text, setText] = useState("");
  const bottom = useRef<HTMLDivElement>(null);
  const send = useMutation({
    mutationFn: (t: string) => api.sendChat(chat.id, t),
    onSuccess: () => {
      setText("");
      refresh();
      setTimeout(() => qc.invalidateQueries({ queryKey: ["chats"] }), 500);
    },
  });
  const stop = useMutation({ mutationFn: () => api.cancelChat(chat.id), onSuccess: () => setTimeout(refresh, 300) });
  const busy = running || send.isPending;

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [events.length, running]);
  useEffect(() => {
    if (!running) qc.invalidateQueries({ queryKey: ["chats"] });
  }, [running, qc]);

  const createdMap = useMemo(() => {
    const m = new Map<number, number>();
    events.forEach((e) => e.type === "draft_created" && m.set(Number(e.draft_seq), Number(e.requirement_id)));
    return m;
  }, [events]);

  const submit = (t = text) => {
    if (t.trim() && !busy) send.mutate(t.trim());
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-3 px-6 py-6">
          {events.length === 0 && !busy && (
            <div className="py-10 text-center">
              <Bot size={36} className="mx-auto text-stone-300" />
              <div className="mt-3 text-sm font-medium">问点什么</div>
              <div className="mt-1 text-xs text-muted">助手能只读项目源码、查询需求 / 测试报告 / 构建，并起草需求</div>
              <div className="mx-auto mt-5 grid max-w-xl grid-cols-1 gap-2 sm:grid-cols-2">
                {SUGGESTIONS.map((s) => (
                  <button key={s} onClick={() => submit(s)} className="rounded-lg border border-line bg-white px-3 py-2 text-left text-[12.5px] hover:border-stone-300">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {events.map((e) => {
            if (e.type === "user")
              return (
                <div key={e.seq} className="flex justify-end">
                  <div className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-ink px-4 py-2.5 text-[13.5px] text-white">{e.text}</div>
                </div>
              );
            if (e.type === "text")
              return (
                <div key={e.seq} className="flex gap-2.5">
                  <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent"><Bot size={15} /></div>
                  <div className="min-w-0 flex-1"><Markdown text={String(e.text ?? "")} /></div>
                </div>
              );
            if (e.type === "draft")
              return (
                <div key={e.seq} className="pl-9">
                  <DraftCard chatId={chat.id} seq={e.seq} draft={e.draft as Draft} created={createdMap.get(e.seq)} projectId={chat.project_id} onCreated={refresh} />
                </div>
              );
            if (e.type === "draft_created") return null;
            if (e.type === "result")
              return (
                <div key={e.seq} className="pl-9 text-[11px] text-muted">
                  {String(e.num_turns)} 轮 · {Math.round(Number(e.duration_ms ?? 0) / 1000)}s
                </div>
              );
            return (
              <div key={e.seq} className="pl-9">
                <EventItem e={e} />
              </div>
            );
          })}
          {busy && (
            <div className="flex items-center gap-2 pl-9 text-[12px] text-muted">
              <Loader2 size={14} className="animate-spin" /> 思考中…
            </div>
          )}
          <div ref={bottom} />
        </div>
      </div>
      <div className="border-t border-line bg-white px-6 py-3">
        <div className="mx-auto max-w-3xl">
          <ErrorNote error={send.error} />
          <div className="flex items-end gap-2 rounded-xl border border-line bg-white px-3 py-2 focus-within:border-accent">
            <textarea
              rows={Math.min(8, Math.max(1, text.split("\n").length))}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
              placeholder="问代码、问需求、让它起草需求……（Enter 发送，Shift+Enter 换行）"
              className="max-h-48 flex-1 resize-none bg-transparent py-1 text-[13.5px] outline-none placeholder:text-stone-400"
            />
            {busy ? (
              <button onClick={() => stop.mutate()} className="flex h-8 w-8 items-center justify-center rounded-lg bg-stone-200 hover:bg-stone-300" title="停止">
                <Square size={13} />
              </button>
            ) : (
              <button onClick={() => submit()} disabled={!text.trim()} className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-white disabled:opacity-40" title="发送">
                <ArrowUp size={16} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function Assistant() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: list = [] } = useQuery({ queryKey: ["chats"], queryFn: () => api.chats(), refetchInterval: 5000 });
  const { data: sys } = useQuery({ queryKey: ["system"], queryFn: api.systemStatus });
  const defaultPid = projects.find((p) => p.focus)?.id ?? projects[0]?.id ?? null;
  const [newPid, setNewPid] = useState<number | null>(null);
  const selId = Number(params.get("c")) || null;
  const chat = list.find((c) => c.id === selId);
  const create = useMutation({
    mutationFn: () => api.createChat(newPid ?? defaultPid),
    onSuccess: (c) => {
      qc.invalidateQueries({ queryKey: ["chats"] });
      setParams({ c: String(c.id) });
    },
  });
  const del = useMutation({
    mutationFn: (id: number) => api.deleteChat(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["chats"] });
      setParams({});
    },
  });
  const pname = (id: number | null) => projects.find((p) => p.id === id)?.name ?? "未关联项目";

  return (
    <div className="flex h-full">
      <div className="flex w-[280px] shrink-0 flex-col border-r border-line bg-white">
        <div className="border-b border-line px-4 py-4">
          <div className="text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Intelligence / Assistant</div>
          <div className="mt-1 text-lg font-bold">AI 助手</div>
          <div className="mt-1 text-[11px] text-muted">{sys ? (sys.agent.mode === "mock" ? "模拟模式（不调用模型）" : `${sys.agent.model}${sys.agent.base_url ? " · 中转" : ""}`) : ""}</div>
          <div className="mt-3 flex gap-2">
            <div className="min-w-0 flex-1">
              <Select value={newPid ?? defaultPid ?? ""} onChange={(e) => setNewPid(e.target.value ? Number(e.target.value) : null)}>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                <option value="">不关联项目</option>
              </Select>
            </div>
            <Button variant="primary" className="h-[38px] shrink-0 px-3" onClick={() => create.mutate()} title="新对话">
              <MessageSquarePlus size={16} />
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {list.length === 0 && <div className="p-4 text-xs text-muted">还没有对话</div>}
          {list.map((c) => (
            <div key={c.id} className={cx("group flex items-start border-b border-line hover:bg-stone-50", c.id === selId && "bg-accent-soft hover:bg-accent-soft")}>
              <button onClick={() => setParams({ c: String(c.id) })} className="min-w-0 flex-1 px-4 py-2.5 text-left">
                <div className="flex items-center gap-1.5 truncate text-[13px] font-medium">
                  {c.running && <Loader2 size={12} className="shrink-0 animate-spin text-sky-600" />}
                  {c.status === "error" && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />}
                  <span className="truncate">{c.title}</span>
                </div>
                <div className="mt-0.5 flex justify-between text-[11px] text-muted">
                  <span className="truncate">{pname(c.project_id)}</span>
                  <span className="shrink-0">{relTime(c.updated_at)}</span>
                </div>
              </button>
              <button onClick={() => confirm("删除这个对话？") && del.mutate(c.id)} className="mr-2 mt-3 hidden rounded p-1 text-muted hover:bg-stone-200 group-hover:block" title="删除">
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      </div>
      {chat ? (
        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-white px-6 text-[13px]">
            <span className="truncate font-semibold">{chat.title}</span>
            <span className="text-muted">· {pname(chat.project_id)}</span>
            {chat.status === "error" && <span className="truncate text-[12px] text-red-600">上次出错：{chat.error}</span>}
          </div>
          <Conversation key={chat.id} chat={chat} />
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <Empty
            icon={<Bot size={40} />}
            title="选一个对话，或新建一个"
            hint="助手按项目对话：能只读源码、查询需求和测试报告、起草需求。"
            action={
              <Button variant="primary" onClick={() => create.mutate()}>
                <MessageSquarePlus size={15} /> 新对话
              </Button>
            }
          />
        </div>
      )}
    </div>
  );
}
