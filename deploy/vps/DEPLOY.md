# 工作台同步服务（wb-sync）VPS 部署说明

读者：负责在 VPS 上部署的人（通过 SSH 登录 VPS，用 Cloudflare Tunnel 对外提供 HTTPS）。
目标：在你的子域名（下文用 `wb.example.com` 代替，换成自己的）上提供工作台的数据同步服务和免安装包下载。

> **不要把任何密钥写进仓库、聊天记录、工单或部署日志。** 设备令牌只在 VPS 上生成，写到权限 600 的文件里，由使用者本人 SSH 上去取。本服务不需要任何 API Key、GitHub 凭据或数据库密码。

---

## 1. 这个服务是什么、存什么

各台电脑上的工作台（Windows 免安装版 / Mac 开发版）通过 HTTPS 和它同步三类数据：

| 同步 | 不同步（只留在各自电脑上） |
|---|---|
| 项目设置（名称、构建命令、产物路径、J-Link 设备名、内存区域、实验开关来源…） | 源代码、diff、git 仓库 |
| 需求 / 缺陷（标题、描述、验收标准、优先级、状态） | 构建日志、agent 运行记录、测试报告、CAN / 终端 / 监视记录 |
| 实验记录（固件提交号、开关、测量值、结论、笔记） | 本机字段：仓库路径、J-Link 序列号、硬件后端 |
| | AI 中转的 API Key、同步令牌本身 |

- 只给工作台后端调用，不是给浏览器用的网页（`/download/` 除外）。没有 CORS，没有 API 文档页面。
- 鉴权：每台电脑一个令牌（`Authorization: Bearer wbs_...`），服务器只存 SHA-256；可单独吊销。同一 IP 10 分钟内鉴权失败 20 次会被暂时拒绝（按 Cloudflare 传来的 `CF-Connecting-IP` 计）。
- 并发：乐观锁。两台电脑改了同一条数据时，后同步的那台会看到冲突，由人在工作台里选保留哪个；服务器的 `history` 表保留每一个历史版本。
- 依赖：Python 3（Debian 13 自带 3.13）+ `fastapi`、`uvicorn`、`pydantic`（版本锁定在 `sync_server/requirements.txt`）。数据库是 SQLite 单文件。

## 2. 部署清单

| 项目 | 值 |
|---|---|
| 程序目录 | `/opt/wb-sync`（`wb_sync/` 代码 + `venv/`，属主 root） |
| 数据目录 | `/var/lib/wb-sync`（属主 `wbsync`，权限 750） |
| ├ 数据库 | `/var/lib/wb-sync/sync.db`（+ `-wal`、`-shm`，WAL 模式） |
| ├ 备份 | `/var/lib/wb-sync/backups/sync-YYYYmmdd-HHMMSS.db`（每天一份，保留 30 份） |
| ├ 下载 | `/var/lib/wb-sync/downloads/`（放免安装包 zip 和 .sha256） |
| └ 令牌交接 | `/var/lib/wb-sync/tokens/`（临时放新生成的令牌，取走后删除） |
| 运行用户 | `wbsync`（系统用户，无登录 shell） |
| 服务 | `wb-sync.service`（常驻），`wb-sync-backup.timer` → `wb-sync-backup.service`（每天 03:30 左右） |
| 监听 | **只监听 `127.0.0.1:8710`**，不对外开端口，只由本机的 cloudflared 访问 |
| 配置文件 | `/etc/wb-sync.env`（无密钥，见下） |
| 命令行 | `/usr/local/bin/wb-sync`（以 wbsync 用户运行 `python -m wb_sync`，需 root） |
| 公网入口 | Cloudflare Tunnel：`wb.example.com` → `http://127.0.0.1:8710` |
| 日志 | `journalctl -u wb-sync`（访问日志不含令牌：令牌只在请求头里） |

环境变量（`/etc/wb-sync.env`）：

