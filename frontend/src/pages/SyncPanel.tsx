import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudOff, CloudUpload, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type SyncConflict } from "../api";
import { relTime } from "../lib/format";
import { Button, Card, ErrorNote, Input, Select, cx } from "../components/ui";

const KIND: Record<string, string> = { project: "项目", requirement: "需求", experiment: "实验" };

function show(v: unknown) {
  if (v === null || v === undefined || v === "") return "（空）";
  return typeof v === "string" ? v : JSON.stringify(v);
}

function Conflict({ c }: { c: SyncConflict }) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: (use: "server" | "local") => api.syncResolve(c.kind, c.id, use),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sync"] });
      qc.invalidateQueries({ queryKey: ["syncconf"] });
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["requirements"] });
    },
  });
  const keys = c.server_deleted ? [] : [...new Set([...Object.keys(c.local), ...Object.keys(c.server ?? {})])].filter((k) => JSON.stringify(c.local[k]) !== JSON.stringify(c.server?.[k]));
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
        <span className="rounded bg-white px-1.5 text-[11px] text-stone-600">{KIND[c.kind]}</span>
        <span className="font-medium">{c.title}</span>
        <span className="text-[11.5px] text-muted">本机和「{c.server_device || "另一台电脑"}」都改过</span>
        <span className="ml-auto flex gap-1.5">
          <Button size="sm" disabled={m.isPending} onClick={() => m.mutate("local")}>用本机的</Button>
          <Button size="sm" disabled={m.isPending} onClick={() => m.mutate("server")}>{c.server_deleted ? "按服务器删除" : "用服务器的"}</Button>
        </span>
      </div>
      {c.server_deleted ? (
        <div className="mt-1 text-[12px] text-amber-800">服务器上已经删除了这条{KIND[c.kind]}（本机改过，所以没自动删）。</div>
      ) : (
        <table className="mt-1.5 w-full text-[11.5px]">
          <thead className="text-left text-[10.5px] text-muted"><tr><th className="w-28 py-0.5 font-medium">字段</th><th className="font-medium">本机</th><th className="font-medium">服务器</th></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k} className="border-t border-amber-100 align-top">
                <td className="py-0.5 font-mono">{k}</td>
                <td className="max-w-[320px] whitespace-pre-wrap break-all pr-2">{show(c.local[k])}</td>
                <td className="max-w-[320px] whitespace-pre-wrap break-all">{show(c.server?.[k])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ErrorNote error={m.error} />
    </div>
  );
}

