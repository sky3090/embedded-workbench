# Workbench · 嵌入式开发工作台

需求交给 agent 实现，关键节点人工把关：**提交需求 → agent 实现并编译 → 你审核代码 → agent 用 J-Link 上板测试 → 你看报告 → 发布到 GitHub**。

```
浏览器（Mac / Windows）
   │ HTTP / WebSocket
Windows 主机（J-Link、板子、arm-gcc 工具链都在这台）
 ├─ 后端 FastAPI + SQLite        backend/
 ├─ Agent 调度（第二期）          Claude Agent SDK，API 地址和 key 可配置
 ├─ 硬件服务（第三期）            pylink，agent 只能通过它访问 J-Link
 └─ GitHub（第四期）              gh 命令行
```

## 进度

| 阶段 | 内容 | 状态 |
|---|---|---|
| 一 | 框架、总览、项目、需求与缺陷、源码浏览 | ✅ |
| 二 | 实现 agent + 构建，代码与构建页（diff 审核）、访问令牌 | ✅ |
| 二 | AI 助手：按项目对话、只读源码、查询需求/报告/构建、起草需求 | ✅ |
| 三 | 硬件服务 + 测试 agent + 测试报告（使能功率级前人工确认） | ✅ 模拟后端已验证；J-Link 待接板验证 |
| 四 | 发布：合并、改版本号、构建、tag、归档、推送、GitHub Release | ✅ 本地假远程已验证；真实 GitHub 待你登录 gh 后验证 |
| 穿插 | 知识库：FOC 学习路线 + 4 个交互图（Clarke/Park、SVPWM、死区与采样窗口、电流环 PI） | ✅ |
| 穿插 | 工具箱：串口示波器、CAN 位时序、PWM 与死区、ADC 采样、数据转换、CRC | ✅ |
| 分析 | CAN 分析：报文追踪、CANopen/CiA402 解码、节点、SDO、发送、录制；模拟 CiA402 节点 | ✅ 模拟已验证；ZLG 待 Windows 验证 |
| 分析 | 数据回放：日志解析、总线负载、信号曲线、按 ID 统计、按原时序回放到总线 | ✅ 真实设备日志已验证；回放到 ZLG 待 Windows 验证 |
| 分析 | 远程终端：串口 / J-Link RTT / TCP，多会话、ANSI 颜色、十六进制、按键直通、快捷命令、日志文件、问 AI | ✅ 模拟控制台、loop:// 串口、模拟 RTT、TCP 已验证；真实串口和 J-Link 待接板 |
| 分析 | 数据分析：变量监视（ELF 变量批量读 + J-Scope RTT 流）、实验记录与对比、内存布局（区域占用、热路径检查、地址反查、构建对比） | ✅ 模拟后端 + 真实固件 ELF 已验证；J-Link 在线读待接板 |
| 基础 | 环境页：检测本机工具（git / ARM GCC / CMake / Ninja / J-Link 驱动 / ZLG / 串口 / AI 中转 / 项目仓库），在常见目录、项目构建缓存和全盘浅层搜索里找，网页上指定路径即生效；不安装任何东西 | ✅ Mac 已验证；Windows 待验证 |
| 基础 | Windows 免安装版（PyInstaller 文件夹版，Actions 打包 + 自检）；数据同步（项目设置 / 需求 / 实验记录 ⇄ VPS 上的 wb-sync，冲突人工选择，代码不出本机） | ✅ Windows 包在 Actions 上打包并自检通过；同步端到端测试通过；VPS 部署待执行（deploy/vps/DEPLOY.md） |

## 在 Windows 主机上运行

