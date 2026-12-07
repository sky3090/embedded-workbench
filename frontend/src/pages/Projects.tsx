import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Code2, FolderKanban, GitBranch, ListChecks, Plus, Star } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { api, type Project, type ProjectInput } from "../api";
import { Button, Card, Empty, ErrorNote, Field, Input, Modal, PageHeader, Progress, Select, Textarea, cx } from "../components/ui";
import { PROJECT_STATUS, REQ_STATUS } from "../lib/format";

const EMPTY: ProjectInput = {
  name: "",
  description: "",
  local_path: "",
  repo_url: "",
  default_branch: "main",
  mcu: "",
  jlink_device: "",
  build_command: "",
  artifact_path: "",
  status: "active",
  focus: false,
  due_date: null,
  hw_backend: "sim",
  jlink_serial: "",
  jlink_speed: 4000,
  hw_writable: "",
  hw_power_vars: "",
  hw_safe_state: "",
  hw_sim_overrides: "",
  version_file: "",
  version_bump: "",
  tag_template: "",
  term_macros: "",
  mem_regions: "",
  mem_hot_rules: "",
  exp_switches: "",
};

function ProjectForm({ initial, onClose }: { initial: Project | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<ProjectInput>(initial ? { ...EMPTY, ...initial } : EMPTY);
  const set = <K extends keyof ProjectInput>(k: K, v: ProjectInput[K]) => setF((s) => ({ ...s, [k]: v }));

  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, due_date: f.due_date || null };
      return initial ? api.updateProject(initial.id, body) : api.createProject(body);
    },
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });
  const del = useMutation({
    mutationFn: () => api.deleteProject(initial!.id),
    onSuccess: () => {
      qc.invalidateQueries();
      onClose();
    },
  });

  return (
    <Modal
      open
      wide
      title={initial ? `编辑项目 · ${initial.name}` : "新建项目"}
      onClose={onClose}
      footer={
        <>
          {initial && (
            <Button
              variant="danger"
              className="mr-auto"
              onClick={() => confirm(`删除项目「${initial.name}」及其所有需求？本地代码不受影响。`) && del.mutate()}
            >
              删除项目
            </Button>
          )}
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" disabled={!f.name.trim() || save.isPending} onClick={() => save.mutate()}>
            {initial ? "保存" : "创建"}
          </Button>
        </>
      }
    >
      <ErrorNote error={save.error || del.error} />
      <div className="grid grid-cols-2 gap-x-5">
        <Field label="项目名" required>
          <Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="例如 电机驱动板" autoFocus />
        </Field>
        <Field label="芯片型号">
          <Input value={f.mcu} onChange={(e) => set("mcu", e.target.value)} placeholder="STM32F407VG" />
        </Field>
      </div>
      <Field label="描述">
        <Textarea className="min-h-16" value={f.description} onChange={(e) => set("description", e.target.value)} placeholder="一句话说明这个项目" />
      </Field>
      <Field label="本地仓库路径" hint="后端所在机器（Windows 主机）上的路径，源码浏览和 agent 都在这里工作">
        <Input value={f.local_path} onChange={(e) => set("local_path", e.target.value)} placeholder="D:\work\demo-firmware" className="font-mono" />
      </Field>
      <div className="grid grid-cols-3 gap-x-5">
        <Field label="GitHub 仓库" hint="发布时推送到这里">
          <Input value={f.repo_url} onChange={(e) => set("repo_url", e.target.value)} placeholder="owner/repo" />
        </Field>
        <Field label="默认分支">
          <Input value={f.default_branch} onChange={(e) => set("default_branch", e.target.value)} />
        </Field>
        <Field label="截止日期">
          <Input type="date" value={f.due_date ?? ""} onChange={(e) => set("due_date", e.target.value || null)} />
        </Field>
      </div>

      <div className="mb-3 mt-2 border-t border-line pt-4 text-xs font-semibold text-muted">构建与上板（第二、三期使用，可以先空着）</div>
      <Field label="构建命令" hint="在仓库根目录执行，agent 改完代码后用它验证编译">
        <Input
          value={f.build_command}
          onChange={(e) => set("build_command", e.target.value)}
          placeholder="cmake --preset Debug && cmake --build --preset Debug"
          className="font-mono"
        />
      </Field>
      <div className="grid grid-cols-2 gap-x-5">
        <Field label="固件产物路径" hint="相对仓库根目录">
          <Input value={f.artifact_path} onChange={(e) => set("artifact_path", e.target.value)} placeholder="build/Debug/firmware.elf" className="font-mono" />
        </Field>
        <Field label="J-Link 设备名" hint="J-Link 里的芯片名，烧录用">
          <Input value={f.jlink_device} onChange={(e) => set("jlink_device", e.target.value)} placeholder="STM32F407VG" className="font-mono" />
        </Field>
      </div>
      <div className="mb-3 mt-2 border-t border-line pt-4 text-xs font-semibold text-muted">硬件与安全规则（上板测试用）</div>
      <div className="grid grid-cols-3 gap-x-5">
        <Field label="硬件后端" hint={f.hw_backend === "sim" ? "模拟目标板：内存取 ELF 初值" : "需要安装 SEGGER J-Link 软件"}>
          <Select value={f.hw_backend} onChange={(e) => set("hw_backend", e.target.value as ProjectInput["hw_backend"])}>
            <option value="sim">模拟（sim）</option>
            <option value="jlink">J-Link</option>
          </Select>
        </Field>
        <Field label="J-Link 序列号" hint="只接一个 J-Link 可留空">
          <Input value={f.jlink_serial} onChange={(e) => set("jlink_serial", e.target.value)} disabled={f.hw_backend !== "jlink"} />
        </Field>
        <Field label="SWD 速率 (kHz)">
          <Input type="number" value={f.jlink_speed} onChange={(e) => set("jlink_speed", Number(e.target.value) || 4000)} disabled={f.hw_backend !== "jlink"} />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-x-5">
        <Field label="agent 可写变量（白名单）" hint="通配符，一行一个；写结构体名表示其全部成员。不在名单里的一律拒绝">
          <Textarea className="min-h-20 font-mono text-[12px]" value={f.hw_writable} onChange={(e) => set("hw_writable", e.target.value)} placeholder={"g_stats\ng_test_*"} />
        </Field>
        <Field label="功率级变量（写入前需你确认）" hint="命中这些规则的写入会暂停，等你在页面上允许">
          <Textarea className="min-h-20 font-mono text-[12px]" value={f.hw_power_vars} onChange={(e) => set("hw_power_vars", e.target.value)} placeholder={"g_ctrl\n*controlword*\n*enable*"} />
        </Field>
      </div>
      <Field label="安全状态" hint="测试结束、出错或取消时按顺序写入，一行一个：变量 = 值">
        <Textarea className="min-h-16 font-mono text-[12px]" value={f.hw_safe_state} onChange={(e) => set("hw_safe_state", e.target.value)} placeholder={"g_ctrl.enable = 0"} />
      </Field>
      {f.hw_backend === "sim" && (
        <Field label="模拟覆盖" hint="只用于模拟后端：变量 = 表达式（可用 t 秒、rand()、gauss(μ,σ)、sin()），让变量随时间变化">
          <Textarea className="min-h-16 font-mono text-[12px]" value={f.hw_sim_overrides} onChange={(e) => set("hw_sim_overrides", e.target.value)} placeholder={"g_stats.isr_latency_us = 1.05 + 0.1*rand()"} />
        </Field>
      )}
      <div className="mb-3 mt-2 border-t border-line pt-4 text-xs font-semibold text-muted">发布设置</div>
      <Field label="版本号文件" hint="里面用 #define 定义版本号的头文件，发布时自动修改；留空则只按 tag 递增">
        <Input className="font-mono" value={f.version_file} onChange={(e) => set("version_file", e.target.value)} placeholder="src/version.h" />
      </Field>
      <div className="grid grid-cols-2 gap-x-5">
        <Field label="默认递增的宏" hint="发布时建议 +1 的宏">
          <Input className="font-mono" value={f.version_bump} onChange={(e) => set("version_bump", e.target.value)} placeholder="REVISION_VERSION" />
        </Field>
        <Field label="tag 模板" hint="用 {宏名} 占位，取十进制值">
          <Input className="font-mono" value={f.tag_template} onChange={(e) => set("tag_template", e.target.value)} placeholder="v{MAJOR_VERSION}.{MINOR_VERSION}.{REVISION_VERSION}.{BUILD_VERSION}" />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-x-5">
        <Field label="状态">
          <Select value={f.status} onChange={(e) => set("status", e.target.value as ProjectInput["status"])}>
            {Object.entries(PROJECT_STATUS).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="当前重点" hint="总览页大卡片显示这个项目，只能有一个">
          <label className="flex h-[38px] items-center gap-2 text-sm">
            <input type="checkbox" checked={f.focus} onChange={(e) => set("focus", e.target.checked)} className="accent-accent" />
            设为当前重点
          </label>
        </Field>
      </div>
    </Modal>
  );
}