```
WB_SYNC_DATA=/var/lib/wb-sync     # 数据目录
WB_SYNC_HOST=127.0.0.1            # 监听地址，保持 127.0.0.1
WB_SYNC_PORT=8710                 # 端口；被占用时改这里，并同步改 Tunnel 的指向
WB_SYNC_TRUST_CF=1                # 按 CF-Connecting-IP 识别客户端（经 Tunnel 时必须为 1）
```

接口一览（全部经 HTTPS）：

| 路径 | 鉴权 | 用途 |
|---|---|---|
| `GET /healthz` | 无 | 健康检查，返回 `{"ok":true}` |
| `GET /api/v1/whoami` | Bearer | 确认令牌对应的设备名 |
| `GET /api/v1/pull?since=&limit=` | Bearer | 拉取变更 |
| `POST /api/v1/push` | Bearer | 推送变更（单次请求 ≤ 8 MB，单条 ≤ 256 KB，≤ 500 条） |
| `GET /api/v1/history/{kind}/{uid}` | Bearer | 某条数据的历史版本 |
| `GET /download/`、`/download/{文件}` | Basic（用户名任意，密码 = 设备令牌）或 Bearer | 下载免安装包 |

## 3. 首次部署

### 3.1 把文件传到 VPS

在有 workbench 仓库的电脑上（只需要 `sync_server/` 和 `deploy/vps/` 两个目录，不含任何业务代码）：

```bash
cd <workbench 仓库目录>
git archive --format=tar.gz -o /tmp/wb-sync-deploy.tgz HEAD sync_server deploy/vps
scp /tmp/wb-sync-deploy.tgz <vps>:/tmp/
```

在 VPS 上：

```bash
sudo mkdir -p /root/wb-sync-src && sudo tar xzf /tmp/wb-sync-deploy.tgz -C /root/wb-sync-src
```

### 3.2 先确认端口空闲

```bash
ss -ltnp | grep ':8710 ' || echo "8710 空闲"
```

被占用：换一个端口，改 `deploy/vps/wb-sync.env` 里的 `WB_SYNC_PORT`（首次安装会拷到 `/etc/wb-sync.env`），后面 Tunnel 也指向新端口。

### 3.3 安装并启动

```bash
sudo bash /root/wb-sync-src/deploy/vps/install.sh
```

脚本会：装 `python3 python3-venv curl` → 建 `wbsync` 用户和目录 → 拷程序到 `/opt/wb-sync`、建 venv、按锁定版本装依赖 → 装 `/etc/wb-sync.env`（已存在则不覆盖）、`/usr/local/bin/wb-sync`、三个 systemd 单元 → 启动服务并启用备份定时器 → 本机请求 `/healthz`。可以重复运行（升级也用它）。

> 这个脚本在开发机上做过语法检查（bash -n、shellcheck），程序本身在 Python 3.13 的干净 venv 里按同样步骤验证过；**还没在真实 Debian 13 上跑过**，第一次运行请留意输出。

验证：

```bash
systemctl is-active wb-sync                       # active
curl -s http://127.0.0.1:8710/healthz             # {"ok":true}
ss -ltnp | grep 8710                              # 只能是 127.0.0.1:8710，不能是 0.0.0.0
systemctl list-timers wb-sync-backup.timer        # 有下一次执行时间
```

### 3.4 Cloudflare Tunnel：新增 `wb.example.com`

用现有的 Tunnel，增加一条公网主机名，指向 `http://127.0.0.1:8710`。按现有 Tunnel 的管理方式选一种：

**A. 在 Cloudflare 控制台管理的 Tunnel（remotely-managed）**
Zero Trust → Networks → Tunnels → 选现有 Tunnel → Public Hostname → Add：
- Subdomain `wb`，Domain `example.com`，Path 留空
- Service：Type `HTTP`，URL `127.0.0.1:8710`
- 其他保持默认。保存后 DNS 记录会自动生成。

**B. 本地配置文件管理的 Tunnel（`/etc/cloudflared/config.yml` 之类）**
在 `ingress:` 里、**最后那条兜底规则（`service: http_status:404`）之前**加：

```yaml
  - hostname: wb.example.com
    service: http://127.0.0.1:8710
```

