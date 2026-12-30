# 在 Windows 轻量服务器运行栖物

已有站点可在同一 HTTPS 地址的 `/qiwu/` 使用栖物。Caddy 复用现有 443 端口与证书，Node 只监听 `127.0.0.1:4180`。浏览器使用栖物组织账号登录，文件内容直接传输到 COS。

## 安装栖物

准备 Windows Server、系统级安装的 Node.js 22 或更高版本，以及运行中的 Caddy。使用公有 IP 证书的站点请沿用支持短周期证书的现有版本；示例已用 Caddy 2.11.9 验证。把仓库解压到版本暂存目录，例如 `C:\QiwuStage\release-01`。在服务器的管理员 PowerShell 中运行：

```powershell
Set-Location C:\QiwuStage\release-01
# 换成浏览器实际访问的 HTTPS 来源（可为已配置证书的公网 IP）。
.\deploy\install-windows.ps1 -Release release-01 -Origin https://studio.example.com -Mount /qiwu/ -DataDirectory C:\QiwuData
```

若首次执行被 Windows 标记为互联网下载文件，可在核对来源和脚本内容后运行 `Unblock-File -LiteralPath .\deploy\install-windows.ps1`。安装脚本编译资源，把程序放在 `C:\QiwuApp\releases\<版本>`，并创建开机任务 `Qiwu-Portal`，以系统内置的 LocalService 身份运行一个实例。安装完成时，脚本按公开 Host 向本机网关验证匿名会话接口。脚本只管理栖物的目录和计划任务。

`-Origin` 只含协议与主机（以及所需非默认端口）。`-Mount` 对应会话 Cookie 的有效路径，与其他应用共用站点时填 `/qiwu/`；独立域名时填 `/`。安装脚本将它们和数据目录分别提供给网关的 `QIWU_ORIGIN`、`QIWU_COOKIE_PATH` 和 `QIWU_DATA_DIR`。

选择新的专用数据目录，放在 Git、程序发布目录和其他应用的数据目录以外。安装时 NTFS ACL 仅授权 Administrators、SYSTEM 和 LocalService；LocalService 对程序目录只读，对数据目录可读写。Windows 计划任务需要能运行系统安装的 `node.exe`。

## 接入现有站点

1. 从现有服务或计划任务的启动参数确认 Caddy 可执行文件、配置文件和管理地址。先访问原站点并记录状态。将当前 Caddyfile 复制到**同一目录**的候选文件中，使相对 import 路径继续有效。
2. 将本版本的 `deploy\qiwu-route.caddy` 复制到 `C:\QiwuApp\releases\release-01\qiwu-route.caddy`。在候选配置中为目标 HTTPS 站点导入该文件，并把原应用的请求限制、反代和响应头原样移入兜底 `handle`。其他站点块、全局设置和本块原有的 TLS 证书配置保持原有层级。按现场配置合并；下面是目标块内的结构示例：

   ```caddyfile
   # 保留本 HTTPS 站点原有的 tls 和 encode 指令。
   import C:/QiwuApp/releases/release-01/qiwu-route.caddy
   handle {
       request_body {
           max_size 8KB
       }
       reverse_proxy 127.0.0.1:8000
       # 将原应用的 header 等专属处理放在这里。
   }
   ```

   共享站点对 `/qiwu` 返回 308，浏览器随后访问 `/qiwu/`。`handle_path` 去除该前缀后把请求交给栖物。路由还处理 OAuth 发现。若同一主机已有其他应用使用 `/.well-known/oauth-protected-resource` 或 `/.well-known/oauth-authorization-server`，请保留该应用的根路径映射，栖物可使用带 `/qiwu` 的发现路径。其余地址由原后端处理。

3. 先校验候选配置，再用热加载替换运行配置。以下示例使用默认管理地址。将示例路径换成第一步查到的实际路径，在 Caddy 原服务环境下运行，并保留当前 Caddyfile 的备份。

   ```powershell
   $caddy = 'C:\Caddy\caddy.exe'
   $active = 'C:\Caddy\Caddyfile'
   $candidate = $active + '.qiwu-candidate'
   $backup = $active + '.before-qiwu-' + (Get-Date -Format yyyyMMdd-HHmmss)
   Copy-Item -LiteralPath $active -Destination $backup -ErrorAction Stop
   & $caddy validate --adapter caddyfile --config $candidate
   if ($LASTEXITCODE -ne 0) { throw 'Caddy candidate validation failed' }
   & $caddy reload --adapter caddyfile --config $candidate
   if ($LASTEXITCODE -ne 0) { throw 'Caddy reload failed' }
   ```

