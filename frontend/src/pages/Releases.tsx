import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  ExternalLink,
  FolderArchive,
  GitMerge,
  Loader2,
  Package,
  Sparkles,
  Tag,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Release, type RunEvent } from "../api";
import { EventItem } from "../components/RunLog";
import { Button, Card, Chip, Empty, ErrorNote, Field, Input, Modal, PageHeader, Select, Textarea, cx } from "../components/ui";
import { REQ_KIND, relTime } from "../lib/format";

const REL_STATUS: Record<string, { label: string; chip: string }> = {
  queued: { label: "排队中", chip: "bg-stone-100 text-stone-600" },
  running: { label: "发布中", chip: "bg-sky-50 text-sky-700" },
  succeeded: { label: "已发布", chip: "bg-emerald-50 text-emerald-700" },
  failed: { label: "失败", chip: "bg-red-50 text-red-700" },
};
const VERDICT: Record<string, { label: string; cls: string }> = {
  pass: { label: "测试通过", cls: "text-emerald-700" },
  fail: { label: "测试不通过", cls: "text-red-700" },
  inconclusive: { label: "无法判定", cls: "text-amber-700" },
};
const SRC: Record<string, string> = { sim: "模拟", jlink: "J-Link", manual: "人工判定" };

/* ------------------------------------------------------------------ 发布对话框 */

