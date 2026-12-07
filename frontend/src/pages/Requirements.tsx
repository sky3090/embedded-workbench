import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Bot, ListChecks, Play, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type Priority, type ReqKind, type ReqStatus, type Requirement, type RequirementInput } from "../api";
import { Button, Card, Chip, Drawer, Empty, ErrorNote, Field, Input, Modal, PageHeader, Select, Textarea, cx } from "../components/ui";
import { BOARD_COLUMNS, PRIORITY_CHIP, REQ_KIND, REQ_STATUS, relTime } from "../lib/format";

const PRIORITIES: Priority[] = ["P0", "P1", "P2", "P3"];

function NewRequirement({ defaultProject, onClose }: { defaultProject?: number; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const [f, setF] = useState<RequirementInput>({
    project_id: defaultProject ?? 0,
    kind: "feature",
    title: "",
    description: "",
    acceptance: "",
    priority: "P2",
  });
  useEffect(() => {
    if (!f.project_id && projects.length) setF((s) => ({ ...s, project_id: (projects.find((p) => p.focus) ?? projects[0]).id }));
  }, [projects, f.project_id]);
  const set = <K extends keyof RequirementInput>(k: K, v: RequirementInput[K]) => setF((s) => ({ ...s, [k]: v }));

  const save = useMutation({
    mutationFn: () => api.createRequirement(f),
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });

  return (
    <Modal
      open
      wide
      title="提交需求 / 缺陷"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!f.title.trim() || !f.project_id || save.isPending} onClick={() => save.mutate()}>
            提交
          </Button>
        </>
      }
    >
      <ErrorNote error={save.error} />
      {projects.length === 0 && <ErrorNote error="还没有项目，请先到「项目」页新建一个。" />}
      <div className="grid grid-cols-3 gap-x-5">
        <Field label="项目" required>
          <Select value={f.project_id} onChange={(e) => set("project_id", Number(e.target.value))}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="类型">
          <div className="flex h-[38px] gap-1 rounded-lg bg-stone-100 p-1">
            {(Object.keys(REQ_KIND) as ReqKind[]).map((k) => (
              <button
                key={k}
                onClick={() => set("kind", k)}
                className={cx("flex-1 rounded-md text-sm", f.kind === k ? "bg-white font-medium shadow-sm" : "text-muted")}
              >
                {REQ_KIND[k].label}
              </button>
            ))}
          </div>
        </Field>
        <Field label="优先级">
          <Select value={f.priority} onChange={(e) => set("priority", e.target.value as Priority)}>
            {PRIORITIES.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="标题" required>
        <Input
          value={f.title}
          onChange={(e) => set("title", e.target.value)}
          placeholder={f.kind === "bug" ? "例如：电流环周期偶发偏大 0.5µs" : "例如：位置环增加速度前馈"}
          autoFocus
        />
      </Field>
      <Field label="描述" hint="背景、现象、你希望怎么改。写得越具体，agent 改得越准">
        <Textarea className="min-h-28" value={f.description} onChange={(e) => set("description", e.target.value)} />
      </Field>
      <Field
        label="验收标准"
        hint="测试 agent 上板后照这个判定是否通过。尽量写成可测量的条件，一行一条"
      >
        <Textarea
          className="min-h-24 font-mono text-[13px]"
          value={f.acceptance}
          onChange={(e) => set("acceptance", e.target.value)}
          placeholder={"- 编译无新增警告\n- g_stats.isr_latency_us < 1.5，连续 10 s\n- 不需要使能功率级"}
        />
      </Field>
    </Modal>
  );
}