然后：

```bash
cloudflared tunnel ingress validate                      # 校验配置（按实际的 --config 路径）
cloudflared tunnel route dns <现有 tunnel 名或 ID> wb.example.com
sudo systemctl restart cloudflared
```

Cloudflare 侧注意：
- **不要给 `wb.example.com` 开 Cloudflare Access（Zero Trust 登录页）**：工作台后端是程序调用，过不了浏览器登录页。服务自己有令牌鉴权。如果一定要开，需要给 `/api/*`、`/healthz` 设 Bypass 策略。
- 不需要缓存规则：服务对所有响应返回 `Cache-Control: no-store`，Cloudflare 不会缓存（下载的 zip 也不会被缓存）。
- 默认的 Bot Fight Mode / 安全级别如果拦了工作台的请求（返回 403 质询页），给这个主机名放行。

验证（任意能上网的电脑）：

```bash
curl -s https://wb.example.com/healthz           # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' https://wb.example.com/api/v1/whoami   # 401（没带令牌，正常）
```

### 3.5 生成设备令牌（每台电脑一个）

建议由使用者本人 SSH 上去执行；如果由别人代为部署，**只用 `--out` 写文件，不要让令牌出现在终端输出或任何记录里**：

```bash
sudo wb-sync token add office-pc --out /var/lib/wb-sync/tokens/office-pc.txt
sudo wb-sync token add home-mac   --out /var/lib/wb-sync/tokens/home-mac.txt
sudo wb-sync token list           # 只列设备名、创建 / 最后使用时间、最后 IP，不显示令牌
```

使用者取令牌（本人在自己的 SSH 会话里）：

```bash
sudo cat /var/lib/wb-sync/tokens/office-pc.txt    # 复制到那台电脑工作台的「环境 → 数据同步 → 令牌」
sudo shred -u /var/lib/wb-sync/tokens/office-pc.txt
```

吊销（电脑丢失、令牌泄露）：`sudo wb-sync token revoke office-pc`，再给它生成一个新名字的令牌（设备名不能重复）。

### 3.6 在各台电脑上启用

工作台 →「环境」→「数据同步」：
- 同步服务地址：`https://wb.example.com`
- 令牌：上一步取到的
- 保存 → 测试连接（显示设备名即正常）→ 立即同步；需要时勾选「自动同步」。

第一台电脑（已有数据的 Mac）先同步，把现有项目和需求推上去；其他电脑再同步拉下来，然后在「项目」里把仓库路径改成本机路径。

## 4. 免安装包下载

Windows 免安装包由 GitHub Actions 打包（仓库 `<owner>/<repo>`，workflow `package-windows`）。有的电脑访问不了 GitHub，所以放到 VPS 上下载。**不要在 VPS 上放 GitHub 凭据**，由有 GitHub 权限的电脑取下来再传：

```bash
# 在有 gh 登录的电脑上
gh run list -R <owner>/<repo> --workflow package-windows --limit 3
gh run download <run-id> -R <owner>/<repo> -D /tmp/wb-pkg
scp /tmp/wb-pkg/workbench-win64/workbench-win64-*.zip* <vps>:/tmp/
# 在 VPS 上
sudo install -o wbsync -g wbsync -m 644 /tmp/workbench-win64-*.zip /tmp/workbench-win64-*.zip.sha256 /var/lib/wb-sync/downloads/
```

这些电脑用浏览器打开 `https://wb.example.com/download/`，登录框里用户名随便填、密码填这台电脑的令牌。下载后核对 SHA-256（PowerShell：`Get-FileHash .\workbench-win64-xxx.zip`）。旧版本的 zip 可以直接删掉。包大约 230 MB（解压后约 480 MB，其中 agent 运行程序约 400 MB）。

## 5. 备份与恢复