function ReleaseDialog({ pid, ids, onClose }: { pid: number; ids: number[]; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: d, error, isLoading } = useQuery({ queryKey: ["draft", pid, ids], queryFn: () => api.releaseDraft(pid, ids), staleTime: Infinity });
  const [tag, setTag] = useState("");
  const [title, setTitle] = useState("");
  const [notes, setNotes] = useState("");
  const [values, setValues] = useState<Record<string, number>>({});
  const [step, setStep] = useState<"edit" | "confirm">("edit");

  useEffect(() => {
    if (!d) return;
    setTag(d.version.tag);
    setTitle(d.version.tag);
    setNotes(d.notes);
    setValues(d.version.suggested);
  }, [d]);

  // 改了版本宏 → 按模板重新算 tag；你手动改过 tag 后就不再自动覆盖
  const [tagTouched, setTagTouched] = useState(false);
  const macroVals = useMemo(() => Object.fromEntries((d?.version.macros ?? []).map((m) => [m.name, values[m.name] ?? m.value])), [d, values]);
  useEffect(() => {
    if (d?.version.template && !tagTouched) setTag(renderTag(d.version.template, macroVals));
  }, [d, macroVals, tagTouched]);

  const ai = useMutation({ mutationFn: () => api.aiNotes(pid, notes, ids), onSuccess: (r) => setNotes(r.notes) });
  const create = useMutation({
    mutationFn: () => {
      const changes = Object.fromEntries(Object.entries(values).filter(([k, v]) => d?.version.macros.find((m) => m.name === k)?.value !== v));
      return api.createRelease(pid, { requirement_ids: ids, tag: tag.trim(), title: title.trim(), notes, version_changes: changes });
    },
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });

  const changed = d ? Object.entries(values).filter(([k, v]) => d.version.macros.find((m) => m.name === k)?.value !== v) : [];
  const tagExists = !!d?.version.existing_tags.includes(tag.trim());
  const blocking = (d?.problems ?? []).filter((p) => !p.startsWith("tag ")).length > 0 || tagExists || !tag.trim();

  return (
    <Modal
      open
      wide
      title={step === "edit" ? "准备发布" : `确认发布 ${tag}`}
      onClose={onClose}
      footer={
        step === "edit" ? (
          <>
            <Button onClick={onClose}>取消</Button>
            <Button variant="primary" disabled={!d || blocking} onClick={() => setStep("confirm")}>
              下一步：确认
            </Button>
          </>
        ) : (
          <>
            <Button onClick={() => setStep("edit")}>返回修改</Button>
            <Button variant="primary" disabled={create.isPending} onClick={() => create.mutate()}>
              <CloudUpload size={14} /> {d?.remote ? "发布并推送" : "本地发布"}
            </Button>
          </>
        )
      }
    >
      <ErrorNote error={error || create.error || ai.error} />
      {isLoading && (
        <div className="flex items-center gap-2 py-8 text-sm text-muted">
          <Loader2 size={16} className="animate-spin" /> 检查分支冲突、读取版本号…
        </div>
      )}
      {d && step === "edit" && (
        <>
          {d.problems.length > 0 && (
            <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-800">
              {d.problems.map((p) => (
                <div key={p} className="flex items-start gap-1.5">
                  <AlertTriangle size={14} className="mt-0.5 shrink-0" /> {p}
                </div>
              ))}
            </div>
          )}

          <div className="mb-4 rounded-xl border border-line">
            <div className="border-b border-line px-4 py-2 text-[12px] font-semibold text-muted">
              合并 {d.requirements.length} 个需求到 {d.branch} @ {d.base.slice(0, 8)}
            </div>
            {d.requirements.map((r) => (
              <div key={r.id} className="flex items-center gap-2 border-b border-line px-4 py-2 text-[13px] last:border-0">
                <GitMerge size={14} className="text-muted" />
                <Chip className={REQ_KIND[r.kind as "bug" | "feature"]?.chip}>{REQ_KIND[r.kind as "bug" | "feature"]?.label}</Chip>
                <span className="min-w-0 flex-1 truncate">
                  #{r.id} {r.title}
                </span>
                <span className="text-[11px] text-muted">{r.commits.length} 个提交</span>
                {r.verdict && (
                  <span className={cx("text-[11px]", VERDICT[r.verdict]?.cls)}>
                    {VERDICT[r.verdict]?.label}
                    {r.report_source ? `（${SRC[r.report_source] ?? r.report_source}）` : ""}
                  </span>
                )}
                {r.conflicts === null ? (
                  <span className="text-[11px] text-muted">无法预检冲突</span>
                ) : r.conflicts.length ? (
                  <span className="text-[11px] text-red-700">冲突</span>
                ) : (
                  <span className="text-[11px] text-emerald-700">可合并</span>
                )}
              </div>
            ))}
          </div>

          {d.version.file && (
            <Field label={`版本号（${d.version.file}）`} hint="只能改直接写数字的宏；改动会作为一个单独的提交">
              <div className="flex flex-wrap gap-3">
                {d.version.macros
                  .filter((m) => /VER|VERSION/i.test(m.name) || m.name in d.version.suggested)
                  .map((m) => (
                    <label key={m.name} className="flex items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-[12px]">
                      <span className="font-mono text-muted">{m.name}</span>
                      {m.editable ? (
                        <input
                          type="number"
                          min={0}
                          className={cx("w-14 rounded border border-line px-1 py-0.5 text-right font-mono", values[m.name] !== undefined && values[m.name] !== m.value && "border-accent bg-accent-soft")}
                          value={values[m.name] ?? m.value}
                          onChange={(e) => setValues({ ...values, [m.name]: Number(e.target.value) })}
                        />
                      ) : (
                        <span className="font-mono">{m.value}</span>
                      )}
                    </label>
                  ))}
              </div>
              {d.version.error && <div className="mt-1 text-xs text-red-600">{d.version.error}</div>}
            </Field>
          )}

          <div className="grid grid-cols-2 gap-x-5">
            <Field label="版本 tag" hint={d.version.existing_tags.length ? `已有：${d.version.existing_tags.slice(-4).join("、")}` : "仓库里还没有 tag"}>
              <div className="flex gap-2">
                <Input
                  className={cx("font-mono", tagExists && "border-red-400")}
                  value={tag}
                  onChange={(e) => {
                    setTag(e.target.value);
                    setTagTouched(true);
                  }}
                />
                {d.version.template && (
                  <Button size="sm" className="h-[38px] shrink-0" title={`按模板 ${d.version.template} 重新生成`} onClick={() => setTagTouched(false)}>
                    <Tag size={13} />
                  </Button>
                )}
              </div>
              {tagExists && <div className="mt-1 text-xs text-red-600">这个 tag 已经存在</div>}
            </Field>
            <Field label="标题">
              <Input value={title} onChange={(e) => setTitle(e.target.value)} />
            </Field>
          </div>

          <Field label="发布说明" hint="Markdown。发布时会自动追加构建信息（Flash/RAM、提交号）">
            <Textarea className="min-h-56 font-mono text-[12.5px]" value={notes} onChange={(e) => setNotes(e.target.value)} />
            <div className="mt-2 flex">
              <Button size="sm" disabled={ai.isPending} onClick={() => ai.mutate()}>
                {ai.isPending ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />} 让 agent 润色
              </Button>
            </div>
          </Field>
        </>
      )}

      {d && step === "confirm" && (
        <div className="space-y-3 text-[13px]">
          <p className="text-muted">请核对将要执行的操作：</p>
          <ol className="list-decimal space-y-2 pl-5">
            <li>
              在独立工作区基于 <code className="font-mono">{d.branch}@{d.base.slice(0, 8)}</code> 合并 {d.requirements.length} 个需求分支
              {changed.length > 0 && <>，修改版本号 {changed.map(([k, v]) => `${k} → ${v}`).join("、")}</>}
            </li>
            <li>用合并后的代码重新构建，构建失败则中止</li>
            <li>
              打 tag <code className="font-mono font-semibold">{tag}</code>，固件、发布说明、测试报告归档到本地
            </li>
            {d.remote ? (
              <>
                <li>
                  推送到 <code className="font-mono">{d.remote}</code>：{d.branch} 分支（仅快进）和 tag
                  {d.unpushed.length > 0 && (
                    <div className="mt-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900">
                      你本地 {d.branch} 上还有 {d.unpushed.length} 个未推送的提交会一起推上去：
                      <div className="mt-1 max-h-28 overflow-y-auto font-mono">
                        {d.unpushed.map((c) => (
                          <div key={c}>{c}</div>
                        ))}
                      </div>
                    </div>
                  )}
                </li>
                <li>
                  {d.gh_ready ? (
                    <>创建 GitHub Release{d.repo_url ? `（${d.repo_url}）` : ""}，上传固件和测试报告</>
                  ) : (
                    <span className="text-amber-800">跳过 GitHub Release：{d.gh_message}</span>
                  )}
                </li>
              </>
            ) : (
              <li className="text-amber-800">没有远程仓库：只做本地发布，之后在你的工作区运行 git merge --ff-only {tag}</li>
            )}
            <li>需求标记为「已发布」，删除已合并的需求分支和工作区</li>
          </ol>
          <p className="text-[12px] text-muted">你的工作区和本地 {d.branch} 分支不会被修改。</p>
        </div>
      )}
    </Modal>
  );
}

