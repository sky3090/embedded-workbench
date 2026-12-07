import { useQuery } from "@tanstack/react-query";
import { Activity, Cpu, FlaskConical } from "lucide-react";
import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import Experiments from "../analysis/Experiments";
import Memory from "../analysis/Memory";
import Watch from "../analysis/Watch";
import { Empty, Select, cx } from "../components/ui";

const TABS = [
  { key: "watch", label: "变量监视", icon: <Activity size={15} /> },
  { key: "exp", label: "实验记录", icon: <FlaskConical size={15} /> },
  { key: "mem", label: "内存布局", icon: <Cpu size={15} /> },
] as const;

export default function Analysis() {
  const [params, setParams] = useSearchParams();
  const tab = params.get("tab") ?? "watch";
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const saved = Number(localStorage.getItem("wb.analysis.pid") || 0);
  const pid = Number(params.get("p") || 0) || (projects.some((p) => p.id === saved) ? saved : projects.find((p) => p.focus)?.id ?? projects[0]?.id);
  const project = projects.find((p) => p.id === pid);
  useEffect(() => {
    if (pid) localStorage.setItem("wb.analysis.pid", String(pid));
  }, [pid]);
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    n.set(k, v);
    setParams(n, { replace: true });
  };

  return (
    <div className="mx-auto max-w-[1400px] px-8 py-6">
      <div className="mb-5 flex flex-wrap items-end gap-4">
        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-accent">Analysis / Data</div>
          <h1 className="text-[26px] font-bold leading-tight tracking-tight">数据分析</h1>
        </div>
        <div className="ml-6 flex gap-1 rounded-xl border border-line bg-white p-1">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => set("tab", t.key)}
              className={cx("flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px]", tab === t.key ? "bg-accent-soft font-semibold text-accent" : "text-muted hover:text-ink")}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
        <label className="ml-auto w-64 text-[11.5px] text-muted">
          项目
          <Select className="h-9 py-1 text-[13px]" value={pid ?? ""} onChange={(e) => set("p", e.target.value)}>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.hw_backend === "jlink" ? "J-Link" : "模拟"}）</option>)}
          </Select>
        </label>
      </div>
      {!project ? (
        <Empty title="还没有项目" hint="先在「项目」里创建一个，填好仓库路径和固件产物路径。" />
      ) : tab === "exp" ? (
        <Experiments key={project.id} project={project} />
      ) : tab === "mem" ? (
        <Memory key={project.id} project={project} />
      ) : (
        <Watch key={project.id} project={project} />
      )}
    </div>
  );
}