function ProjectCard({ p, onEdit }: { p: Project; onEdit: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const focus = useMutation({
    mutationFn: () => api.updateProject(p.id, { focus: !p.focus }),
    onSuccess: () => qc.invalidateQueries(),
  });
  const open = Object.entries(p.req_counts)
    .filter(([s]) => !["released", "closed"].includes(s))
    .reduce((a, [, n]) => a + n, 0);

  return (
    <Card className={cx("flex flex-col p-5 transition hover:border-stone-300", p.status === "archived" && "opacity-60")}>
      <div className="flex items-start justify-between gap-3">
        <button onClick={onEdit} className="min-w-0 text-left">
          <div className="flex items-center gap-2">
            <span className={cx("h-2 w-2 shrink-0 rounded-full", PROJECT_STATUS[p.status].dot)} />
            <span className="truncate text-[17px] font-semibold hover:underline">{p.name}</span>
          </div>
          <div className="mt-1 truncate text-xs text-muted">{[p.mcu, p.description].filter(Boolean).join(" · ") || "没有描述"}</div>
        </button>
        <button
          title={p.focus ? "取消当前重点" : "设为当前重点"}
          onClick={() => focus.mutate()}
          className={cx("rounded-md p-1.5", p.focus ? "text-accent" : "text-stone-300 hover:text-stone-500")}
        >
          <Star size={17} fill={p.focus ? "currentColor" : "none"} />
        </button>
      </div>

      <div className="mt-4 flex items-center justify-between text-xs text-muted">
        <span>完成度</span>
        <span>{p.progress}%</span>
      </div>
      <div className="mt-1.5">
        <Progress value={p.progress} />
      </div>

      <div className="mt-4 flex flex-wrap gap-1.5">
        {(["implementing", "review", "testing", "ready", "failed"] as const)
          .filter((s) => p.req_counts[s] > 0)
          .map((s) => (
            <span key={s} className={cx("rounded-md px-1.5 py-0.5 text-[11px]", REQ_STATUS[s].chip)}>
              {REQ_STATUS[s].label} {p.req_counts[s]}
            </span>
          ))}
        <span className="rounded-md bg-stone-100 px-1.5 py-0.5 text-[11px] text-stone-600">未完成 {open}</span>
      </div>

      <div className="mt-4 space-y-1 font-mono text-[11px] text-muted">
        <div className="flex items-center gap-1.5 truncate" title={p.local_path}>
          {p.local_path && !p.path_ok && <AlertTriangle size={12} className="shrink-0 text-amber-500" />}
          {p.local_path || "未设置本地路径"}
        </div>
        {p.repo_url && (
          <div className="flex items-center gap-1.5 truncate">
            <GitBranch size={12} /> {p.repo_url} · {p.default_branch}
          </div>
        )}
      </div>

      <div className="mt-auto flex gap-2 pt-5">
        <Button size="sm" onClick={() => nav(`/requirements?project=${p.id}`)}>
          <ListChecks size={14} /> 需求
        </Button>
        <Button size="sm" disabled={!p.path_ok} onClick={() => nav(`/source?project=${p.id}`)}>
          <Code2 size={14} /> 源码
        </Button>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onEdit}>
          编辑
        </Button>
      </div>
    </Card>
  );
}