function renderTag(template: string, vals: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (all, k: string) => (k in vals ? String(vals[k]) : all));
}

/* ------------------------------------------------------------------ 发布记录 */

function ReleaseLog({ rel }: { rel: Release }) {
  const live = rel.status === "queued" || rel.status === "running";
  const [events, setEvents] = useState<RunEvent[]>([]);
  const cursor = useRef(0);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      const r = await api.releaseEvents(rel.id, cursor.current);
      if (stop) return;
      if (r.events.length) setEvents((e) => [...e, ...r.events]);
      cursor.current = r.cursor;
    };
    tick();
    const t = live ? setInterval(tick, 1200) : undefined;
    return () => {
      stop = true;
      if (t) clearInterval(t);
    };
  }, [rel.id, live]);
  return (
    <div className="space-y-1.5 border-t border-line px-5 py-3">
      {events.map((e) => (
        <EventItem key={e.seq} e={e} />
      ))}
    </div>
  );
}

function ReleaseRow({ rel }: { rel: Release }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(rel.status === "running" || rel.status === "failed");
  const live = rel.status === "queued" || rel.status === "running";
  const cancel = useMutation({ mutationFn: () => api.cancelRelease(rel.id), onSuccess: () => qc.invalidateQueries() });
  return (
    <Card className="overflow-hidden">
      <div className="flex items-start gap-3 px-5 py-3.5">
        <button onClick={() => setOpen(!open)} className="mt-1 text-muted">
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[15px] font-bold">{rel.tag}</span>
            <Chip className={REL_STATUS[rel.status].chip}>
              {live && <Loader2 size={10} className="animate-spin" />}
              {REL_STATUS[rel.status].label}
            </Chip>
            {rel.status === "succeeded" && <span className="text-[11px] text-muted">{rel.pushed ? "已推送" : "仅本地"}</span>}
            {live && <span className="text-[12px] text-sky-700">{rel.phase}</span>}
            <span className="ml-auto text-[11px] text-muted">{relTime(rel.created_at)}</span>
          </div>
          <div className="mt-1 text-[13px]">{rel.title !== rel.tag ? rel.title : ""}</div>
          <div className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-muted">
            {rel.requirements.map((r) => (
              <span key={r.id}>
                #{r.id} {r.title}
              </span>
            ))}
          </div>
          {rel.error && (
            <div className="mt-1.5 flex items-start gap-1.5 text-[12px] text-red-700">
              <XCircle size={13} className="mt-0.5 shrink-0" /> {rel.error}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-3 text-[12px]">
            {rel.commit && <span className="font-mono text-muted">{rel.commit.slice(0, 10)}</span>}
            {rel.url && (
              <a href={rel.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                GitHub Release <ExternalLink size={12} />
              </a>
            )}
            {rel.archive_dir && (
              <span className="inline-flex items-center gap-1 text-muted" title={rel.archive_dir}>
                <FolderArchive size={13} /> <span className="font-mono">{rel.archive_dir.split(/[\\/]/).slice(-3).join("/")}</span>
              </span>
            )}
            {live && (
              <Button size="sm" variant="danger" onClick={() => confirm("取消发布？已推送的内容不会撤回。") && cancel.mutate()}>
                取消
              </Button>
            )}
          </div>
        </div>
      </div>
      {open && <ReleaseLog rel={rel} />}
    </Card>
  );
}

/* ------------------------------------------------------------------ 页面 */

export default function Releases() {
  const [params, setParams] = useSearchParams();
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const pid = Number(params.get("project")) || projects.find((p) => p.focus)?.id || projects[0]?.id || 0;
  const proj = projects.find((p) => p.id === pid);
  const { data: reqs = [] } = useQuery({ queryKey: ["requirements", { project_id: pid }], queryFn: () => api.requirements({ project_id: pid }), enabled: !!pid });
  const { data: releases = [] } = useQuery({
    queryKey: ["releases", pid],
    queryFn: () => api.releases(pid),
    enabled: !!pid,
    refetchInterval: (q) => ((q.state.data ?? []).some((r) => r.status === "queued" || r.status === "running") ? 1500 : 10000),
  });
  const ready = reqs.filter((r) => r.status === "ready");
  const [sel, setSel] = useState<number[]>([]);
  useEffect(() => {
    const pre = Number(params.get("req"));
    setSel(ready.filter((r) => !pre || r.id === pre).map((r) => r.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pid, ready.length]);
  const [dialog, setDialog] = useState(false);
  const busy = releases.some((r) => r.status === "queued" || r.status === "running");

  return (
    <div className="mx-auto max-w-[1100px] px-10 py-8">
      <PageHeader
        crumb="Workspace / Releases"
        title="版本发布"
        subtitle="把测试通过的需求合并、改版本号、重新构建、打 tag，推送并创建 GitHub Release。你的工作区不会被修改。"
        actions={
          <div className="w-56">
            <Select value={pid} onChange={(e) => setParams({ project: e.target.value })}>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
        }
      />

      <Card className="mb-6">
        <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
          <div>
            <div className="text-[15px] font-semibold">待发布</div>
            <div className="text-xs text-muted">测试通过或人工判定通过的需求</div>
          </div>
          <Button variant="primary" disabled={!sel.length || busy} onClick={() => setDialog(true)}>
            <Package size={15} /> 准备发布（{sel.length}）
          </Button>
        </div>
        {ready.length === 0 ? (
          <Empty icon={<CheckCircle2 size={32} />} title="没有待发布的需求" hint="需求在「测试验证」里通过（或人工判定通过）后会出现在这里。" />
        ) : (
          ready.map((r) => (
            <label key={r.id} className="flex cursor-pointer items-center gap-3 border-b border-line px-5 py-3 last:border-0 hover:bg-stone-50">
              <input
                type="checkbox"
                className="accent-accent"
                checked={sel.includes(r.id)}
                onChange={(e) => setSel(e.target.checked ? [...sel, r.id] : sel.filter((x) => x !== r.id))}
              />
              <Chip className={REQ_KIND[r.kind].chip}>{REQ_KIND[r.kind].label}</Chip>
              <span className="min-w-0 flex-1 truncate text-[13px]">
                <span className="text-muted">#{r.id}</span> {r.title}
              </span>
              <span className="font-mono text-[11px] text-muted">{r.branch}</span>
              <Link to={`/tests?req=${r.id}`} className="text-[12px] text-accent hover:underline" onClick={(e) => e.stopPropagation()}>
                测试报告
              </Link>
            </label>
          ))
        )}
        {proj && (!proj.repo_url || !proj.version_file) && (
          <div className="border-t border-line px-5 py-2.5 text-[12px] text-muted">
            {!proj.repo_url && "没有设置 GitHub 仓库（owner/repo）：有 origin 时会推送分支和 tag，但 GitHub Release 由 gh 按 origin 推断；没有 origin 时只做本地发布。"}
            {!proj.version_file && " 没有设置版本号文件：只按 tag 递增，不改固件里的版本号。"}
            <Link className="ml-1 text-accent hover:underline" to={`/projects?open=${proj.id}`}>
              项目设置
            </Link>
          </div>
        )}
      </Card>

      <div className="mb-3 text-[15px] font-semibold">发布记录</div>
      {releases.length === 0 ? (
        <Card>
          <Empty icon={<Tag size={32} />} title="还没有发布过" />
        </Card>
      ) : (
        <div className="space-y-3">
          {releases.map((r) => (
            <ReleaseRow key={r.id} rel={r} />
          ))}
        </div>
      )}

      {dialog && pid > 0 && <ReleaseDialog pid={pid} ids={sel} onClose={() => setDialog(false)} />}
    </div>
  );
}
