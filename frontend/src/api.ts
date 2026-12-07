// 后端接口类型与请求封装

export type ProjectStatus = "active" | "paused" | "archived";
export type ReqKind = "feature" | "bug";
export type ReqStatus =
  | "pending"
  | "implementing"
  | "review"
  | "testing"
  | "ready"
  | "released"
  | "failed"
  | "closed";
export type Priority = "P0" | "P1" | "P2" | "P3";

export interface ProjectInput {
  name: string;
  description: string;
  local_path: string;
  repo_url: string;
  default_branch: string;
  mcu: string;
  jlink_device: string;
  build_command: string;
  artifact_path: string;
  status: ProjectStatus;
  focus: boolean;
  due_date: string | null;
  hw_backend: "sim" | "jlink";
  jlink_serial: string;
  jlink_speed: number;
  hw_writable: string;
  hw_power_vars: string;
  hw_safe_state: string;
  hw_sim_overrides: string;
  version_file: string;
  version_bump: string;
  tag_template: string;
  term_macros: string;
  mem_regions: string;
  mem_hot_rules: string;
  exp_switches: string;
}

export interface Project extends ProjectInput {
  id: number;
  created_at: string;
  updated_at: string;
  req_counts: Record<ReqStatus, number>;
  progress: number;
  path_ok: boolean;
}

export interface RequirementInput {
  project_id: number;
  kind: ReqKind;
  title: string;
  description: string;
  acceptance: string;
  priority: Priority;
}

export interface Requirement extends RequirementInput {
  id: number;
  status: ReqStatus;
  branch: string;
  base_commit: string;
  head_commit: string;
  created_at: string;
  updated_at: string;
  project_name: string;
}

export interface Overview {
  project_count: number;
  active_project_count: number;
  req_by_status: Record<ReqStatus, number>;
  open_req_count: number;
  open_bug_count: number;
  awaiting_me: number;
  focus_project: Project | null;
  recent_requirements: Requirement[];
  agent_running: number;
  pending_confirms: number;
  recent_reports: { id: number; requirement_id: number; title: string; verdict: string; hw_backend: string; created_at: string }[];
  recent_releases: { id: number; tag: string; status: string; url: string; pushed: boolean; project_id: number; created_at: string }[];
  recent_builds: { id: number; status: string; requirement_id: number | null; title: string; created_at: string; warnings: number; memory: MemRegion[] }[];
}

export interface HwConfirm {
  id: number;
  run_id: number;
  requirement_id: number;
  project_id: number;
  action: string;
  target: string;
  value: string;
  reason: string;
  status: "pending" | "approved" | "rejected" | "expired";
  note: string;
  created_at: string;
  decided_at: string | null;
  title: string;
}

export interface ReportItem {
  criterion: string;
  result: "pass" | "fail" | "unknown";
  evidence: string;
}

export interface TestReport {
  id: number;
  run_id: number;
  requirement_id: number;
  verdict: "pass" | "fail" | "inconclusive";
  summary: string;
  items: ReportItem[];
  commit: string;
  hw_backend: string;
  firmware: string;
  created_at: string;
}

export interface HwStatus {
  kind: string;
  connected: boolean;
  owner: string;
  elf: string;
  image?: string;
  device?: string;
  writable: string[];
  power: string[];
  safe_state: string[];
}

export interface Release {
  id: number;
  project_id: number;
  tag: string;
  title: string;
  notes: string;
  requirement_ids: number[];
  requirements: { id: number; title: string; kind: string }[];
  version_changes: Record<string, number>;
  status: "queued" | "running" | "succeeded" | "failed";
  phase: string;
  base_commit: string;
  commit: string;
  pushed: boolean;
  url: string;
  archive_dir: string;
  error: string;
  created_at: string;
  finished_at: string | null;
}

export interface ReleaseDraft {
  base: string;
  branch: string;
  requirements: { id: number; title: string; kind: string; branch: string; head: string; commits: string[]; conflicts: string[] | null; verdict: string | null; report_source: string | null }[];
  version: {
    file: string;
    error?: string;
    macros: { name: string; value: number; literal: string; editable: boolean }[];
    suggested: Record<string, number>;
    tag: string;
    template: string;
    existing_tags: string[];
  };
  notes: string;
  remote: string;
  repo_url: string;
  remote_note: string;
  unpushed: string[];
  gh_ready: boolean;
  gh_message: string;
  artifact: string;
  problems: string[];
}