4. 通过公网检查原应用的健康检查地址、栖物 `/qiwu/`、`/qiwu/api/org/session`（匿名返回 `{"user":null}`），以及服务器承载的其他网站。通过后，把**刚校验的同一文件**复制到原 Caddyfile 路径，使开机配置与运行配置一致。若启动配置持久化失败或验收失败，立即用下方回滚命令恢复。

   ```powershell
   # 验收通过后执行
   Copy-Item -LiteralPath $candidate -Destination $active -Force -ErrorAction Stop

   # 需要撤回时执行这三行
   & $caddy reload --adapter caddyfile --config $backup
   if ($LASTEXITCODE -ne 0) { throw 'Check Caddy admin address and backup configuration' }
   Copy-Item -LiteralPath $backup -Destination $active -Force -ErrorAction Stop
   ```

**独立域名。** 使用 `-Mount /` 安装，将 `deploy/Caddyfile.example` 中的 `{$QIWU_DOMAIN}` 替换为可解析到服务器且已获准使用的域名，将站点块合并到现有 Caddy 配置。仍由现有进程处理 443，并按同一办法校验、热加载及验收。设置项中的 COS 来源需与实际 HTTPS 来源一致。

### 登录和发信限流

Node 网关只监听回环地址。直接面向访客的本机反向代理必须覆盖 `X-Qiwu-Client`，避免把浏览器自行提交的值传给网关。仓库的 Caddy 示例已包含此设置。若使用直接面向访客的 Nginx，在栖物的反向代理位置加入 `proxy_set_header X-Qiwu-Client $remote_addr;`。如前面还有 CDN 或负载均衡器，先在代理层限定可信上游并还原访客地址，避免把整个代理当成一个用户。无法取得可信地址时，清空该头。栖物不会从 `X-Forwarded-For` 猜测访客地址。

在 Cloudflare Worker 中，栖物仅在运行时提供 `request.cf` 对象时使用平台的 `CF-Connecting-IP`。无可信地址时，密码登录按登录名、注册按规范化邮箱、验证码按收件邮箱独立限流。此时缺少按来源限制批量请求的能力，建议在入口设置独立的访问频率限制。全站发信预算仍按滚动 24 小时计算，直接发信与中转均保留费用保护。更换版本无需清空限流或验证码记录。

## 首次登录与 COS

首次启动自动在数据目录的 `.settings\initial-admin.txt` 保存随机初始密码。管理员在服务器本机查看该文件，使用账号 `admin` 登录，并按页面提示设置个人密码。部署系统也可在**栖物进程**启动时通过 `QIWU_BOOTSTRAP_PASSWORD` 提供符合密码策略的初始密码。此变量用于首次创建账号；启动任务不继承安装终端的临时变量。不要把初始密码、主密钥或连接凭据写入 Git。

注册后即可登录。用户创建组织或用组织码加入，组织可选择直接加入或由管理员审批。新服务器上的初始账号也要先创建或加入组织。管理员在当前组织管理成员、岗位和权限，并在「存储设置」绑定本组织的 COS。按页面显示的来源配置桶的 CORS，允许 GET、PUT，暴露 ETag。来源只含协议和主机。用小图片验证上传和预览，在浏览器网络面板确认文件字节发往 COS 域名。

## 邮箱验证码发件

云服务器从专用数据目录的 `.settings/mail.json` 或栖物进程环境读取 `QIWU_SMTP_HOST`、`QIWU_SMTP_PORT`、`QIWU_SMTP_USER`、`QIWU_SMTP_PASSWORD`、`QIWU_SMTP_FROM`。各项使用字符串，端口为 `465`，通过 TLS 连接邮件服务商。网易邮箱的密码字段使用客户端授权码。文件沿用数据目录的私有 ACL。更新配置后重启栖物任务。