需要：Python 3.10+、[uv](https://docs.astral.sh/uv/)、Node.js 20+、git。

```bat
start.bat
```

脚本会构建前端并启动后端，然后浏览器打开 http://127.0.0.1:8000 。

**从 Mac 访问**：默认只监听本机。要在局域网访问，先设置 `set WB_HOST=0.0.0.0` 再运行 `start.bat`，Mac 上打开 `http://<Windows 主机 IP>:8000`。
⚠️ 局域网访问前**务必设置 `WB_TOKEN`**（写进 `workbench.env`），否则局域网内任何人都能看源码、派 agent。

## 开发（Mac 或 Windows）

```bash
# 后端，端口 8000
cd backend && uv sync && uv run uvicorn app.main:app --reload

# 前端，端口 5173，/api 自动转发到 8000
cd frontend && npm install && npm run dev

# 后端测试
cd backend && uv run pytest -q
```

## 第二期：agent 怎么工作

1. 在需求详情里点「派 agent 实现」。
2. 工作台在 `data/worktrees/p<项目>-r<需求>` 建一个 git worktree，分支 `wb/req-<需求号>`，**不碰你自己的工作区**。
3. 先做一次**基线构建**（改动前的 Flash/RAM 占用）。
4. agent（Claude Agent SDK）读代码、改代码、调用 `build` 工具编译直到通过。
   - 只开放 Read / Glob / Grep / Edit / Write 和工作台的 `build`、`diff` 工具，**没有命令行**，不能 push。
   - Edit / Write 只能写 worktree 内的文件；越界会被拦截并记录。
   - 不加载项目里的 `.claude/` 设置和钩子；仓库根目录的 `CLAUDE.md` 会拼进系统提示词。
5. 自动把 agent 改过的文件的**换行符（CRLF/LF）和编码（GBK/UTF-8）对齐到原文件**。
6. **最终构建** → 提交到分支 → 需求变成「待审核」。
7. 你在「代码与构建」页看 diff、构建结果和 agent 过程：
   - **批准** → 进入「测试中」（第三期由测试 agent 上板）
   - **驳回重做** → 写意见，agent 在原分支上继续改
   - **放弃** → 删除分支和 worktree，需求回到待处理

调试流水线可以用 `WB_AGENT_MODE=mock`：不调用模型，只新建一个说明文件并构建。

## 第三期：上板测试怎么工作

1. 在「代码与构建」点**批准** → 自动派测试 agent（也可以在「测试验证」手动开始 / 重新测试）。
2. 工作台找到固件（项目设置里的「固件产物路径」，有同名 `.hex` 优先用于烧录），连接硬件，**烧录并复位**。
3. 测试 agent 按验收标准验证：
   - 代码只读（Read / Glob / Grep），**不能改代码**
   - 硬件工具：`list_symbols`、`read_vars`、`watch_vars`（采样统计）、`write_var`、`reset_target`、`rtt_read`、`wait`
   - 变量按名字访问（ELF 的 DWARF 信息）：`g_stats.isr_latency_us`、`buf[3]`、整个结构体
   - `write_var` 只能写**白名单**变量；命中**功率级变量**的写入会**暂停等你确认**（顶栏常驻提醒，15 分钟没人处理按拒绝）
   - 需要示波器 / 人工观察的项判「需人工」，并写清怎么测
4. 最后调用 `submit_report` 提交逐条结果。工作台**无论成功、失败还是取消都会写入安全状态**。
5. 结论：通过 → 待发布；不通过 → 失败（可「退回修改」，不通过的项会自动带进意见）；无法判定 → 留在测试中，你验证后点「人工判定」。

项目设置里的「硬件与安全规则」：

| 字段 | 例子 | 说明 |
|---|---|---|
| 硬件后端 | 模拟 / J-Link | 模拟：内存取 ELF 初值，写入保留，可用「模拟覆盖」让变量随时间变化 |
| 可写白名单 | `g_ctrl`、`g_stats` | 通配符；写结构体名表示其全部成员 |
| 功率级变量 | `g_ctrl` | 写入前必须你确认 |
| 安全状态 | `g_ctrl.enable = 0` | 测试结束 / 出错 / 取消时写入 |
| 模拟覆盖 | `g_stats.isr_latency_us = 1.05 + 0.1*rand()` | 只对模拟后端生效 |

## 第四期：发布怎么工作

「版本发布」页勾选待发布的需求 → **准备发布**：

1. 预览：每个需求分支能否干净合并（`git merge-tree` 预检）、测试结论、版本宏的当前值和建议值、tag、发布说明草稿（可让 agent 润色）。
2. 确认页列出所有将执行的操作，包括**会一起推送的本地未推送提交**。
3. 执行（和 agent 任务同一个队列，串行）：
   - fetch → 远程默认分支有本地没有的提交就中止（让你先 pull）
   - 在 `data/worktrees/p<项目>-release-<id>` 基于本地默认分支合并各需求分支（`--no-ff`），冲突就中止
   - 按「版本号文件」改宏（保留十六进制写法、CRLF、GBK），单独一个提交
   - **用合并后的代码重新构建**，失败就中止
   - 归档到 `data/releases/p<项目>/<tag>/`：固件（elf/hex/bin/map）、`RELEASE_NOTES.md`、`TEST_REPORT.md`
   - 打附注 tag
   - 有 origin：推送默认分支（只快进）和 tag；gh 已登录时创建 GitHub Release 并上传附件
   - 需求标记为已发布，删除已合并的需求分支和 worktree
4. 推送前失败会删掉本地 tag，修好后可以用同一个版本号重试。

**不会修改你的工作区，也不移动本地默认分支**（它检出在你的工作区里）。推送后你本地分支会落后远程，`git pull` 即可；没有远程时用 `git merge --ff-only <tag>`。

发布设置示例：版本号文件 `src/version.h`，默认递增 `REVISION_VERSION`，tag 模板 `v{MAJOR_VERSION}.{MINOR_VERSION}.{REVISION_VERSION}.{BUILD_VERSION}`（用宏名占位）。

真实 GitHub 发布前：在固件仓库 `git remote add origin ...`，终端运行 `gh auth login`，项目设置里填 GitHub 仓库 `owner/repo`。

## 知识库：FOC 学习路线

9 个知识点（基础 → 电流环 → 外环 → 进阶），每个包含：要点、交互图（有的话）、「我的代码」（跳到源码浏览的对应行）、笔记和进度（存在后端，自动保存）。

| 交互图 | 能做什么 |
|---|---|
| Clarke / Park | 拖动电角度、电流角、**角度误差**，看三相 → αβ → dq 的投影和转矩损失 |
| SVPWM | 六边形扇区分解、七段式时序、马鞍波；**按扇区算 T1/T2 与最大值最小值法（零序注入）逐值对照** |
| 死区与采样窗口 | 谷底采样时序、振铃建立、最大可用占空比（默认值：20 kHz、300 ns、43 ns） |
| 电流环 PI | 零极点对消、Bode 图与相位裕度、含延时和电压饱和的阶跃响应；可模拟 R 变大 / L 饱和 |

默认用一个示例电机（R = 0.32 Ω、L = 0.28 mH、48 V、20 kHz），算出 Kp = 0.933、ki = 1143、带宽 530 Hz、相位裕度 75.7°。每个知识点的「我的代码」可以填自己工程里的实现位置（存在本机），点了跳到源码浏览。

## 工具箱

全部在浏览器本地计算（文件也不上传）。

| 工具 | 说明 |
|---|---|
| 串口示波器 | Web Serial 直连串口（Chrome / Edge，需 localhost 或 https）；文本协议（兼容 VOFA+ FireWater，`ia,ib,ic:1,2,3`）和 JustFloat 二进制；实时波形、统计、导出 CSV；`?tool=scope&demo=1` 演示数据 |
| CAN / CAN FD 位时序 | 按时钟、波特率、采样点列出可行的分频和 TSEG，可以标出自己的配置（只存在浏览器里） |
| PWM 与死区 | ARR / PSC、占空比分辨率、DTG 死区编码、死区电压误差 |
| ADC 采样与电流量程 | 采样时间是否够建立到 ½ LSB、允许的最大源阻抗、采样电阻链路量程 |
| 数据转换 | 数值 ⇄ 字节（大小端）、IEEE 754、按位查看、Q 格式 |
| CRC | 常用 CRC-8/16/32、GD32/STM32 硬件 CRC 单元（32 位字输入）、自定义查表的 CRC-32（固件改过查表时用） |

纯逻辑测试：`cd frontend && npm test`（Node ≥ 22）。

## AI 助手

按项目对话，回答用 Markdown + KaTeX 公式渲染：

- **只读源码**（Read / Glob / Grep），看的是你本地工作区（含未提交改动），回答时引用 `文件:行号`
- **查询工作台数据**：需求列表、需求详情（实现总结、最新测试报告、构建、改动文件）
- **起草需求**：`draft_requirement` 只生成草稿卡片，你点「创建为需求」才会真的创建
- 多轮对话用 SDK 的 session 续接；在 runner 的事件循环里并发执行，不排在实现/测试任务后面
- 没有命令行、不能改代码、不能上板

## CAN 分析

- **接口**：模拟 CiA402 节点（虚拟总线，Mac 上开发用）、虚拟总线、**ZLG**、PCAN、slcan/CANable、SocketCAN、自定义 python-can
- **报文**：实时追踪（ID / 类型过滤、暂停、跟随），按 ID 汇总（次数、实测周期）
- **CANopen 解码**：选项目仓库里的 EDS，NMT / SYNC / EMCY / 心跳 / PDO（按 EDS 默认映射）/ SDO（含中止码）翻译成对象名和数值；CiA402 状态字、控制字、模式解析
- **节点**：NMT 状态和心跳、CiA402 状态机、状态字逐位、EMCY 历史；NMT 和控制字按钮
- **SDO**：按索引或名字读写（按 EDS 类型自动编解码，包括 REAL32）
- **发送**：单次 / 周期；**录制** `.asc` / `.blf`（收发都录），可下载，之后数据回放用
- **安全**：NMT 启动/复位、RPDO、写控制字 / 模式 / 目标值等会让电机动作的操作，后端要求确认，页面弹窗说明原因

### ZLG（Windows）

1. 安装 ZLG 驱动和 VC++ 运行库
2. `cd backend && uv add zlgcan`（python-can 插件，接口名 `zlgcan`，只支持 64 位）
3. 下载插件需要的 `library` 目录（含 `bitrate.cfg.yaml`）：https://github.com/jesses2025smith/rust-can/tree/zlg-lib ，页面上「驱动库目录」填它的路径
4. 页面选「ZLG」、设备型号（USBCANFD-200U = 41 / 100U = 42 / MINI = 43 / USBCAN-II = 4 …）、通道、波特率；CAN FD 例如 1M / 5M

接板验证清单：

- [ ] 能打开设备，收到节点的心跳（0x700 + 节点号）
- [ ] CAN FD 数据段 5M 的帧能收发（FD / BRS 标记正确）
- [ ] SDO 读 0x1000 / 0x6041 正常；写只在电机安全时验证
- [ ] 双通道设备选 CAN1 时只显示 CAN1 的报文
- [ ] 录制的 .blf 能在 Vector 工具里打开

## 数据回放

- **文件**：上传或直接列出 `data/can_logs/`（CAN 分析的录制）和项目仓库里的日志；支持 `.asc` / `.blf` / `.csv` / `.log` / `.trc`（python-can 能读的格式，含 CAN FD）
- **分析**：时长、帧数、总线负载曲线（按估算位时间）、按 ID 统计（次数、平均周期、抖动、最小/最大间隔，抖动超过周期 20% 标黄）
- **信号曲线**：从 PDO 字段、SDO 读应答、心跳、EMCY 里提取数值，每个信号单独一张图（不共用纵轴）；拖动时间点看附近报文和解码
- **回放**：把选定时间段、选定 ID 的报文按原时序发到当前 CAN 会话（0.1×–50×、可循环、可暂停）；默认只发日志里「收」方向的报文（模拟被测节点），勾选后也发原来「发」方向的
- **安全**：所选报文里有控制字 / NMT 启动 / RPDO 等会让电机动作的帧时，页面先列出这些帧，确认后才开始回放

## 远程终端

串口、RTT 都在**后端主机**（接板子的 Windows）上打开，浏览器只负责显示和输入，所以从 Mac 上也能用。

- **连接方式**
  - **串口**：列出后端主机上的串口（描述、VID:PID），波特率、数据位、校验、停止位、流控，打开时的 DTR/RTS 电平；也能填 pyserial URL（`rfc2217://`、`socket://`）。预设里有 921600、2.5M 等常用高速波特率。
  - **J-Link RTT**：用项目的硬件配置，和测试 agent **共用同一个 J-Link 连接**；通道 0 的输出两边都收得到（不会被一方读走）。有 ELF 时直接用 `_SEGGER_RTT` 的地址启动 RTT。可以选通道：非 0 通道常是 J-Scope 二进制波形（通道名形如 `JScope_t4f4f4`），用十六进制看；但会和 J-Scope 抢数据。
  - **TCP**：串口服务器 / ser2net；或者 Ozone、RTT Viewer、JLinkGDBServer 开着时连它们的 RTT Telnet 端口 19021，不抢 J-Link。
  - **模拟**：模拟一个调试控制台，没板子时试界面。
- **可以同时开多个会话**（比如调试串口 + RTT）。串口 / TCP 断线（USB 拔掉、板子复位导致 CDC 掉线）会自动重连。
- **显示**：ANSI 颜色（16 / 256 / 真彩色）、`\r` 回到行首覆盖、退格、擦除行，提示符和回显接在同一行；UTF-8 / GBK 切换（用原始数据重新解码）；时间戳；没带颜色的设备按 ERROR / WARN / `[E]` 等关键字着色；十六进制视图；高亮 / 过滤（支持 `/正则/`）；只渲染可见行，5 万行也不卡。
- **发送**：行模式（历史、行尾 CRLF/LF/CR/无、HEX、`\r \n \xNN` 转义、定时重复发送）；**按键直通**（每个键直接发给设备：Tab 补全、Ctrl+C、方向键，像真正的终端）；串口的 DTR / RTS 切换和 Break。
- **快捷命令**：存在项目设置里（`term_macros`），一行一个 `名称 = 命令`，`hex:` 开头按十六进制发。
- **日志**：每个会话默认写带时间戳的文本日志到 `data/term_logs/`（去掉 ANSI 颜色，发送的内容标 `>>`），可下载；页面上也能导出当前显示的内容。
- **问 AI**：把选中的内容（没选就是最近 200 行）连同会话信息发给 AI 助手，让它结合项目源码分析。

## Windows 免安装版

给不能装软件、访问不了 GitHub 的电脑用：一个文件夹，双击 `workbench.exe` 就运行（只监听 127.0.0.1，自动打开浏览器；已经在运行时只打开浏览器），数据在 exe 旁边的 `data/`。

- 打包：GitHub Actions 的 `package-windows`（手动触发或推 `v*` tag），在 Windows 上构建前端、PyInstaller 打包、运行 `workbench.exe --smoke` 自检，产物是 `workbench-win64-<版本>.zip` + `.sha256`。本地打包：Windows 上 `pwsh -File packaging\build_windows.ps1`。
- 分发：从 Actions 下载后放到同步服务的 `/var/lib/wb-sync/downloads/`，访问不了 GitHub 的电脑从 `https://<你的域名>/download/` 下载（密码是这台电脑的同步令牌），见 deploy/vps/DEPLOY.md。
- 包里带了 agent 运行程序（约 400 MB），所以 zip 约 230 MB。用户说明见 packaging/README.txt。

## 数据同步（VPS）

项目设置、需求、实验记录同步到 VPS 上的 `wb-sync` 服务（`sync_server/`，部署见 `deploy/vps/DEPLOY.md`）。**代码、diff、构建 / 测试 / agent 记录不上传**；项目的仓库路径、J-Link 序列号、硬件后端是每台电脑自己的，不同步。

- 在「环境 → 数据同步」里填地址（如 `https://wb.example.com`）和这台电脑的令牌（每台电脑一个，在 VPS 上生成，只存在本机 `data/settings.json`），可以手动「立即同步」或定时自动同步。
- 两台电脑改了同一条：标成冲突，页面上逐字段对比，选「用本机的」或「用服务器的」；服务器保留所有历史版本。
- 本机删除会同步到服务器；别的电脑删除、本机又没改过的会跟着删（agent 正在跑的需求不会被删，变成冲突）。
- 服务器从备份恢复后，客户端会发现序号变小，重新逐条对齐。

## 环境

侧栏「环境」页检测这台电脑上工作台要用的东西，**只检测和指定路径，不安装任何东西**（适合不能装软件的电脑）。

- **构建工具**：Git、ARM GCC（arm-none-eabi-gcc）、CMake、Ninja（这四个是必需的），GitHub CLI（只有发布到 GitHub 时用），Git 用户名和邮箱。
- **硬件**：J-Link 驱动库（`JLink_x64.dll`，SEGGER J-Link 软件里带的；可以「检测插着的 J-Link」）、ZLG 驱动库（`zlgcan.dll`）、串口列表。
- **AI**：Agent 运行程序（Agent SDK 自带）、AI 中转（地址 / Key / 模型在页面上填，「测试连接」会请求中转的模型列表，确认地址、Key 和模型都对）。
- **项目**：每个项目的仓库路径在不在、Git 远程地址（可以测试能否连上 Git 服务器）、构建命令要的工具找不找得到、固件产物。

找工具的顺序：页面上指定的路径 → 系统 PATH → 常见安装目录（Program Files、CLion / Visual Studio / STM32CubeIDE / CubeCLT 自带的、各盘根目录下一两层）→ **项目构建目录里的 CMakeCache.txt**（上次构建用的 cmake、ninja、编译器路径都记在里面）→「全盘搜索」（各磁盘往下 6 层，最多 1 分钟，结果会记住）。找到多个时列出版本让你选。

指定的路径存在数据目录的 `settings.json` 里，优先于 `workbench.env`。工具所在目录会加到工作台进程 PATH 的最前面，构建、agent、git 都用它。

## 数据分析

「数据分析」页三个页签，都按项目来（右上角选项目）。

- **变量监视**
  - 从 ELF 搜变量（结构体、数组可以整个加，会展开成成员；也可以直接输入 `g_stats.isr_latency_us` 这样的路径），后台线程按间隔读内存（5 ms ~ 1 s）。地址相近的变量合并成一次内存读（J-Link 每次读是一个 USB 往返），所以整个结构体也只是一次读。
  - **J-Scope 流**：选 RTT 通道（通道名形如 `JScope_t4f4f4`），按通道名里的格式解码，用固件的 t4 时间戳（us）定时间轴；可以给各列起名字。终端页同时开着这个通道也没关系（RTT 数据会分发给两边）。目标时间戳和主机时间偏差超过 1 s 会重新对齐并计数（单位不对、复位、严重丢帧时会看到）。
  - 曲线：「分开」每个变量一条泳道（各自纵轴），「叠加」共用纵轴；时间窗 2 s ~ 全部，暂停画面不影响后台采样；按像素列做 min/max 抽样，尖峰不会丢。表格给可见时间窗内的最新 / 最小 / 最大 / 平均 / σ，整数可切十六进制，枚举显示名字。
  - **写入**：表格里直接写变量，写完读回。不受「agent 可写」白名单限制（这是给人用的），但命中「功率级相关变量」或硬件正被测试 agent 占用时会先弹确认。
  - **记录**：写到 `data/watch_logs/*.csv`，保留每个采样点（页面显示是抽样的）。
  - 每个项目同时只有一个监视会话；硬件访问和测试 agent 共用同一把锁。
- **实验记录**：一次实验 = 固件（提交、是否有未提交改动及文件列表、版本号、ELF 哈希）+ 开关组合 + 测量结果 + 结论 / 笔记 + 关联的监视记录。
  - 开关从项目设置的「实验开关来源」读工作区头文件里的 `#define`，例如 `src/config/debug_switch.h: DBG_*`。用 CMake `-D` 覆盖的宏读不到，需要手动改。
  - 测量值可以「从变量监视取值」（某个时间窗内的平均 / 最大 / 最小 / σ / 峰峰值），也可以手填示波器读数。
  - 勾选两个以上的实验并排对比：开关不同的行高亮，测量值给出相对第一个实验的变化量和百分比。
- **内存布局**：分析 ELF 的段和符号（函数 / 变量的地址、大小、所属源文件，来自 DWARF）。
  - **内存区域**在页面上的「区域与规则」里填（存到项目的 `mem_regions`），一行一个 `名称 起始 结束|大小 [fast]`。例如：`Boot 0x08000000 0x08004000`、`App 0x08004000 0x08080000`、`RAM 0x20000000 128K`、`CCM 0x10000000 64K fast`（按芯片手册和自己的链接脚本填）。每个区域显示占用（`.data` 的初值副本算在 Flash 里）、段分布、边界符号（`_sdata`、`_ebss`、`_sp`…）、占用最多的源文件和符号。
  - **热路径检查**（`mem_hot_rules`）：`函数通配符 @ 区域名`，例如 `*_IRQHandler @ CCM`，列出没落在该区域的函数；一个都没匹配到也会提示（可能被内联或改名）。
  - **地址定位**：粘贴地址（被打断的 PC、HardFault 的 PC/LR，0x 开头或 8 位十六进制都能提取），或者填一个存地址的变量（如 `g_stats.pc_trace`，从目标板读当前值），反查成函数 + 偏移 + 区域，并按函数统计次数。
  - **构建对比**：每个不同的 ELF（按内容哈希）自动存一份快照到 `data/memmaps/`，发布归档里的 ELF 也能选；对比给出各区域占用变化、段大小 / 地址变化、大小变化最多的符号、新增 / 删除、换了区域的符号（比如从零等待区挪到了慢区）。
  - 符号表：按名字 / 文件名搜，按区域、函数 / 变量筛选，按大小 / 地址 / 名字排序。

## 配置（环境变量）

配置写在仓库根目录的 `workbench.env`（参考 `workbench.env.example`），环境变量优先。

| 变量 | 默认 | 说明 |
|---|---|---|
| `WB_HOST` | `127.0.0.1` | 监听地址（start 脚本用） |
| `WB_PORT` | `8000` | 端口（start 脚本用） |
| `WB_DATA_DIR` | `./data` | 数据库、日志、报告目录 |
| `WB_MAX_FILE_BYTES` | `2097152` | 源码浏览单文件上限 |
| `WB_TOKEN` | 空 | 访问令牌，设置后网页会要求输入 |
| `WB_EXTRA_PATH` | 空 | 构建和 agent 用的额外 PATH（ARM 工具链 bin 等） |
| `WB_BUILD_TIMEOUT` | `1800` | 单次构建超时（秒） |
| `WB_AGENT_MODE` | `sdk` | `sdk` 真实 agent；`mock` 模拟 |
| `WB_AGENT_MODEL` | `claude-opus-5-5` | 模型 |
| `WB_AGENT_MAX_TURNS` / `WB_AGENT_MAX_BUDGET_USD` | `150` / 不限 | 单次任务上限 |
| `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` | 空 | API 地址和 key，可指向中转；都不填则用本机 Claude Code 的登录 |

## Windows 验证清单

在 Mac 上开发完成后，到 Windows 主机上逐项确认：

- [ ] `start.bat` 能装依赖、构建前端、启动后端（不要加 `--reload`，agent 子进程需要 Proactor 事件循环）
- [ ] 项目路径填 `D:\...` 形式，源码浏览、搜索、提交记录正常；中文路径、中文提交信息不乱码
- [ ] `WB_EXTRA_PATH` 指向 Windows 上的 ARM 工具链，「代码与构建」页左上角没有「工具链」警告
- [ ] 构建命令 `cmake --preset Debug && cmake --build --preset Debug` 在 cmd 下能跑，构建日志里中文（GBK 输出）不乱码
- [ ] 改动文件警告能识别 `D:\...\xxx.c:12:3: warning:` 这种带盘符的路径
- [ ] agent 改过的文件仍是 CRLF，diff 里不出现整文件改动
- [ ] worktree 路径不超长（`data\worktrees\p1-r12\...`），必要时 `git config --system core.longpaths true`
- [ ] 运行中点「取消」能结束 agent 和构建子进程（任务管理器里没有残留 ninja / cc1）
- [ ] API 中转（如果用）：`ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` 生效，agent 能正常跑完一轮

## J-Link 接板验证清单（第三期）

J-Link 后端基于 pylink，**还没在真实硬件上跑过**。接上板子后先在「测试验证 → 硬件」里手动操作，再让 agent 测：

- [ ] 安装 SEGGER J-Link 软件；项目设置里硬件后端选 J-Link，「J-Link 设备名」填 J-Link 能识别的名字（芯片不在列表里时需要 J-Link 的设备支持包或用相近型号）
- [ ] 「连接」成功；只接一个 J-Link 时序列号留空
- [ ] 手动读一个会变化的全局变量，数值随时间变化（证明是在线读内存，不是 ELF 初值）
- [ ] 后台读内存对实时性的影响：开 / 关 watch 时中断延迟等指标是否变化（SWD 访问会占总线）
- [ ] 烧录：`.hex` 能烧进去，复位后程序运行（pylink 的 reset 默认会停住，工作台已显式让它运行，需确认）
- [ ] RTT：固件里有 SEGGER_RTT，`rtt_read` 能读到输出
- [ ] 远程终端 RTT：通道列表能读出固件里的通道名；J-Scope 通道十六进制显示的是按格式定长的帧；下行写入（下行缓冲很小时工作台会分块等待）
- [ ] 远程终端 RTT 开着时让测试 agent `rtt_read`，两边都能收到通道 0 的输出
- [ ] 远程终端串口：调试串口（如 921600）收发正常；拔插 USB 转串口能自动重连
- [ ] 环境页：目标电脑上 ARM GCC / CMake / Ninja / J-Link 驱动库都能自动找到（或全盘搜索找到）；「检测插着的 J-Link」能列出探针序列号；能连上 Git 服务器
- [ ] 数据分析 → 变量监视：20 ms 间隔读一个结构体，实际采样率和「每次读耗时」正常；开 / 关监视时对实时性指标有没有影响（SWD 访问占总线）
- [ ] 数据分析 → J-Scope：通道 1 解码出的 6 列数值合理，时间轴和实际一致（「时间戳重新对齐」保持 0 次）；高频率下有没有丢帧
- [ ] 数据分析 → 地址定位：读固件里记录 PC 的数组（如 `g_stats.pc_trace`），统计出被打断最多的函数
- [ ] 安全状态写入后读回正确；测试中途「取消」也会写入
- [ ] 功率级写入：先在电机**不接或断功率电源**时验证确认流程，再接真实负载

## 目录

```
backend/app/
  models.py           项目、需求数据模型
  routers/projects.py 项目 CRUD + 完成度统计
  routers/requirements.py
  routers/source.py   源码浏览：目录树、读文件（自动识别 GBK）、git grep 搜索、提交记录
  routers/overview.py 总览统计、环境状态
  routers/runs.py     派 agent、审核（批准/驳回/放弃）、diff、运行事件、构建日志
  services/agent.py   实现 agent（Claude Agent SDK）：系统提示词、工具权限、build/diff 工具
  services/runner.py  任务队列（独立线程 + 事件循环）、流水线各阶段
  services/gitops.py  worktree、提交、diff、换行/编码对齐
  services/builder.py 执行构建、解析警告/错误/内存占用
  services/test_agent.py 测试 agent：硬件工具、报告结构、人工确认
  hardware/elfsyms.py ELF/DWARF 变量解析（结构体、数组、枚举）
  hardware/backends.py 模拟后端、J-Link 后端（pylink）
  hardware/service.py 硬件会话：串行访问、白名单、功率级判断、安全状态
  routers/tests.py    测试报告、人工确认、硬件状态与手动读变量
  services/version.py 版本宏解析/修改、tag 模板
  services/release.py 发布预览、发布流程、发布说明
  routers/releases.py 发布接口
  services/assistant.py AI 助手：工具、多轮续接、并发执行
  routers/chats.py    对话接口
  can/session.py      CAN 会话：总线、缓冲、统计、节点跟踪、SDO、录制、发送
  can/decode.py       CANopen / CiA402 解码（纯函数）
  can/sim.py          模拟 CiA402 节点（LocalNode + CiA402 状态机）
  routers/can.py      CAN 接口（风险操作需 confirm）
  can/replay.py       数据回放：日志解析、信号提取、按原时序回放
  terminal/session.py 远程终端：串口 / RTT / TCP 会话、环形缓冲、断线重连、文本日志
  terminal/simshell.py 模拟调试控制台
  routers/term.py     远程终端接口
  analysis/watch.py   变量监视：后台批量读内存、J-Scope 流、环形缓冲、CSV 记录
  analysis/jscope.py  J-Scope RTT 格式解析（t4/i2/u1/f4…，时间戳回绕）
  analysis/memmap.py  内存布局：段 / 符号 / 源文件、区域占用、热路径、地址反查、快照与对比
  routers/analysis.py 数据分析接口（监视、内存布局、实验记录）
  services/sync.py    数据同步客户端：拉取 / 推送、冲突、墓碑、服务器恢复检测、后台定时同步
  services/removal.py 删除项目 / 需求 / 实验（页面删除和远程删除共用，记墓碑）
  routers/sync.py     同步配置、立即同步、冲突处理接口
backend/launcher.py   免安装版入口（找端口、打开浏览器、--smoke 自检）
packaging/            PyInstaller 配置、Windows 打包脚本、给用户的 README.txt
sync_server/          VPS 上的同步服务 wb-sync（FastAPI + SQLite，令牌鉴权、历史版本、在线备份、安装包下载）
deploy/vps/           部署说明 DEPLOY.md、systemd 单元、安装脚本
  services/envcheck.py 环境检测：找工具、版本、全盘搜索、AI 中转 / J-Link / 远程仓库连通性
  routers/env.py      环境页接口（指定工具路径、AI 配置存到 data/settings.json）
frontend/src/
  components/Layout.tsx 侧栏 + 顶栏全局搜索
  components/RunLog.tsx agent 过程日志（实现 / 测试共用）
  pages/              Overview / Projects / Requirements / Source / Builds / Tests / Releases / Knowledge / Toolbox / Assistant / Can / Replay / Terminal / Analysis
  kb/                 知识库：topics（学习路线）、plot（SVG 曲线图组件）、四个交互图
  toolbox/            工具箱：crc / canTiming / scopeCore（纯逻辑，有测试）和各工具界面
  components/Markdown.tsx Markdown + KaTeX 渲染（lib/markdown.ts 转换公式分隔符）
  lib/termBuffer.ts   终端纯逻辑：ANSI 解析、行缓冲、十六进制行、按键序列、快捷命令（有测试）
  analysis/           数据分析：watchBuffer（监视缓冲、min/max 抽样，有测试）、LiveChart（canvas 实时曲线）、Watch / Experiments / Memory 页签
frontend/tests/       工具箱纯逻辑的回归测试
```

## 许可证

MIT，见 [LICENSE](LICENSE)。仓库里的示例（变量名、电机参数、内存布局、测试用 EDS）都是通用示例，不对应任何具体产品。