export interface ChatSession {
  id: number;
  project_id: number | null;
  title: string;
  status: "idle" | "running" | "error";
  error: string;
  cost_usd: number;
  created_at: string;
  updated_at: string;
  running: boolean;
}

export interface CanFrame {
  seq: number;
  t: number;
  id: number;
  ext: boolean;
  fd: boolean;
  brs: boolean;
  len: number;
  data: string;
  dir: "rx" | "tx";
  err: boolean;
  dec: { kind: string; node: number | null; text: string };
}

export interface CanNode {
  node: number;
  nmt?: number;
  last_hb?: number;
  statusword?: number;
  cia402?: string;
  mode?: number;
  error_register?: number;
  emcy: { t: number; code: number; class: string; reg: number; data: string }[];
}

export interface CanStatus {
  open: boolean;
  sim: boolean;
  config: Record<string, unknown> & { interface: string; bitrate: number; fd: boolean; data_bitrate: number };
  eds: string;
  uptime: number;
  rx: number;
  tx: number;
  errors: number;
  fps: number;
  load: number;
  recording: string;
  periodic: { id: string; can_id: number; data: string; period_ms: number }[];
  nodes: CanNode[];
}

export interface ReplaySummary {
  fid: string;
  name: string;
  path: string;
  eds: string;
  frames: number;
  duration: number;
  truncated: boolean;
  fd_frames: number;
  tx_frames: number;
  ids: { id: number; dir: string; count: number; first: number; last: number; period_ms: number | null; jitter_ms: number | null; min_ms: number | null; max_ms: number | null; kind: string; node: number | null }[];
  timeline: { t: number[]; load: number[]; fps: number[] };
  risky: string[];
}

export interface PlayState {
  running: boolean;
  paused?: boolean;
  fid?: string;
  name?: string;
  speed?: number;
  total?: number;
  sent?: number;
  t?: number;
  t0?: number;
  t1?: number;
  loops?: number;
  error?: string;
}

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export interface AgentRun {
  id: number;
  requirement_id: number;
  project_id: number;
  kind: string;
  status: RunStatus;
  feedback: string;
  phase: string;
  model: string;
  summary: string;
  error: string;
  cost_usd: number;
  num_turns: number;
  commit: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface MemRegion {
  region: string;
  used: number;
  size: number;
  percent: number;
}

export interface Build {
  id: number;
  project_id: number;
  requirement_id: number | null;
  run_id: number | null;
  kind: "baseline" | "agent" | "final";
  commit: string;
  command: string;
  status: "running" | "passed" | "failed";
  exit_code: number | null;
  duration_s: number;
  warnings: number;
  errors: number;
  changed_warnings: number;
  memory: MemRegion[];
  created_at: string;
}

export interface RunEvent {
  seq: number;
  ts: string;
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, string>;
  is_error?: boolean;
  [k: string]: unknown;
}

export interface DiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface SystemStatus {
  backend: string;
  host: string;
  os: string;
  tools: Record<string, boolean>;
  agent: { mode: string; model: string; base_url: string; api_key_set: boolean; busy_run_id: number | null };
  token_required: boolean;
  hardware: { project_id: number; kind: string; connected: boolean; owner: string }[];
  version?: string;
  frozen?: boolean;
  sync?: { configured: boolean; enabled: boolean; last_at: number | null; last_error: string };
}

export interface TreeEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number | null;
}