- 自动：每天 03:30 左右在线备份（SQLite backup API，不停服务）到 `/var/lib/wb-sync/backups/`，保留最近 30 份。
- 手动：`sudo wb-sync backup`。
- 查看：`ls -lh /var/lib/wb-sync/backups/`、`systemctl status wb-sync-backup.service`。
- **异地备份（建议）**：由使用者的电脑定期**拉取**（VPS 上不放其他服务器的凭据），例如在 Mac 上：
  `rsync -a <vps>:/var/lib/wb-sync/backups/ ~/Backups/wb-sync/`（需要能读该目录的 SSH 账号）。
- 恢复：

  ```bash
  sudo systemctl stop wb-sync
  sudo -u wbsync cp /var/lib/wb-sync/sync.db /var/lib/wb-sync/sync.db.before-restore
  sudo rm -f /var/lib/wb-sync/sync.db-wal /var/lib/wb-sync/sync.db-shm
  sudo install -o wbsync -g wbsync -m 640 /var/lib/wb-sync/backups/sync-YYYYmmdd-HHMMSS.db /var/lib/wb-sync/sync.db
  sudo systemctl start wb-sync
  ```

  恢复后，各台电脑下次同步时会发现服务器的序号变小了（工作台里显示为一次「服务器数据被恢复」），自动把本机数据和服务器逐条对齐：内容相同的直接对上，本机比备份新的推上去，两边不一样的列为冲突让人选。不会静默丢数据。
- 单条数据被误改 / 误删：服务器 `history` 表里有所有版本，可以按需找回（`GET /api/v1/history/{kind}/{uid}`）。

## 6. 升级

```bash
# 开发电脑上重新打包 sync_server + deploy/vps，传到 VPS 后：
sudo rm -rf /root/wb-sync-src && sudo mkdir -p /root/wb-sync-src && sudo tar xzf /tmp/wb-sync-deploy.tgz -C /root/wb-sync-src
sudo bash /root/wb-sync-src/deploy/vps/install.sh       # 不动 /etc/wb-sync.env 和数据
curl -s http://127.0.0.1:8710/healthz
```

升级前可以先 `sudo wb-sync backup`。

## 7. 运维速查

| 要做的事 | 命令 |
|---|---|
| 状态 / 日志 | `systemctl status wb-sync`、`journalctl -u wb-sync -n 200 --no-pager` |
| 数据统计 | `sudo wb-sync stats` |
| 设备列表 | `sudo wb-sync token list` |
| 重启 | `sudo systemctl restart wb-sync` |
| 停用某台电脑 | `sudo wb-sync token revoke <设备名>` |
| 卸载 | `systemctl disable --now wb-sync wb-sync-backup.timer`；删 `/etc/systemd/system/wb-sync*`、`/usr/local/bin/wb-sync`、`/opt/wb-sync`、`/etc/wb-sync.env`；数据目录 `/var/lib/wb-sync` 确认备份后再删；删 Tunnel 的公网主机名 |

常见问题：
- 公网访问 502：服务没起来或端口不对 → `systemctl status wb-sync`，核对 Tunnel 指向的端口和 `/etc/wb-sync.env` 一致。
- 工作台提示「令牌无效或已吊销」：`sudo wb-sync token list` 看设备状态；令牌复制时多了空格 / 换行也会这样。
- 返回 429：某个 IP 连续鉴权失败，10 分钟后自动恢复；检查是不是有电脑填了旧令牌。
- 返回 403 / HTML 质询页：Cloudflare 安全设置拦了，见 3.4。

## 8. 验收清单

- [ ] `systemctl is-active wb-sync` = active，`wb-sync-backup.timer` 已启用
- [ ] `ss -ltnp` 显示只监听 `127.0.0.1:8710`
- [ ] `https://wb.example.com/healthz` 返回 `{"ok":true}`；`/api/v1/whoami` 不带令牌返回 401
- [ ] 至少一台电脑在工作台里「测试连接」显示正确的设备名，「立即同步」成功
- [ ] `sudo wb-sync backup` 生成了备份文件
- [ ] `/var/lib/wb-sync/tokens/` 里没有遗留的令牌文件
- [ ] 仓库、聊天记录、部署日志里没有出现任何 `wbs_` 开头的令牌