function RequirementDetail({ r, onClose }: { r: Requirement; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState(r);
  useEffect(() => setF(r), [r]);
  const dirty = f.title !== r.title || f.description !== r.description || f.acceptance !== r.acceptance || f.priority !== r.priority || f.kind !== r.kind;

  const update = useMutation({
    mutationFn: (body: Partial<RequirementInput> & { status?: ReqStatus }) => api.updateRequirement(r.id, body),
    onSuccess: () => qc.invalidateQueries(),
  });
  const start = useMutation({
    mutationFn: () => api.implement(r.id),
    onSuccess: () => qc.invalidateQueries(),
  });
  const del = useMutation({
    mutationFn: () => api.deleteRequirement(r.id),
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex items-center justify-between border-b border-line px-6 py-4">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-muted">#{r.id}</span>
          <Chip className={REQ_KIND[r.kind].chip}>{REQ_KIND[r.kind].label}</Chip>
          <span className="text-muted">{r.project_name}</span>
        </div>
        <button onClick={onClose} className="rounded-md p-1 text-muted hover:bg-stone-100">
          <X size={18} />
        </button>
      </div>

      <div className="flex-1 px-6 py-5">
        <ErrorNote error={update.error || del.error || start.error} />
        <input
          value={f.title}
          onChange={(e) => setF({ ...f, title: e.target.value })}
          className="mb-4 w-full text-xl font-bold outline-none"
        />

        <div className="mb-5 rounded-xl border border-line bg-stone-50 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs text-muted">状态</span>
            <Chip className={REQ_STATUS[r.status].chip}>{REQ_STATUS[r.status].label}</Chip>
          </div>
          <div className="mt-1 text-xs text-muted">{REQ_STATUS[r.status].hint}</div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {(r.status === "pending" || r.status === "failed") && (
              <Button size="sm" variant="primary" disabled={start.isPending} onClick={() => start.mutate()}>
                <Play size={13} /> {r.status === "failed" ? "重新派 agent" : "派 agent 实现"}
              </Button>
            )}
            {(r.branch || r.status !== "pending") && (
              <Link to={`/builds?req=${r.id}`} className="inline-flex items-center gap-1 text-xs text-accent hover:underline">
                代码与构建 <ArrowUpRight size={12} />
              </Link>
            )}
          </div>
          <details className="mt-3">
          <summary className="cursor-pointer text-[11px] text-muted">手动改状态</summary>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {(Object.keys(REQ_STATUS) as ReqStatus[])
              .filter((s) => s !== r.status)
              .map((s) => (
                <button
                  key={s}
                  onClick={() => update.mutate({ status: s })}
                  className="rounded-md border border-line bg-white px-2 py-1 text-[11px] hover:border-stone-400"
                >
                  → {REQ_STATUS[s].label}
                </button>
              ))}
          </div>
          </details>
          <div className="mt-3 flex items-center gap-1.5 text-[11px] text-muted">
            <Bot size={12} /> agent 在独立分支上改代码并编译，完成后到「代码与构建」审核；手动改状态一般用不到
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-4">
          <Field label="类型">
            <Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as ReqKind })}>
              <option value="feature">需求</option>
              <option value="bug">缺陷</option>
            </Select>
          </Field>
          <Field label="优先级">
            <Select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value as Priority })}>
              {PRIORITIES.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </Select>
          </Field>
        </div>
        <Field label="描述">
          <Textarea className="min-h-32" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
        <Field label="验收标准">
          <Textarea className="min-h-28 font-mono text-[13px]" value={f.acceptance} onChange={(e) => setF({ ...f, acceptance: e.target.value })} />
        </Field>

        <div className="mt-2 grid grid-cols-2 gap-3 text-xs text-muted">
          <div>创建：{new Date(r.created_at).toLocaleString("zh-CN")}</div>
          <div>更新：{new Date(r.updated_at).toLocaleString("zh-CN")}</div>
          <div className="col-span-2">工作分支：{r.branch || "（agent 开始实现后创建）"}</div>
        </div>
      </div>

      <div className="sticky bottom-0 flex gap-2 border-t border-line bg-white px-6 py-3.5">
        <Button variant="danger" onClick={() => confirm(`删除 #${r.id}？`) && del.mutate()}>
          <Trash2 size={14} /> 删除
        </Button>
        <div className="flex-1" />
        <Button disabled={!dirty} onClick={() => setF(r)}>
          还原
        </Button>
        <Button
          variant="primary"
          disabled={!dirty || update.isPending}
          onClick={() =>
            update.mutate({ title: f.title, description: f.description, acceptance: f.acceptance, priority: f.priority, kind: f.kind })
          }
        >
          保存
        </Button>
      </div>
    </div>
  );
}

function ReqCard({ r, onOpen }: { r: Requirement; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="block w-full rounded-lg border border-line bg-white p-3 text-left transition hover:border-stone-300 hover:shadow-sm">
      <div className="flex items-center gap-1.5">
        <Chip className={PRIORITY_CHIP[r.priority]}>{r.priority}</Chip>
        <Chip className={REQ_KIND[r.kind].chip}>{REQ_KIND[r.kind].label}</Chip>
        <span className="ml-auto text-[11px] text-muted">#{r.id}</span>
      </div>
      <div className="mt-2 line-clamp-2 text-[13px] font-medium leading-snug">{r.title}</div>
      <div className="mt-2 flex items-center justify-between text-[11px] text-muted">
        <span className="truncate">{r.project_name}</span>
        <span className="shrink-0">{relTime(r.updated_at)}</span>
      </div>
    </button>
  );
}

