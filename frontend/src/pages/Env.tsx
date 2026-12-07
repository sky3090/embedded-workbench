import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CircleDashed, FolderSearch, Loader2, RefreshCw, Search, XCircle } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, type EnvCheck, type EnvProject, type EnvStatus, type EnvTest } from "../api";
import { Button, Card, ErrorNote, Input, PageHeader, cx } from "../components/ui";
import SyncPanel from "./SyncPanel";

const GROUPS: [EnvCheck["group"], string, string][] = [
  ["build", "构建工具", "编译固件、agent 改代码、提交和发布要用"],
  ["hw", "硬件", "接 J-Link 和板子之后才需要；不接板子也能编译和看代码"],
  ["ai", "AI", "AI 助手、实现 agent、测试 agent"],
  ["base", "工作台", "工作台自己的运行环境和数据"],
];

function StatusIcon({ s, required }: { s: EnvStatus; required?: boolean }) {
  if (s === "ok") return <CheckCircle2 size={17} className="shrink-0 text-emerald-600" />;
  if (s === "found") return <CircleDashed size={17} className="shrink-0 text-sky-600" />;
  if (s === "warn" || (s === "missing" && !required)) return <AlertTriangle size={17} className="shrink-0 text-amber-500" />;
  return <XCircle size={17} className="shrink-0 text-red-500" />;
}

const statusText = (c: EnvCheck) =>
  c.status === "ok" ? "正常" : c.status === "found" ? "找到了，选一个用" : c.status === "warn" ? "需要注意" : c.required ? "缺少" : "没有（可选）";

