import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BookOpen,
  Bot,
  Database,
  FileBarChart,
  FileCode2,
  FlaskConical,
  FolderKanban,
  GitBranch,
  LayoutGrid,
  MonitorCog,
  ListChecks,
  Package,
  Hand,
  Search,
  SquareTerminal,
  Wrench,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useNavigate } from "react-router-dom";
import { relTime } from "../lib/format";
import { api, getToken, onAuthRequired, setToken } from "../api";
import { REQ_KIND } from "../lib/format";
import { Button, Input, Modal, cx } from "./ui";

type NavItem = { to: string; label: string; icon: ReactNode; badge?: number; tag?: string; alert?: number };

function useNav(): { group: string; items: NavItem[] }[] {
  const { data: ov } = useQuery({ queryKey: ["overview"], queryFn: api.overview });
  const { data: sys } = useQuery({ queryKey: ["system"], queryFn: api.systemStatus, refetchInterval: 5000 });
  // 构建必需的工具缺几个（侧栏「环境」上显示红点）
  const envMissing = sys ? ["git", "arm_gcc", "cmake", "ninja"].filter((k) => !sys.tools[k]).length : 0;
  return [
    {
      group: "工作空间",
      items: [
        { to: "/", label: "总览", icon: <LayoutGrid size={18} /> },
        { to: "/env", label: "环境", icon: <MonitorCog size={18} />, alert: envMissing || undefined },
        { to: "/projects", label: "项目", icon: <FolderKanban size={18} />, badge: ov?.project_count },
        { to: "/requirements", label: "需求与缺陷", icon: <ListChecks size={18} />, badge: ov?.open_req_count },
        { to: "/builds", label: "代码与构建", icon: <GitBranch size={18} /> },
        { to: "/tests", label: "测试验证", icon: <FlaskConical size={18} />, alert: ov?.pending_confirms },
        { to: "/releases", label: "版本发布", icon: <Package size={18} /> },
      ],
    },
    {
      group: "分析工具",
      items: [
        { to: "/source", label: "源码浏览", icon: <FileCode2 size={18} /> },
        { to: "/can", label: "CAN 分析", icon: <Activity size={18} /> },
        { to: "/terminal", label: "远程终端", icon: <SquareTerminal size={18} /> },
        { to: "/replay", label: "数据回放", icon: <Database size={18} /> },
        { to: "/analysis", label: "数据分析", icon: <FileBarChart size={18} /> },
      ],
    },
    {
      group: "资产",
      items: [
        { to: "/knowledge", label: "知识库", icon: <BookOpen size={18} /> },
        { to: "/toolbox", label: "工具箱", icon: <Wrench size={18} /> },
      ],
    },
    {
      group: "智能",
      items: [{ to: "/assistant", label: "AI 助手", icon: <Bot size={18} />, tag: "AI" }],
    },
  ];
}

function Logo() {
  return (
    <div className="flex items-center gap-3 px-6 pb-6 pt-6">
      <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden>
        <rect x="1" y="1" width="32" height="32" rx="8" fill="#e4572e" />
        <path d="M9 11 L13 23 L17 14 L21 23 L25 11" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <div>
        <div className="text-[17px] font-extrabold tracking-wide text-white">WORKBENCH</div>
        <div className="text-[11px] text-side-muted">嵌入式个人工作台</div>
      </div>
    </div>
  );
}