export interface FileContent {
  path: string;
  size: number;
  too_large: boolean;
  binary: boolean;
  encoding: string;
  eol?: string;
  content: string;
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

export interface GitInfo {
  is_repo: boolean;
  error?: string;
  branch?: string;
  dirty_files?: number;
  commits?: { hash: string; author: string; date: string; subject: string }[];
}


// ---------------------------------------------------------------- 远程终端
export interface TermPort {
  device: string;
  desc: string;
  hwid: string;
  vid: number | null;
  pid: number | null;
  manufacturer: string;
  serial: string;
  busy: boolean;
}
export interface TermConfig {
  kind: "sim" | "serial" | "rtt" | "tcp";
  name: string;
  port: string;
  baud: number;
  bytesize: number;
  parity: string;
  stopbits: number;
  rtscts: boolean;
  xonxoff: boolean;
  dtr: boolean;
  rts: boolean;
  project_id: number;
  rtt_channel: number;
  host: string;
  tcp_port: number;
  encoding: string;
  record: boolean;
  reconnect: boolean;
}
export interface TermSession {
  id: string;
  title: string;
  desc: string;
  kind: TermConfig["kind"];
  state: "connecting" | "open" | "reconnecting" | "closed" | "error";
  error: string;
  seq: number;
  rx_bytes: number;
  tx_bytes: number;
  rx_rate: number;
  ctl: { dtr: boolean; rts: boolean };
  created: number;
  log: string;
  cfg: TermConfig;
}
export interface TermChunk {
  seq: number;
  t: number;
  dir: "rx" | "tx" | "sys";
  b64: string;
}
export interface TermSendBody {
  text?: string;
  hex?: boolean;
  eol?: string;
  escapes?: boolean;
  encoding?: string;
  char_delay_ms?: number;
}

// 访问令牌：后端设置了 WB_TOKEN 时需要。存在 localStorage，401 时由 TokenGate 弹窗让你输入
const TOKEN_KEY = "wb_token";
export const getToken = () => localStorage.getItem(TOKEN_KEY) ?? "";
export const setToken = (t: string) => localStorage.setItem(TOKEN_KEY, t);
export class AuthError extends Error {}
/** 下载链接（<a href> 不能带请求头）：设置了令牌时拼到查询参数里 */
export const dlUrl = (url: string) => {
  const t = getToken();
  return t ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(t)}` : url;
};
/** 带 HTTP 状态码的错误：409 表示需要用户确认（CAN 风险操作等） */
// ---------------------------------------------------------------- 数据分析

export interface WatchLeaf { path: string; type: string; addr: string; enum?: Record<string, string> | null }
export interface WatchStatus {
  project_id: number;
  state: "running" | "error" | "stopped";
  error: string;
  interval_ms: number;
  vars: string[];
  leaves: WatchLeaf[];
  jscope: { channel: number; format: string; frame: number; names: string[]; resync: number } | null;
  streams: Record<string, { names: string[]; seq: number }>;
  rounds: number;
  rate_hz: number;
  read_ms: number;
  elapsed_s: number;
  started_at: string;
  recording: string[];
  var_errors: Record<string, string>;
}
export interface WatchStreamData { key: string; names: string[]; seq: number; gap: boolean; t: number[]; cols: (number | null)[][] }
export interface WatchStat { count: number; last: number; min: number; max: number; mean: number; std: number; window_s: number }
export interface WatchConfigBody { vars: string[]; interval_ms: number; jscope_channel: number; jscope_format: string; jscope_names: string[] }

export interface MemSymbol { name: string; addr: number; size: number; kind: "func" | "var"; file: string; region?: string }
export interface MemRegion {
  name: string; start: number; end: number; size: number; fast: boolean; auto: boolean; used: number; free: number; high: number;
  parts: { name: string; start: number; size: number }[];
  markers: { name: string; addr: number }[];
  top_files: { file: string; code: number; data: number; count: number }[];
  top_symbols: MemSymbol[];
  func_count: number;
}
export interface SnapMeta { sha: string; label: string; source: string; commit: string; elf: string; path: string; mtime: number; created: number; size: number; totals: { text: number; data: number; bss: number } }
export interface MemLayout {
  meta: SnapMeta;
  configured: boolean;
  regions: MemRegion[];
  sections: { name: string; addr: number; size: number; lma: number; nobits: boolean; write: boolean; exec: boolean }[];
  hot: { pattern: string; region: string; region_missing: boolean; matched: number; outside: (MemSymbol & { region: string })[]; ok: boolean }[];
  totals: { text: number; data: number; bss: number };
  symbol_count: number;
  func_count: number;
}
export interface MemDiff {
  a: SnapMeta; b: SnapMeta;
  sections: { name: string; old: number | null; new: number | null; old_addr: number | null; new_addr: number | null; delta: number }[];
  regions: { name: string; size: number; old: number; new: number; delta: number }[];
  changed: { name: string; kind: string; old: number; new: number; delta: number; region: string }[];
  added: { name: string; kind: string; size: number; region: string }[];
  removed: { name: string; kind: string; size: number; region: string }[];
  moved: { name: string; kind: string; size: number; from: string; to: string; old_addr: number; new_addr: number }[];
  counts: { changed: number; added: number; removed: number; moved: number };
  symbol_delta: number;
}
export interface LookupResult {
  meta: SnapMeta; source: string;
  rows: { addr: number; symbol: string; offset: number; kind: string; file: string; region: string }[];
  by_symbol: { symbol: string; region: string; file: string; count: number }[];
  by_region: Record<string, number>;
}
export interface Measurement { name: string; value: number | string; unit?: string; note?: string }
export interface Firmware { commit?: string; dirty?: boolean; branch?: string; changed?: string[]; version?: string; elf?: string; elf_sha?: string; elf_mtime?: number }
export interface Experiment {
  id: number; project_id: number; title: string; firmware: Firmware; switches: Record<string, number | string>;
  measurements: Measurement[]; conclusion: string; notes: string; tags: string; watch_log: string; created_at: string; updated_at: string;
}
export type ExperimentInput = Partial<Omit<Experiment, "id" | "project_id" | "created_at" | "updated_at">>;

// ---------------------------------------------------------------- 环境

export type EnvStatus = "ok" | "found" | "warn" | "missing";
export interface EnvCheck {
  key: string; name: string; group: "base" | "build" | "hw" | "ai"; required: boolean; why?: string; status: EnvStatus;
  path?: string; version?: string; source?: string; file?: string; chosen?: boolean; chosen_missing?: boolean; hint?: string;
  candidates?: { path: string; source: string; version: string }[];
  base_url?: string; api_key_set?: boolean; api_key_tail?: string; model?: string; mode?: string;
}
export interface EnvProject { id: number; name: string; status: EnvStatus; hw_backend: string; items: { status: EnvStatus; name: string; detail: string }[] }
export interface ScanStatus { state: "idle" | "running" | "done" | "timeout"; dirs: number; found: Record<string, number>; elapsed: number; current: string }
export interface EnvReport {
  host: string; os: string; machine: string; frozen: boolean; checks: EnvCheck[]; projects: EnvProject[];
  ready: boolean; blocking: string[]; scan: ScanStatus; scan_at: number | null; extra_path: string[];
}
export interface EnvTest { ok: boolean; message: string; probes?: { serial: number; product: string }[] }

export interface SyncStatus {
  url: string; token_set: boolean; token_tail: string; enabled: boolean; interval_s: number;
  last_at: number | null; last_error: string; last_result: { pulled: number; pushed: number; deleted: number; conflicts: number; skipped: number; ms: number } | null;
  last_seq: number; pending: Record<"project" | "requirement" | "experiment", number>; pending_deletes: number; conflicts: number; running: boolean;
}
export interface SyncConflict {
  kind: "project" | "requirement" | "experiment"; id: number; title: string; local: Record<string, unknown>;
  server: Record<string, unknown> | null; server_deleted: boolean; server_device: string; server_rev: number;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
const authListeners = new Set<() => void>();
export const onAuthRequired = (fn: () => void) => {
  authListeners.add(fn);
  return () => {
    authListeners.delete(fn);
  };
};

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    authListeners.forEach((fn) => fn());
    throw new AuthError("需要访问令牌");
  }
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const j = await res.json();
      if (typeof j.detail === "string") msg = j.detail;
      else if (Array.isArray(j.detail)) msg = j.detail.map((d: { msg: string }) => d.msg).join("；");
    } catch {
      /* 非 JSON 错误 */
    }
    throw new ApiError(msg, res.status);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

const qs = (params: Record<string, string | number | boolean | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
};

export const api = {
  overview: () => request<Overview>("GET", "/api/overview"),
  systemStatus: () => request<SystemStatus>("GET", "/api/system/status"),

  projects: () => request<Project[]>("GET", "/api/projects"),
  project: (id: number) => request<Project>("GET", `/api/projects/${id}`),
  createProject: (p: ProjectInput) => request<Project>("POST", "/api/projects", p),
  updateProject: (id: number, p: Partial<ProjectInput>) => request<Project>("PATCH", `/api/projects/${id}`, p),
  deleteProject: (id: number) => request<void>("DELETE", `/api/projects/${id}`),

  requirements: (f: { project_id?: number; status?: ReqStatus; kind?: ReqKind } = {}) =>
    request<Requirement[]>("GET", `/api/requirements${qs(f)}`),
  createRequirement: (r: RequirementInput) => request<Requirement>("POST", "/api/requirements", r),
  updateRequirement: (id: number, r: Partial<RequirementInput> & { status?: ReqStatus }) =>
    request<Requirement>("PATCH", `/api/requirements/${id}`, r),
  deleteRequirement: (id: number) => request<void>("DELETE", `/api/requirements/${id}`),

  tree: (pid: number, path = "") =>
    request<{ path: string; entries: TreeEntry[] }>("GET", `/api/projects/${pid}/source/tree${qs({ path })}`),
  file: (pid: number, path: string) => request<FileContent>("GET", `/api/projects/${pid}/source/file${qs({ path })}`),
  search: (pid: number, q: string) =>
    request<{ results: SearchHit[]; truncated: boolean }>("GET", `/api/projects/${pid}/source/search${qs({ q })}`),
  git: (pid: number) => request<GitInfo>("GET", `/api/projects/${pid}/source/git`),

  // 第二期：agent 与构建
  implement: (rid: number) => request<AgentRun>("POST", `/api/requirements/${rid}/implement`, { feedback: "" }),
  reject: (rid: number, feedback: string) => request<AgentRun>("POST", `/api/requirements/${rid}/reject`, { feedback }),
  approve: (rid: number) => request<Requirement>("POST", `/api/requirements/${rid}/approve`),
  discard: (rid: number) => request<Requirement>("POST", `/api/requirements/${rid}/discard`),
  diff: (rid: number) =>
    request<{ base: string; head: string; branch?: string; files: DiffFile[] }>("GET", `/api/requirements/${rid}/diff`),
  diffFile: (rid: number, path: string) =>
    request<{ path: string; old: string; new: string }>("GET", `/api/requirements/${rid}/diff/file${qs({ path })}`),
  runs: (f: { requirement_id?: number; project_id?: number } = {}) => request<AgentRun[]>("GET", `/api/runs${qs(f)}`),
  runEvents: (id: number, after = 0) => request<{ events: RunEvent[]; cursor: number }>("GET", `/api/runs/${id}/events${qs({ after })}`),
  cancelRun: (id: number) => request<{ ok: boolean }>("POST", `/api/runs/${id}/cancel`),
  builds: (f: { requirement_id?: number; project_id?: number } = {}) => request<Build[]>("GET", `/api/builds${qs(f)}`),
  // 第三期：上板测试
  verdict: (rid: number, passed: boolean, note: string) => request<Requirement>("POST", `/api/requirements/${rid}/verdict`, { passed, note }),
  startTest: (rid: number) => request<AgentRun>("POST", `/api/requirements/${rid}/test`),
  reports: (rid: number) => request<TestReport[]>("GET", `/api/reports${qs({ requirement_id: rid })}`),
  confirms: (f: { status?: string; requirement_id?: number } = {}) => request<HwConfirm[]>("GET", `/api/confirms${qs(f)}`),
  decide: (id: number, approve: boolean, note: string) => request<HwConfirm>("POST", `/api/confirms/${id}/decide`, { approve, note }),
  hwStatus: (pid: number) => request<HwStatus>("GET", `/api/projects/${pid}/hw`),
  hwConnect: (pid: number) => request<HwStatus>("POST", `/api/projects/${pid}/hw/connect`),
  hwDisconnect: (pid: number) => request<HwStatus>("POST", `/api/projects/${pid}/hw/disconnect`),
  hwRead: (pid: number, names: string[]) => request<Record<string, unknown>>("POST", `/api/projects/${pid}/hw/read`, { names }),
  hwSymbols: (pid: number, q: string) =>
    request<{ name: string; addr: string; type: string; size: number; file: string }[]>("GET", `/api/projects/${pid}/hw/symbols${qs({ q })}`),

  // 第四期：发布
  releaseDraft: (pid: number, ids: number[]) => request<ReleaseDraft>("POST", `/api/projects/${pid}/releases/draft`, { requirement_ids: ids }),
  aiNotes: (pid: number, notes: string, ids: number[]) =>
    request<{ notes: string }>("POST", `/api/projects/${pid}/releases/ai-notes`, { notes, requirement_ids: ids }),
  createRelease: (pid: number, body: { requirement_ids: number[]; tag: string; title: string; notes: string; version_changes: Record<string, number> }) =>
    request<Release>("POST", `/api/projects/${pid}/releases`, body),
  releases: (pid?: number) => request<Release[]>("GET", `/api/releases${qs({ project_id: pid })}`),
  releaseEvents: (id: number, after = 0) => request<{ events: RunEvent[]; cursor: number }>("GET", `/api/releases/${id}/events${qs({ after })}`),
  cancelRelease: (id: number) => request<{ ok: boolean }>("POST", `/api/releases/${id}/cancel`),

  // AI 助手
  chats: (pid?: number) => request<ChatSession[]>("GET", `/api/chats${qs({ project_id: pid })}`),
  createChat: (pid: number | null) => request<ChatSession>("POST", "/api/chats", { project_id: pid }),
  chat: (id: number) => request<ChatSession>("GET", `/api/chats/${id}`),
  deleteChat: (id: number) => request<void>("DELETE", `/api/chats/${id}`),
  sendChat: (id: number, text: string) => request<{ ok: boolean }>("POST", `/api/chats/${id}/messages`, { text }),
  chatEvents: (id: number, after = 0) => request<{ events: RunEvent[]; cursor: number; running: boolean }>("GET", `/api/chats/${id}/events${qs({ after })}`),
  cancelChat: (id: number) => request<{ ok: boolean }>("POST", `/api/chats/${id}/cancel`),
  draftCreated: (id: number, seq: number, requirement_id: number) => request<{ ok: boolean }>("POST", `/api/chats/${id}/draft-created`, { seq, requirement_id }),

  // CAN 分析
  canStatus: () => request<CanStatus>("GET", "/api/can/status"),
  canOpen: (cfg: Record<string, unknown>) => request<CanStatus>("POST", "/api/can/open", cfg),
  canClose: () => request<CanStatus>("POST", "/api/can/close"),
  canFrames: (after: number) => request<{ frames: CanFrame[]; seq: number }>("GET", `/api/can/frames${qs({ after })}`),
  canIds: () => request<{ id: number; ext: boolean; dir: string; count: number; period_ms: number | null; data: string; fd: boolean; dec: CanFrame["dec"] }[]>("GET", "/api/can/ids"),
  canEds: (pid: number) => request<{ path: string; rel: string; size: number }[]>("GET", `/api/can/eds${qs({ project_id: pid })}`),
  canOd: () => request<{ index: number; sub: number; name: string; access: string; type: number }[]>("GET", "/api/can/od"),
  canSend: (b: { id: number; data: string; ext: boolean; fd: boolean; brs: boolean; period_ms?: number; confirm?: boolean }) =>
    request<{ ok?: boolean; periodic_id?: string }>("POST", "/api/can/send", b),
  canStopPeriodic: (pid: string) => request<{ ok: boolean }>("DELETE", `/api/can/periodic/${pid}`),
  canNmt: (node_id: number, cmd: number, confirm = false) => request<{ ok: boolean }>("POST", "/api/can/nmt", { node_id, cmd, confirm }),
  canSdo: (b: { node_id: number; index: number; sub: number; value?: string; confirm?: boolean }) =>
    request<{ index: number; sub: number; name: string; raw: string; value: unknown; note: string }>("POST", "/api/can/sdo", b),
  canRecordStart: (fmt: string) => request<{ file: string }>("POST", "/api/can/record/start", { fmt }),
  canRecordStop: () => request<{ file: string }>("POST", "/api/can/record/stop"),
  canLogs: () => request<{ name: string; size: number; mtime: number }[]>("GET", "/api/can/logs"),
  canSimFault: (code: number) => request<{ ok: boolean }>("POST", "/api/can/sim/fault", { code }),

  // 数据回放
  replayFiles: (pid?: number) => request<{ path: string; name: string; source: string; size: number; mtime: number }[]>("GET", `/api/replay/files${qs({ project_id: pid })}`),
  replayUpload: async (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    const token = getToken();
    const res = await fetch("/api/replay/upload", { method: "POST", body: fd, headers: token ? { Authorization: `Bearer ${token}` } : undefined });
    if (!res.ok) throw new ApiError((await res.json().catch(() => ({}))).detail ?? res.statusText, res.status);
    return (await res.json()) as { path: string; name: string; size: number };
  },
  replayLoad: (path: string, eds_path: string) => request<ReplaySummary>("POST", "/api/replay/load", { path, eds_path }),
  replayFrames: (fid: string, t: number, ids: string) => request<{ cursor_index: number; frames: (Omit<CanFrame, "seq" | "err"> & { i: number })[] }>("GET", `/api/replay/${fid}/frames${qs({ t, ids, before: 40, after: 80 })}`),
  replaySignals: (fid: string) => request<{ key: string; name: string; src: string; count: number; min: number | null; max: number | null }[]>("GET", `/api/replay/${fid}/signals`),
  replaySeries: (fid: string, key: string) => request<{ key: string; name: string; t: number[]; v: number[]; total: number }>("GET", `/api/replay/${fid}/series${qs({ key })}`),
  replayPlay: (fid: string, b: { speed: number; t0: number; t1: number; ids: string; include_tx: boolean; loop: boolean; confirm?: boolean }) => request<PlayState>("POST", `/api/replay/${fid}/play`, b),
  replayStatus: () => request<PlayState>("GET", "/api/replay/play/status"),
  replayStop: () => request<PlayState>("POST", "/api/replay/play/stop"),
  replayPause: (paused: boolean) => request<PlayState>("POST", "/api/replay/play/pause", { paused }),

  // 远程终端
  termPorts: () => request<TermPort[]>("GET", "/api/term/ports"),
  termRttChannels: (pid: number) => request<{ index: number; name: string }[]>("GET", `/api/term/rtt-channels${qs({ project_id: pid })}`),
  termSessions: () => request<TermSession[]>("GET", "/api/term/sessions"),
  termOpen: (cfg: Partial<TermConfig>) => request<TermSession>("POST", "/api/term/sessions", cfg),
  termClose: (id: string) => request<{ ok: boolean }>("DELETE", `/api/term/sessions/${id}`),
  termData: (id: string, after: number) =>
    request<{ chunks: TermChunk[]; seq: number; gap: boolean; more: boolean; state: TermSession["state"]; error: string }>("GET", `/api/term/sessions/${id}/data${qs({ after })}`),
  termSend: (id: string, body: TermSendBody) => request<{ ok: boolean; bytes: number }>("POST", `/api/term/sessions/${id}/send`, body),
  termControl: (id: string, body: { dtr?: boolean; rts?: boolean; brk?: boolean }) => request<{ dtr: boolean; rts: boolean }>("POST", `/api/term/sessions/${id}/control`, body),
  termLogs: () => request<{ name: string; size: number; mtime: number; active: boolean }[]>("GET", "/api/term/logs"),
  termDeleteLog: (name: string) => request<{ ok: boolean }>("DELETE", `/api/term/logs/${encodeURIComponent(name)}`),

  // 数据分析
  anExpand: (pid: number, path: string) => request<{ path: string; type: string; addr: string; size: number }[]>("GET", `/api/analysis/${pid}/expand${qs({ path })}`),
  watchStatus: (pid: number) => request<WatchStatus | null>("GET", `/api/analysis/${pid}/watch`),
  watchStart: (pid: number, b: WatchConfigBody) => request<WatchStatus>("POST", `/api/analysis/${pid}/watch`, b),
  watchStop: (pid: number) => request<{ ok: boolean }>("DELETE", `/api/analysis/${pid}/watch`),
  watchData: (pid: number, after: { mem: number; jscope: number }, max_points = 20000) =>
    request<{ state: WatchStatus["state"]; error: string; streams: Record<string, WatchStreamData> }>("GET", `/api/analysis/${pid}/watch/data${qs({ ...after, max_points })}`),
  watchStats: (pid: number, window_s: number) => request<Record<string, WatchStat>>("GET", `/api/analysis/${pid}/watch/stats${qs({ window_s })}`),
  watchRecord: (pid: number, on: boolean, label = "") => request<{ recording: string[] }>("POST", `/api/analysis/${pid}/watch/record`, { on, label }),
  watchWrite: (pid: number, path: string, value: string, confirm = false) => request<{ path: string; value: unknown }>("POST", `/api/analysis/${pid}/watch/write`, { path, value, confirm }),
  watchLogs: () => request<{ name: string; size: number; mtime: number; active: boolean }[]>("GET", "/api/analysis/watch-logs"),
  watchDeleteLog: (name: string) => request<{ ok: boolean }>("DELETE", `/api/analysis/watch-logs/${encodeURIComponent(name)}`),
  memSources: (pid: number) => request<{ current: { path: string; mtime: number; size: number } | null; releases: { version: string; path: string; mtime: number }[]; snapshots: SnapMeta[] }>("GET", `/api/analysis/${pid}/memmap/sources`),
  memLayout: (pid: number, snap: string) => request<MemLayout>("GET", `/api/analysis/${pid}/memmap${qs({ snap })}`),
  memSymbols: (pid: number, p: { snap: string; q?: string; region?: string; kind?: string; sort?: string; limit?: number }) =>
    request<{ total: number; rows: MemSymbol[] }>("GET", `/api/analysis/${pid}/memmap/symbols${qs(p)}`),
  memDiff: (pid: number, a: string, b: string) => request<MemDiff>("GET", `/api/analysis/${pid}/memmap/diff${qs({ a, b })}`),
  memDeleteSnap: (pid: number, sha: string) => request<{ ok: boolean }>("DELETE", `/api/analysis/${pid}/memmap/snapshots/${sha}`),
  memLookup: (pid: number, b: { addrs?: string[]; var?: string; snap?: string }) => request<LookupResult>("POST", `/api/analysis/${pid}/memmap/lookup`, b),
  expContext: (pid: number) => request<{ firmware: Firmware; switches: Record<string, number>; notes: string[]; configured: boolean }>("GET", `/api/analysis/${pid}/experiments/context`),
  experiments: (pid: number) => request<Experiment[]>("GET", `/api/analysis/${pid}/experiments`),
  expCreate: (pid: number, b: ExperimentInput) => request<Experiment>("POST", `/api/analysis/${pid}/experiments`, b),
  expUpdate: (id: number, b: ExperimentInput) => request<Experiment>("PATCH", `/api/analysis/experiments/${id}`, b),
  expDelete: (id: number) => request<{ ok: boolean }>("DELETE", `/api/analysis/experiments/${id}`),

  // 环境
  env: () => request<EnvReport>("GET", "/api/env"),
  envSetTool: (key: string, path: string) => request<EnvCheck>("PUT", `/api/env/tools/${key}`, { path }),
  envSetAi: (b: { base_url?: string; api_key?: string; model?: string }) => request<EnvCheck>("PUT", "/api/env/ai", b),
  envTestAi: () => request<EnvTest>("POST", "/api/env/test/ai"),
  envTestJlink: () => request<EnvTest>("POST", "/api/env/test/jlink"),
  envTestRemote: (pid: number) => request<EnvTest>("POST", `/api/env/test/remote/${pid}`),
  envScan: () => request<ScanStatus>("POST", "/api/env/scan"),
  envScanStatus: () => request<ScanStatus>("GET", "/api/env/scan"),

  // 数据同步
  sync: () => request<SyncStatus>("GET", "/api/sync"),
  syncConfig: (b: { url?: string; token?: string; enabled?: boolean; interval_s?: number }) => request<SyncStatus>("PUT", "/api/sync/config", b),
  syncTest: () => request<{ ok: boolean; message?: string; device?: string; seq?: number }>("POST", "/api/sync/test"),
  syncRun: () => request<{ ok: boolean; pulled: number; pushed: number; deleted: number; conflicts: number; skipped: number; ms: number }>("POST", "/api/sync/run"),
  syncConflicts: () => request<SyncConflict[]>("GET", "/api/sync/conflicts"),
  syncResolve: (kind: string, id: number, use: "server" | "local") => request<SyncStatus>("POST", "/api/sync/conflicts/resolve", { kind, id, use }),

  // 知识库
  kb: () => request<Record<string, { key: string; status: string; notes: string; links: string; updated_at: string }>>("GET", "/api/kb"),
  kbSave: (key: string, body: { status?: string; notes?: string; links?: string }) => request<{ key: string; status: string; notes: string; links: string }>("PUT", `/api/kb/${encodeURIComponent(key)}`, body),

  buildLog: (id: number, offset = 0) =>
    request<{ text: string; offset: number; status: string }>("GET", `/api/builds/${id}/log${qs({ offset })}`),
};