function TestButton({ label, run }: { label: string; run: () => Promise<EnvTest> }) {
  const m = useMutation({ mutationFn: run });
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={m.isPending} onClick={() => m.mutate()}>
        {m.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
        {label}
      </Button>
      {m.data && <span className={cx("text-[12px]", m.data.ok ? "text-emerald-700" : "text-red-600")}>{m.data.message}</span>}
      {m.data?.probes?.map((p) => <span key={p.serial} className="rounded bg-stone-100 px-1.5 font-mono text-[11px]">{p.product} #{p.serial}</span>)}
      {m.error && <span className="text-[12px] text-red-600">{(m.error as Error).message}</span>}
    </span>
  );
}

function ToolRow({ c }: { c: EnvCheck }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [path, setPath] = useState("");
  const set = useMutation({
    mutationFn: (p: string) => api.envSetTool(c.key, p),
    onSuccess: () => {
      setEditing(false);
      qc.invalidateQueries({ queryKey: ["env"] });
      qc.invalidateQueries({ queryKey: ["system"] });
    },
  });
  const settable = !["python", "data", "git_identity", "claude_cli", "serial", "ai"].includes(c.key);
  return (
    <div className="border-t border-line px-5 py-3.5 first:border-t-0">
      <div className="flex items-start gap-3">
        <StatusIcon s={c.status} required={c.required} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[14px] font-medium">{c.name}</span>
            {c.required && <span className="rounded bg-stone-100 px-1.5 text-[10.5px] text-stone-600">必需</span>}
            <span className={cx("text-[12px]", c.status === "ok" ? "text-emerald-700" : c.status === "found" ? "text-sky-700" : c.status === "missing" && c.required ? "text-red-600" : "text-amber-700")}>{statusText(c)}</span>
            {c.why && <span className="text-[11.5px] text-muted">· {c.why}</span>}
          </div>
          {(c.path || c.version) && (
            <div className="mt-0.5 break-all font-mono text-[11.5px] text-stone-600">
              {c.version && <span className="text-ink">{c.version}</span>}
              {c.path && <span className="ml-2">{c.path}</span>}
              {c.source && <span className="ml-2 font-sans text-[11px] text-muted">（{c.source}）</span>}
            </div>
          )}
          {c.chosen_missing && <div className="mt-0.5 text-[12px] text-red-600">之前指定的路径已经不存在了，重新选一个</div>}
          {c.hint && <div className="mt-0.5 text-[12px] text-amber-800">{c.hint}</div>}
          {c.status === "missing" && settable && !c.candidates?.length && (
            <div className="mt-0.5 text-[12px] text-muted">常见目录和项目构建缓存里都没找到 {c.file}。点右上角「全盘搜索」，或者手动指定它所在的位置。</div>
          )}

          {!!c.candidates?.length && (
            <div className="mt-2 space-y-1">
              <div className="text-[11.5px] text-muted">{c.path ? "其他找到的版本：" : "找到这些，点「使用」："}</div>
              {c.candidates.map((x) => (
                <div key={x.path} className="flex items-center gap-2 rounded-md bg-stone-50 px-2.5 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="break-all font-mono text-[11.5px]">{x.path}</div>
                    <div className="text-[11px] text-muted">{x.version || "（读不到版本）"} · {x.source}</div>
                  </div>
                  <Button size="sm" disabled={set.isPending} onClick={() => set.mutate(x.path)}>使用</Button>
                </div>
              ))}
            </div>
          )}

          {c.key === "jlink_lib" && c.path && (
            <div className="mt-2"><TestButton label="检测插着的 J-Link" run={api.envTestJlink} /></div>
          )}

          {editing && (
            <div className="mt-2 flex gap-2">
              <Input
                autoFocus
                className="h-9 font-mono text-[12px]"
                placeholder={`${c.file} 的完整路径，或它所在的文件夹（如 D:\\tools\\arm-gnu-toolchain\\bin）`}
                value={path}
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && path.trim() && set.mutate(path)}
              />
              <Button size="sm" variant="primary" disabled={!path.trim() || set.isPending} onClick={() => set.mutate(path)}>保存</Button>
              <Button size="sm" onClick={() => setEditing(false)}>取消</Button>
            </div>
          )}
          {set.error && <div className="mt-1 text-[12px] text-red-600">{(set.error as Error).message}</div>}
        </div>
        {settable && !editing && (
          <div className="flex shrink-0 gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => { setPath(c.chosen ? c.path ?? "" : ""); setEditing(true); }}>指定路径</Button>
            {c.chosen && <Button size="sm" variant="ghost" onClick={() => set.mutate("")}>改回自动</Button>}
          </div>
        )}
      </div>
    </div>
  );
}

function AiCard({ c }: { c: EnvCheck }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ base_url: c.base_url ?? "", api_key: "", model: c.model ?? "" });
  useEffect(() => setF((x) => ({ ...x, base_url: c.base_url ?? "", model: c.model ?? "" })), [c.base_url, c.model]);
  const save = useMutation({
    mutationFn: () => api.envSetAi({ base_url: f.base_url, model: f.model, ...(f.api_key ? { api_key: f.api_key } : {}) }),
    onSuccess: () => {
      setF((x) => ({ ...x, api_key: "" }));
      qc.invalidateQueries({ queryKey: ["env"] });
      qc.invalidateQueries({ queryKey: ["system"] });
    },
  });
  return (
    <div className="border-t border-line px-5 py-3.5">
      <div className="flex items-start gap-3">
        <StatusIcon s={c.status} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[14px] font-medium">{c.name}</span>
            <span className="text-[11.5px] text-muted">· {c.why}</span>
            {c.mode === "mock" && <span className="text-[12px] text-amber-700">当前是模拟模式（WB_AGENT_MODE=mock），不会真正调用模型</span>}
          </div>
          <div className="mt-2 grid gap-2 lg:grid-cols-[1.4fr_1fr_0.8fr_auto]">
            <label className="text-[11.5px] text-muted">中转地址<Input className="h-9 font-mono text-[12px]" placeholder="https://api.example.com" value={f.base_url} onChange={(e) => setF({ ...f, base_url: e.target.value })} /></label>
            <label className="text-[11.5px] text-muted">API Key<Input className="h-9 font-mono text-[12px]" type="password" autoComplete="off" placeholder={c.api_key_set ? `已设置（…${c.api_key_tail}），不改就留空` : "sk-…"} value={f.api_key} onChange={(e) => setF({ ...f, api_key: e.target.value })} /></label>
            <label className="text-[11.5px] text-muted">模型<Input className="h-9 font-mono text-[12px]" value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} /></label>
            <div className="flex items-end"><Button size="sm" className="h-9" variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>保存</Button></div>
          </div>
          <ErrorNote error={save.error} />
          <div className="mt-2"><TestButton label="测试连接" run={api.envTestAi} /></div>
          <div className="mt-1 text-[11px] text-muted">保存在这台电脑的工作台数据目录（settings.json），优先于 workbench.env；Key 不会显示出来，也不会同步到别处。</div>
        </div>
      </div>
    </div>
  );
}