export default function Projects() {
  const [params, setParams] = useSearchParams();
  const { data: projects = [], isLoading } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const [editing, setEditing] = useState<Project | "new" | null>(null);

  // 支持 ?new=1 / ?open=<id> 直接打开表单
  useEffect(() => {
    if (params.get("new")) setEditing("new");
    const id = Number(params.get("open"));
    if (id) {
      const p = projects.find((x) => x.id === id);
      if (p) setEditing(p);
    }
  }, [params, projects]);

  const close = () => {
    setEditing(null);
    setParams({});
  };

  return (
    <div className="mx-auto max-w-[1280px] px-10 py-8">
      <PageHeader
        crumb="Workspace / Projects"
        title="项目"
        subtitle="每个项目对应一个本地 git 仓库。需求、构建、测试、发布都挂在项目下面。"
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus size={16} /> 新建项目
          </Button>
        }
      />
      {!isLoading && projects.length === 0 ? (
        <Card>
          <Empty
            icon={<FolderKanban size={40} />}
            title="还没有项目"
            hint="新建一个项目，填上本地仓库路径即可开始。"
            action={
              <Button variant="primary" onClick={() => setEditing("new")}>
                <Plus size={16} /> 新建项目
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3">
          {projects.map((p) => (
            <ProjectCard key={p.id} p={p} onEdit={() => setEditing(p)} />
          ))}
        </div>
      )}
      {editing && <ProjectForm key={editing === "new" ? "new" : editing.id} initial={editing === "new" ? null : editing} onClose={close} />}
    </div>
  );
}