已有私有 Sites 镜像可通过源站代发栖物验证码邮件。生成 32 个随机字节，Base64 编码后以 `QIWU_MAIL_RELAY_KEY` 保存在上述文件和镜像的托管密钥中。仅在镜像端配置 `QIWU_MAIL_RELAY_URL`，指向云服务器栖物挂载路径下的 `api/internal/verification-email`。两套账号目录各自独立。SMTP 邮箱授权码保存在云服务器。

### 邮件故障切换和维护

可在同一位置添加独立的备用发件账号，字段为 `QIWU_SMTP_BACKUP_HOST`、`QIWU_SMTP_BACKUP_PORT`、`QIWU_SMTP_BACKUP_USER`、`QIWU_SMTP_BACKUP_PASSWORD` 和 `QIWU_SMTP_BACKUP_FROM`。建议使用不同服务商，并验证两个发件地址均可投递。若主账号的配置不完整，程序会优先使用配置完整的备用账号。

Windows 上已使用 `mail.json` 的管理员可以在解压后的源码目录运行以下命令。先核对认证目标，再在隐藏输入框中填写专用密码。检查仅验证 TLS 和登录，不能证明收件箱已收到邮件。更新通过认证后会短暂重启栖物任务，启动检查失败会恢复原配置。

```powershell
.\deploy\configure-mail.ps1 -Action Check
.\deploy\configure-mail.ps1 -Action Renew
.\deploy\configure-mail.ps1 -Action Backup
.\deploy\configure-mail.ps1 -Action Primary
```

四个操作依次为检查现有账号、更新主邮箱授权码、配置备用账号和更换主账号。请单独运行需要的一项。单账号遇到 535 认证拒绝后，连续失败会依次暂停 1 分钟、2 分钟和 5 分钟，成功后重置。双账号模式下被拒的账号暂停 5 分钟。临时连接故障暂停 30 秒。仅在提交发件人之前遇到这些故障时尝试备用账号。一旦开始提交邮件，系统不会自动重发。监控服务端日志中的 `SMTP primary` 和 `SMTP backup` 告警，及时修复失效的账号。

## 备份、更新与回滚

安排维护窗口，在没有上传和文档编辑请求时停止 `Qiwu-Portal`。把整个 `QIWU_DATA_DIR`（含隐藏的 `.settings`、账号记录、加密配置与 `master.key`）备份到独立、受同级 ACL 或加密保护的位置；另存 `C:\QiwuApp\active.json`、栖物源码版本、Caddy 配置和引用的路由文件。确认备份可读取后重启栖物。COS 对象按桶的版本控制和备份策略管理。

更新时将新源码解压到新暂存目录，以新的 `-Release` 值重新运行安装脚本，沿用原 Origin、Mount 和数据目录。脚本先生成新版本，再单独切换栖物任务；上一个版本指针保存在 `C:\QiwuApp\previous.json`。本机健康检查失败会尝试切回上版。更改 Caddy 路由时另外按前述流程备份和验证。

新版本首次修改 Word 正文并保存时，文档会采用可复用分块的存储格式。如果必须回到早于该格式的版本，请先保全更新后的数据和文档，并使用与旧版相容的数据备份。常规前端更新可继续使用兼容当前存储格式的服务端。

如果新版本上线后需要手动回滚，在管理员 PowerShell 中运行：

```powershell
if (-not (Test-Path C:\QiwuApp\previous.json)) { throw 'No previous release recorded' }
Stop-ScheduledTask -TaskPath '\' -TaskName Qiwu-Portal
Copy-Item -LiteralPath C:\QiwuApp\previous.json -Destination C:\QiwuApp\active.json -Force -ErrorAction Stop
Start-ScheduledTask -TaskPath '\' -TaskName Qiwu-Portal
```

检查栖物会话接口和原站点的健康状态。恢复数据备份时先停栖物任务，保全当前数据副本，将同一批次的数据与密钥一起还原并核对 NTFS ACL，再启动栖物。首次部署若需撤回，将 Caddy 切回上线前的备份，停止并禁用 `Qiwu-Portal`；数据目录可保留以供复查。