export default function SyncPanel() {
  const qc = useQueryClient();
  const { data: st } = useQuery({ queryKey: ["sync"], queryFn: api.sync, refetchInterval: (q) => (q.state.data?.running ? 1000 : 10000) });
  const { data: conflicts = [] } = useQuery({ queryKey: ["syncconf"], queryFn: api.syncConflicts, enabled: !!st?.conflicts });
  const [f, setF] = useState({ url: "", token: "", enabled: false, interval_s: 300 });
  useEffect(() => {
    if (st) setF((x) => ({ ...x, url: st.url, enabled: st.enabled, interval_s: st.interval_s }));
  }, [st?.url, st?.enabled, st?.interval_s]); // eslint-disable-line react-hooks/exhaustive-deps
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["sync"] });
    qc.invalidateQueries({ queryKey: ["syncconf"] });
    qc.invalidateQueries({ queryKey: ["system"] });
  };
  const save = useMutation({
    mutationFn: () => api.syncConfig({ url: f.url, enabled: f.enabled, interval_s: f.interval_s, ...(f.token ? { token: f.token } : {}) }),
    onSuccess: () => {
      setF((x) => ({ ...x, token: "" }));
      refresh();
    },
  });
  const test = useMutation({ mutationFn: api.syncTest });
  const run = useMutation({
    mutationFn: api.syncRun,
    onSuccess: () => {
      refresh();
      qc.invalidateQueries({ queryKey: ["projects"] });
      qc.invalidateQueries({ queryKey: ["requirements"] });
      qc.invalidateQueries({ queryKey: ["experiments"] });
    },
  });
  if (!st) return null;
  const pending = st.pending.project + st.pending.requirement + st.pending.experiment + st.pending_deletes;
  const configured = st.url && st.token_set;

  return (
    <Card className="overflow-hidden">
      <div className="flex items-baseline gap-3 border-b border-line bg-stone-50/60 px-5 py-2.5">
        <span className="text-[14px] font-semibold">数据同步</span>
        <span className="text-[11.5px] text-muted">项目设置、需求、实验记录同步到你的服务器；代码、diff、构建和测试记录不上传，仓库路径等本机设置也不同步</span>
      </div>
      <div className="space-y-3 px-5 py-4">
        <div className="grid gap-2 lg:grid-cols-[1.3fr_1.2fr_auto]">
          <label className="text-[11.5px] text-muted">同步服务地址<Input className="h-9 font-mono text-[12px]" placeholder="https://wb.example.com" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} /></label>
          <label className="text-[11.5px] text-muted">这台电脑的令牌<Input className="h-9 font-mono text-[12px]" type="password" autoComplete="off" placeholder={st.token_set ? `已设置（…${st.token_tail}），不改就留空` : "wbs_…（找维护者要，每台电脑一个）"} value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} /></label>
          <div className="flex items-end"><Button size="sm" className="h-9" variant="primary" disabled={save.isPending} onClick={() => save.mutate()}>保存</Button></div>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[12px]">
          <label className="flex items-center gap-1.5"><input type="checkbox" className="accent-accent" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />自动同步</label>
          <div className="w-32"><Select className="h-8 py-0 text-[12px]" value={f.interval_s} onChange={(e) => setF({ ...f, interval_s: Number(e.target.value) })}>{[60, 300, 900, 3600].map((v) => <option key={v} value={v}>每 {v < 3600 ? `${v / 60} 分钟` : "小时"}</option>)}</Select></div>
          <span className="text-[11px] text-muted">（改完点「保存」生效）</span>
          <span className="ml-auto flex gap-2">
            <Button size="sm" disabled={!configured || test.isPending} onClick={() => test.mutate()}>测试连接</Button>
            <Button size="sm" variant="primary" disabled={!configured || run.isPending || st.running} onClick={() => run.mutate()}>
              {run.isPending || st.running ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} 立即同步
            </Button>
          </span>
        </div>
        {test.data && <div className={cx("text-[12px]", test.data.ok ? "text-emerald-700" : "text-red-600")}>{test.data.ok ? `连接正常：服务器上这台电脑叫「${test.data.device}」` : test.data.message}</div>}
        <ErrorNote error={save.error || run.error} />

        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg bg-stone-50 px-3 py-2 text-[12px]">
          {!configured ? (
            <span className="flex items-center gap-1.5 text-muted"><CloudOff size={14} /> 还没配置：填好地址和令牌后点「保存」，再「立即同步」</span>
          ) : (
            <>
              <span className="flex items-center gap-1.5"><CloudUpload size={14} className="text-muted" />上次同步：{st.last_at ? relTime(new Date(st.last_at * 1000).toISOString()) : "还没同步过"}</span>
              {st.last_result && !st.last_error && <span className="text-muted">拉取 {st.last_result.pulled} · 推送 {st.last_result.pushed} · 删除 {st.last_result.deleted}{st.last_result.skipped ? ` · 跳过 ${st.last_result.skipped}` : ""}</span>}
              <span className={pending ? "text-sky-700" : "text-muted"}>待上传 {pending}</span>
              {st.conflicts > 0 && <span className="font-medium text-amber-700">冲突 {st.conflicts}</span>}
              {st.last_error && <span className="text-red-600">{st.last_error}</span>}
            </>
          )}
        </div>
        {conflicts.length > 0 && (
          <div className="space-y-2">
            <div className="text-[12.5px] font-medium">冲突（两台电脑改了同一条，选保留哪个；被覆盖的版本服务器上仍有历史记录）</div>
            {conflicts.map((c) => <Conflict key={`${c.kind}-${c.id}`} c={c} />)}
          </div>
        )}
        <div className="text-[11px] leading-relaxed text-muted">
          新电脑第一次同步后，项目会从服务器下来，但「仓库路径」是空的：到「项目」里改成这台电脑上的路径（每台电脑各自的仓库路径、J-Link 序列号、硬件后端不会互相覆盖）。令牌只存在这台电脑的 data/settings.json 里。
        </div>
      </div>
    </Card>
  );
}