function ProjectRow({ p }: { p: EnvProject }) {
  return (
    <div className="border-t border-line px-5 py-3.5 first:border-t-0">
      <div className="flex items-center gap-3">
        <StatusIcon s={p.status} required />
        <span className="text-[14px] font-medium">{p.name}</span>
        <span className="text-[11.5px] text-muted">硬件后端：{p.hw_backend === "jlink" ? "J-Link" : "模拟"}</span>
        <Link to="/projects" className="ml-auto text-[12px] text-accent hover:underline">项目设置</Link>
      </div>
      <div className="ml-[29px] mt-1.5 space-y-1">
        {p.items.map((i) => (
          <div key={i.name} className="flex items-start gap-2 text-[12px]">
            <span className="mt-0.5"><StatusIcon s={i.status} required={i.status === "missing"} /></span>
            <span className="w-16 shrink-0 text-muted">{i.name}</span>
            <span className="min-w-0 break-all font-mono text-[11.5px]">{i.detail}</span>
          </div>
        ))}
        {p.items.some((i) => i.name === "Git 远程" && i.status === "ok") && (
          <div className="pt-1"><TestButton label="测试能否连上远程仓库" run={() => api.envTestRemote(p.id)} /></div>
        )}
      </div>
    </div>
  );
}

function Section({ title, hint, children, right }: { title: string; hint: string; children: ReactNode; right?: ReactNode }) {
  return (
    <Card className="overflow-hidden">
      <div className="flex items-baseline gap-3 border-b border-line bg-stone-50/60 px-5 py-2.5">
        <span className="text-[14px] font-semibold">{title}</span>
        <span className="text-[11.5px] text-muted">{hint}</span>
        {right && <span className="ml-auto">{right}</span>}
      </div>
      {children}
    </Card>
  );
}