function EnvStatus() {
  const { data, isError } = useQuery({ queryKey: ["system"], queryFn: api.systemStatus, refetchInterval: 5000 });
  const online = !!data && !isError;
  return (
    <Link to="/env" title="打开环境页" className="mx-3 mb-3 mt-2 block rounded-lg bg-black/20 px-3 py-2.5 text-[12px] hover:bg-black/30">
      <div className="flex items-center justify-between">
        <span className="flex min-w-0 items-center gap-2 text-side-text" title={data?.host}>
          <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", online ? "bg-emerald-400" : "bg-red-400")} />
          <span className="truncate">后端{data ? ` · ${data.host.replace(/\.local$/, "")}` : ""}</span>
        </span>
        <span className={cx("ml-2 shrink-0", online ? "text-emerald-400" : "text-red-400")}>{online ? "在线" : "离线"}</span>
      </div>
      {data && (
        <div className="mt-1.5 flex items-center justify-between" title={data.agent.base_url ? `API：${data.agent.base_url}` : undefined}>
          <span className="flex min-w-0 items-center gap-2 text-side-text">
            <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", data.agent.mode === "mock" ? "bg-amber-400" : "bg-emerald-400")} />
            <span className="truncate">Agent · {data.agent.mode === "mock" ? "模拟" : data.agent.model}</span>
          </span>
          <span className={cx("ml-2 shrink-0", data.agent.busy_run_id ? "text-sky-400" : "text-side-muted")}>
            {data.agent.busy_run_id ? "工作中" : "空闲"}
          </span>
        </div>
      )}
      {data?.sync?.configured && (
        <div className="mt-1.5 flex items-center justify-between" title={data.sync.last_error || undefined}>
          <span className="flex items-center gap-2 text-side-muted">
            <span className={cx("h-1.5 w-1.5 rounded-full", data.sync.last_error ? "bg-red-400" : data.sync.enabled ? "bg-emerald-400" : "bg-stone-500")} />
            同步{data.sync.enabled ? "" : "（手动）"}
          </span>
          <span className={data.sync.last_error ? "text-red-400" : "text-side-muted"}>
            {data.sync.last_error ? "失败" : data.sync.last_at ? relTime(new Date(data.sync.last_at * 1000).toISOString()) : "未同步"}
          </span>
        </div>
      )}
      {(() => {
        const hw = data?.hardware ?? [];
        const busy = hw.find((h) => h.owner);
        const conn = hw.find((h) => h.connected);
        const label = !hw.length ? "未使用" : busy ? "测试中" : conn ? "已连接" : "未连接";
        const kind = (busy ?? conn ?? hw[0])?.kind;
        return (
          <div className="mt-1.5 flex items-center justify-between" title={busy?.owner}>
            <span className="flex items-center gap-2 text-side-muted">
              <span className={cx("h-1.5 w-1.5 rounded-full", busy ? "bg-sky-400" : conn ? "bg-emerald-400" : "bg-stone-500")} />
              硬件{kind ? ` · ${kind === "sim" ? "模拟" : "J-Link"}` : ""}
            </span>
            <span className={busy ? "text-sky-400" : "text-side-muted"}>{label}</span>
          </div>
        );
      })()}
    </Link>
  );
}