export default function Requirements() {
  const [params, setParams] = useSearchParams();
  const projectFilter = params.get("project") ? Number(params.get("project")) : undefined;
  const kindFilter = (params.get("kind") as ReqKind) || undefined;
  const statusFilter = (params.get("status") as ReqStatus) || undefined;
  const openId = Number(params.get("open")) || null;
  const creating = !!params.get("new");
  const [showClosed, setShowClosed] = useState(false);

  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: reqs = [], isLoading } = useQuery({
    queryKey: ["requirements", { project_id: projectFilter, kind: kindFilter }],
    queryFn: () => api.requirements({ project_id: projectFilter, kind: kindFilter }),
  });
  const { data: allReqs = [] } = useQuery({ queryKey: ["requirements", {}], queryFn: () => api.requirements() });
  const opened = openId ? allReqs.find((r) => r.id === openId) : undefined;

  const setParam = (k: string, v: string | undefined) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next);
  };

  const columns = useMemo(() => {
    const cols = statusFilter ? [statusFilter] : showClosed ? [...BOARD_COLUMNS, "closed" as ReqStatus] : BOARD_COLUMNS;
    return cols.map((s) => ({ s, items: reqs.filter((r) => r.status === s) }));
  }, [reqs, statusFilter, showClosed]);

  return (
    <div className="flex h-full flex-col px-10 py-8">
      <PageHeader
        crumb="Workspace / Requirements"
        title="需求与缺陷"
        subtitle="提交需求和验收标准，agent 在独立分支实现，你在审核和发布两个节点把关。"
        actions={
          <Button variant="primary" onClick={() => setParam("new", "1")}>
            <Plus size={16} /> 提交需求
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="w-52">
        <Select value={projectFilter ?? ""} onChange={(e) => setParam("project", e.target.value || undefined)}>
          <option value="">全部项目</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        </div>
        <div className="flex h-[38px] gap-1 rounded-lg border border-line bg-white p-1 text-sm">
          {[
            ["", "全部"],
            ["feature", "需求"],
            ["bug", "缺陷"],
          ].map(([k, label]) => (
            <button
              key={k}
              onClick={() => setParam("kind", k || undefined)}
              className={cx("rounded-md px-3", (kindFilter ?? "") === k ? "bg-stone-100 font-medium" : "text-muted")}
            >
              {label}
            </button>
          ))}
        </div>
        {statusFilter && (
          <button
            onClick={() => setParam("status", undefined)}
            className="inline-flex h-[38px] items-center gap-1.5 rounded-lg border border-line bg-white px-3 text-sm"
          >
            只看：{REQ_STATUS[statusFilter].label} <X size={14} />
          </button>
        )}
        <label className="ml-auto flex items-center gap-2 text-sm text-muted">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} className="accent-accent" />
          显示已关闭
        </label>
      </div>

      {!isLoading && reqs.length === 0 ? (
        <Card>
          <Empty
            icon={<ListChecks size={40} />}
            title="还没有需求"
            hint="提交第一个需求或缺陷。记得写验收标准，后面测试 agent 要用。"
            action={
              <Button variant="primary" onClick={() => setParam("new", "1")}>
                <Plus size={16} /> 提交需求
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
          {columns.map(({ s, items }) => (
            <div key={s} className="flex w-[260px] shrink-0 flex-col rounded-xl bg-stone-200/40">
              <div className="flex items-center gap-2 px-3 pb-2 pt-3">
                <span className={cx("h-2 w-2 rounded-full", REQ_STATUS[s].dot)} />
                <span className="text-[13px] font-semibold">{REQ_STATUS[s].label}</span>
                <span className="text-xs text-muted">{items.length}</span>
              </div>
              <div className="px-3 pb-2 text-[11px] text-muted">{REQ_STATUS[s].hint}</div>
              <div className="flex-1 space-y-2 overflow-y-auto px-2 pb-2">
                {items.map((r) => (
                  <ReqCard key={r.id} r={r} onOpen={() => setParam("open", String(r.id))} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {creating && <NewRequirement defaultProject={projectFilter} onClose={() => setParam("new", undefined)} />}
      <Drawer open={!!opened} onClose={() => setParam("open", undefined)}>
        {opened && <RequirementDetail r={opened} onClose={() => setParam("open", undefined)} />}
      </Drawer>
    </div>
  );
}