export default function Env() {
  const qc = useQueryClient();
  const { data, error, isFetching } = useQuery({ queryKey: ["env"], queryFn: api.env });
  const scanning = data?.scan.state === "running";
  const { data: scan } = useQuery({ queryKey: ["envscan"], queryFn: api.envScanStatus, refetchInterval: (q) => (q.state.data?.state === "running" ? 700 : false), enabled: true });
  const startScan = useMutation({ mutationFn: api.envScan, onSuccess: (s) => qc.setQueryData(["envscan"], s) });
  const scanRunning = scan?.state === "running" || scanning;
  useEffect(() => {
    // 搜索结束后刷新检测结果（新找到的会出现在候选里）
    if (scan && scan.state !== "running" && scan.state !== "idle") qc.invalidateQueries({ queryKey: ["env"] });
  }, [scan?.state, qc, scan]);

  return (
    <div className="mx-auto max-w-[1100px] px-10 py-8">
      <PageHeader
        crumb="Workspace / Environment"
        title="环境"
        subtitle={data ? `${data.host} · ${data.os} ${data.machine}${data.frozen ? " · 免安装版" : ""}` : "检测这台电脑上工作台要用的工具"}
        actions={
          <>
            <Button disabled={scanRunning || startScan.isPending} onClick={() => startScan.mutate()} title="在各个磁盘上找编译器、CMake、Ninja、J-Link 驱动等（最多 1 分钟）">
              {scanRunning ? <Loader2 size={14} className="animate-spin" /> : <FolderSearch size={14} />} 全盘搜索
            </Button>
            <Button disabled={isFetching} onClick={() => qc.invalidateQueries({ queryKey: ["env"] })}>
              <RefreshCw size={14} className={cx(isFetching && "animate-spin")} /> 重新检测
            </Button>
          </>
        }
      />
      <ErrorNote error={error} />
      {scan && scan.state !== "idle" && (
        <div className="mb-4 flex items-center gap-2 rounded-lg bg-stone-100 px-3 py-2 text-[12px] text-stone-700">
          <Search size={13} />
          {scan.state === "running" ? (
            <span className="min-w-0 truncate">搜索中 {scan.elapsed}s · 已看 {scan.dirs} 个文件夹 · <span className="font-mono">{scan.current}</span></span>
          ) : (
            <span>
              {scan.state === "timeout" ? "搜索到时间上限，已停止" : "搜索完成"}（{scan.elapsed}s，{scan.dirs} 个文件夹）：
              {Object.keys(scan.found).length ? Object.entries(scan.found).map(([k, n]) => `${data?.checks.find((c) => c.key === k)?.name ?? k} ${n} 处`).join("、") : "没有新发现"}
              。新找到的已经加到下面的候选里。
            </span>
          )}
        </div>
      )}
      {!data ? (
        <div className="flex items-center gap-2 text-sm text-muted"><Loader2 size={16} className="animate-spin" /> 检测中…</div>
      ) : (
        <div className="space-y-5">
          <div className={cx("flex items-start gap-3 rounded-xl border px-5 py-4", data.ready ? "border-emerald-200 bg-emerald-50" : "border-red-200 bg-red-50")}>
            {data.ready ? <CheckCircle2 size={20} className="mt-0.5 text-emerald-600" /> : <XCircle size={20} className="mt-0.5 text-red-500" />}
            <div className="text-[13px]">
              <div className="font-semibold">{data.ready ? "必需的都齐了，可以编译和跑 agent" : `还缺：${data.blocking.join("、")}`}</div>
              <div className="mt-0.5 text-[12px] text-stone-600">
                {data.ready
                  ? "接上 J-Link 和板子后，看下面「硬件」一栏；项目仓库的检查在最下面。"
                  : "下面每一项会先在常见安装目录和项目的构建缓存（CMakeCache.txt）里找；找到了点「使用」，找不到就点「全盘搜索」或手动指定路径。这里只检测和指定，不会安装任何东西。"}
              </div>
            </div>
          </div>

          {GROUPS.map(([g, title, hint]) => {
            const items = data.checks.filter((c) => c.group === g);
            if (!items.length) return null;
            return (
              <Section key={g} title={title} hint={hint}>
                {items.map((c) => (c.key === "ai" ? <AiCard key={c.key} c={c} /> : <ToolRow key={c.key} c={c} />))}
              </Section>
            );
          })}

          <SyncPanel />

          <Section title="项目" hint="每个项目在这台电脑上的仓库路径、远程仓库、构建命令和固件产物">
            {data.projects.length === 0 ? (
              <div className="px-5 py-4 text-[12.5px] text-muted">还没有项目：到「项目」里新建，仓库路径填这台电脑上的路径。</div>
            ) : (
              data.projects.map((p) => <ProjectRow key={p.id} p={p} />)
            )}
          </Section>

          {data.extra_path.length > 0 && (
            <div className="text-[11.5px] text-muted">
              构建、agent 和 git 会优先用这些目录里的工具：<span className="font-mono">{data.extra_path.join("  ·  ")}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