function Sidebar() {
  const nav = useNav();
  return (
    <aside className="scroll-dark flex h-full w-[248px] shrink-0 flex-col overflow-y-auto bg-side">
      <Logo />
      <nav className="flex-1 px-3">
        {nav.map((g) => (
          <div key={g.group} className="mb-4">
            <div className="mb-1.5 px-3 text-[11px] text-side-muted">{g.group}</div>
            {g.items.map((it) => (
              <NavLink
                key={it.to}
                to={it.to}
                end={it.to === "/"}
                className={({ isActive }) =>
                  cx(
                    "relative mb-0.5 flex h-10 items-center gap-3 rounded-lg px-3 text-[14px] transition",
                    isActive ? "bg-side-active font-semibold text-white" : "text-side-text hover:bg-side-hover hover:text-white",
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    {isActive && <span className="absolute -left-3 top-1.5 bottom-1.5 w-[3px] rounded-r bg-accent" />}
                    <span className={isActive ? "text-white" : "text-side-muted"}>{it.icon}</span>
                    <span className="flex-1">{it.label}</span>
                    {!!it.badge && (
                      <span className="min-w-6 rounded-full bg-white/10 px-1.5 py-0.5 text-center text-[11px] text-side-text">
                        {it.badge}
                      </span>
                    )}
                    {!!it.alert && (
                      <span className="flex items-center gap-0.5 rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-ink">
                        <Hand size={10} /> {it.alert}
                      </span>
                    )}
                    {it.tag && <span className="rounded-full bg-accent px-1.5 py-0.5 text-[10px] font-bold text-white">{it.tag}</span>}
                  </>
                )}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      <EnvStatus />
    </aside>
  );
}

/** 顶栏全局搜索：项目、需求按标题匹配 */
function GlobalSearch() {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const { data: projects = [] } = useQuery({ queryKey: ["projects"], queryFn: api.projects });
  const { data: reqs = [] } = useQuery({ queryKey: ["requirements", {}], queryFn: () => api.requirements() });

  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    const ps = projects
      .filter((p) => p.name.toLowerCase().includes(s) || p.mcu.toLowerCase().includes(s))
      .slice(0, 5)
      .map((p) => ({ key: `p${p.id}`, label: p.name, sub: "项目", go: () => nav(`/projects?open=${p.id}`) }));
    const rs = reqs
      .filter((r) => r.title.toLowerCase().includes(s) || `#${r.id}` === s)
      .slice(0, 8)
      .map((r) => ({
        key: `r${r.id}`,
        label: `#${r.id} ${r.title}`,
        sub: `${REQ_KIND[r.kind].label} · ${r.project_name}`,
        go: () => nav(`/requirements?open=${r.id}`),
      }));
    return [...ps, ...rs];
  }, [q, projects, reqs, nav]);

  return (
    <div className="relative w-[420px]">
      <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-stone-400" />
      <input
        ref={inputRef}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && hits[0]) {
            hits[0].go();
            setQ("");
            inputRef.current?.blur();
          }
        }}
        placeholder="搜索项目、需求或缺陷"
        className="h-10 w-full rounded-lg border border-line bg-white pl-10 pr-3 text-sm outline-none placeholder:text-stone-400 focus:border-accent"
      />
      {open && hits.length > 0 && (
        <div className="absolute left-0 right-0 top-11 z-30 overflow-hidden rounded-lg border border-line bg-white py-1 shadow-lg">
          {hits.map((h) => (
            <button
              key={h.key}
              onMouseDown={() => {
                h.go();
                setQ("");
              }}
              className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-stone-50"
            >
              <span className="truncate">{h.label}</span>
              <span className="ml-3 shrink-0 text-xs text-muted">{h.sub}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** 有测试 agent 在等人工确认时，顶栏常驻提醒 */
function PendingConfirms() {
  const { data = [] } = useQuery({ queryKey: ["confirms", "all"], queryFn: () => api.confirms(), refetchInterval: 3000 });
  if (!data.length) return null;
  const c = data[data.length - 1];
  return (
    <Link
      to={`/tests?req=${c.requirement_id}`}
      className="ml-auto flex animate-pulse items-center gap-2 rounded-lg bg-amber-400 px-4 py-2 text-sm font-semibold text-ink shadow hover:animate-none"
    >
      <Hand size={16} />
      {data.length} 个功率级操作等你确认：{c.target} = {c.value}
    </Link>
  );
}

/** 后端设置了 WB_TOKEN 时，第一次访问弹窗输入令牌 */
function TokenGate() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(getToken());
  useEffect(() => onAuthRequired(() => setOpen(true)), []);
  const save = () => {
    setToken(value.trim());
    setOpen(false);
    qc.invalidateQueries();
  };
  return (
    <Modal
      open={open}
      title="需要访问令牌"
      onClose={() => setOpen(false)}
      footer={
        <Button variant="primary" disabled={!value.trim()} onClick={save}>
          确定
        </Button>
      }
    >
      <p className="mb-3 text-sm text-muted">后端开启了访问令牌（WB_TOKEN）。输入后保存在这个浏览器里。</p>
      <Input type="password" autoFocus value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} />
    </Modal>
  );
}

export default function Layout() {
  return (
    <div className="flex h-full">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center border-b border-line bg-canvas/80 px-8 backdrop-blur">
          <GlobalSearch />
          <PendingConfirms />
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto">
          <Outlet />
        </main>
        <TokenGate />
      </div>
    </div>
  );
}
