# DSH 云服务器远程穿透 (dsh-cloud-tunnel)

通过任意拥有固定公网 IP 的 Linux 云服务器建立 SSH 反向穿透隧道，配合服务端 **Nginx + mTLS 双向证书校验**，将 DeepSeek Harness (DSH) 官方 WebUI 安全、免密地转发到移动端。手机统一经云服务器 mTLS 隧道访问，本地网桥只监听 `127.0.0.1`。

---

## 📦 仓库结构

- `index.js` / `client.js` / `package.json` / `cordis.patch.yml`：DSH 桌面端插件（本地 HTTP/WebSocket 网桥 + SSH 反向隧道守护 + WebUI 管理面板 + 手机配对码生成）
- `android_source_code/`：配套 Android 客户端源码（原生 `WebView` + 内置 `.p12` mTLS 证书管理，统一经云服务器 mTLS 隧道访问）

---

## 🌟 核心特性

1. **通用云端支持**：任意 Linux 服务器（Ubuntu / Debian / Alibaba Cloud Linux 等）均可部署。
2. **SSH 私钥登录**：仅支持 **私钥文件**（如 `~/.ssh/id_rsa`）登录，不再支持账号密码；建议在服务器上对 SSH `22` 端口配置固定源 IP 白名单。
3. **零信任双层鉴权**：
   - **公网侧**：Nginx mTLS 双向证书校验，仅允许持有对应 `.p12` 客户端证书的设备完成 TLS 握手；
   - **网桥侧**：固定仅监听 `127.0.0.1`（外部不可见）；所有 HTTP / WebSocket 请求都必须通过强随机 `Bridge Token`（及 `HttpOnly; SameSite=Lax` 会话 Cookie）鉴权，并严格校验 `Host`、`Origin`、`Sec-Fetch-Site`，禁用通配 CORS 与 Private Network Access。
4. **动态端口透明桥接**：自动追踪 DSH 每次启动绑定的随机本地端口，桥接到本地网桥端口（默认 `58000`），仅在网桥鉴权与同源校验全部通过后，才附上插件自己的内部凭据（每次接上 DSH 都重新生成、只在内存里），由插件注册到 DSH 的登录校验器放行。
5. **统一云端隧道**：手机统一经 `https://<域名>:<公网端口>` 走云服务器 mTLS 隧道访问（Wi-Fi 与 4G/5G 均如此），断线重连后保留当前 WebUI 路径；本地网桥只监听 `127.0.0.1`，不对局域网开放。
6. **无感生命周期守护**：随 DSH 启动/关闭自动拉起或清理 SSH 隧道进程，断网唤醒后自动重连。

---

## 🖥️ PC 端插件安装与配置

### 1. 安装插件到 DSH

需要 **DSH 0.3.0-rc.1 或更新版本**（在 0.3.0-rc.4 上实测过，rc.1 只核对过接口）；更旧的 DSH 请用插件 v1.4.1（提交 `ff57245`）。

> ⚠️ **以前在 Windows 上用本地链接装过本插件的，先摘掉链接，再从 GitHub 安装。** 否则 DSH 安装时会顺着链接，把它指向的整个本地目录（包括 `.git`）清空，或者卡约 2 分钟后失败。先在 DSH 里移除插件也没用，链接还会留着。
>
> 1. 先把本地目录提交并推送，或者另外备份一份。
> 2. 查插件目录是不是链接。命令里是默认位置，设过环境变量 `DSH_HOME` 或用别的配置档的，换成你的实际路径：
>
>    ```bat
>    cmd /c dir /AL "%USERPROFILE%\.dsh\profiles\desktop\node_modules" | findstr /I dsh-cloud-tunnel
>    ```
>
>    - 显示一行带 `<JUNCTION>` 或 `<SYMLINKD>` 的：是链接，继续第 3 步。
>    - 没有这一行，或提示「找不到文件」（File Not Found）：不是链接，可以直接安装。
>    - 提示「系统找不到指定的路径」（The system cannot find the path specified）或别的错误：没查成，**先找到实际路径再查一遍，不要直接安装**。
> 3. 摘链接。只删链接本身，不动它指向的文件；不要加 `/s`：
>
>    ```bat
>    cmd /c rmdir "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-cloud-tunnel"
>    ```
> 4. 重跑第 2 步，确认那一行没了，再安装。

**方式 A：从 GitHub 直接安装（推荐）**

在命令行运行（或在 DSH 的「插件」页从 GitHub 安装）：

```sh
dsh plugin --profile desktop add github:Catsbe/dsh-cloud-tunnel
```

DSH 开着也能装，几秒后自动生效，不用重启。

**方式 B：本地开发调试安装**

用 `link:` 直接链接到本地仓库，改完代码不用重装：

```sh
dsh plugin --profile desktop add link:C:/path/to/dsh-cloud-tunnel
```

### 2. 配置文件示例
插件运行后会在 `~/.dsh/cloud-tunnel-config.json` 生成配置（也可以直接在 DSH 左下角「云服务器远程穿透」弹窗中可视化填写）：

```json
{
  "enabled": false,
  "serverHost": "your-server-ip-or-domain",
  "serverPort": 22,
  "serverUser": "root",
  "authType": "key",
  "keyPath": "~/.ssh/id_rsa",
  "remotePort": 58001,
  "localPort": 58000,
  "publicUrl": "https://dsh.example.com:8443",
  "autoStart": true,
  "bridgeToken": "自动生成的 256-bit 随机令牌"
}
```

---

## ☁️ 云服务器部署

在全新 Linux 服务器上，点击插件面板中的 **「📜 配置脚本」** 按钮复制自动生成的初始化脚本并运行，即可完成：
1. 自动识别包管理器并安装 Nginx 与 OpenSSL（支持 `apt-get` / `dnf` / `yum`，覆盖 Ubuntu / Debian / Alibaba Cloud Linux / RHEL 系）；要求 OpenSSH ≥ 7.8、OpenSSL ≥ 1.1.1，安装任何软件之前先检查 OpenSSH 和已装的 OpenSSL（没装的 OpenSSL 装完立即检查），CentOS 7 / Ubuntu 18.04 / Alibaba Cloud Linux 2 会在开头直接报错退出；
2. 生成私有 CA（`/etc/nginx/dsh_mtls/ca.crt`）与手机端证书（`/etc/nginx/dsh_mtls/dsh-client.p12`，密码经 `P12_PASS` 环境变量传递、不出现在命令行参数中，未设置时自动随机生成并在脚本末尾输出）；
3. 配置 Nginx mTLS 双向校验与 WebSocket 反向代理到 `127.0.0.1:<remotePort>`，配置文件固定为 `/etc/nginx/conf.d/dsh_cloud_tunnel.conf`（换端口重跑会自动清掉旧版本留下的 `dsh_<端口>.conf`，只认引用了 `dsh_mtls/ca.crt` 的文件）；`nginx -t` 写入后立即校验，reload 之后再确认公网端口确实由 nginx 监听、`error.log` 没有新增 `[emerg]`，**任一失败都会撤销本次 Nginx 配置（放回原有配置）并退出 1**，不会把坏配置留在 `conf.d` 里导致下次 Nginx 起不来；
4. 创建专用隧道账号 `dshtunnel`（`nologin`，不可交互登录），其 `authorized_keys` 只允许 `127.0.0.1:<remotePort>` 这一条远程转发并禁止本地转发；脚本优先内置面板所填私钥对应的 `.pub` 公钥，找不到时要求先设置环境变量 `TUNNEL_PUBKEY`（电脑上的 SSH 公钥内容）；
5. 配置 `sshd` 心跳（`sshd -t` 校验，失败自动撤销）；自动放行 ufw / firewalld 端口；检测到手写 nftables 规则在 input 链有 reject/drop 兜底且没放行公网端口时，**只提示、不自动改防火墙**，结尾给出手动登记步骤；SELinux 为 Enforcing 时自动打开 `httpd_can_network_connect` 并给非 443 公网端口打 `http_port_t` 标签；nginx 设为开机自启。

脚本运行完成后，**请在 DSH 面板把「服务器用户名」从 `root` 改为 `dshtunnel`**，确认隧道能连通后再考虑禁止 root 远程登录——这样电脑上的私钥不再等于服务器 root 权限。

> **安全建议**：
> - 请在云厂商控制台安全组及本机防火墙（脚本已自动处理 `ufw` / `firewalld`；手写 nftables 等其他防火墙需手动放行，脚本检测到 nftables 兜底规则时会提示）中放行你的公网 mTLS 端口（如 `8443/tcp`）。两层都要登记，并用不在白名单里的网络（如手机 4G/5G）实测。
> - 若服务器同时运行重要业务，建议对 SSH `22` 端口配置固定源 IP 白名单。

---

## 📱 Android 端构建

进入 `android_source_code/` 目录查看 [android_source_code/README.md](android_source_code/README.md)，按说明配置环境或直接运行 `.\build_apk.ps1` 编译安装包。

---

## 📝 更新日志

### v1.5.0

**适配 DSH 0.3（不再支持更旧的 DSH）**
- 修复升级到 DSH 0.3 后插件不能用：面板显示「状态未知 / 无法获取隧道实时状态」，所有按钮都报 503。原因是新版 DSH 把登录校验拆成了独立服务，插件没有声明要用它。
- 登录 DSH 改走官方扩展点：插件注册自己的登录校验器，用只在内存里的内部凭据（每次接上 DSH 都换新，插件停用或 DSH 重启后旧的立即作废），不再读取 DSH 的 `.credentials.yaml`、也不再自己签发 DSH 登录 Cookie。旧做法在新版里还会让手机每发一个请求，就往这个文件里多写一条登录记录。
- 云服务器和手机 App 都不用动：不用重跑配置脚本，不用重新扫码或重装 App。

**安全**
- 修复换 Bridge Token 踢不干净旧设备：以前只断开实时连接，旧设备还在路上的普通请求照样执行（比如改设置），还可能拿到新令牌或新会话。现在换令牌时一并断开。这个问题以前的版本就有。
- DSH 重启期间，网桥不再把请求转发到 DSH 用过的旧端口。

**排错**
- 登录自检更严格：DSH 只要不认可插件的凭据（包括返回 503）就在日志里告警，不再记成「未知」；DSH 鉴权服务出错时，日志写明具体原因。

**开发**
- 新增 `npm run check:dsh`（在源码仓库里运行，安装后的插件目录里没有）：在本机安装的 DSH 里实跑一遍插件（临时配置，不影响正在用的 DSH，也不连云服务器）。DSH 升级后先跑它，就知道插件还能不能用。

### v1.4.1

只改服务器配置脚本和插件面板；**已经部署好、隧道正常的服务器不需要重跑脚本**，以后换端口或新装服务器时用新脚本即可。

**服务器脚本**
- Nginx 配置文件名固定为 `dsh_cloud_tunnel.conf`，不再按端口命名：换端口重跑时自动清掉旧版本留下的 `dsh_<端口>.conf`（只认本脚本生成的），避免旧端口残留导致 reload 静默失败、Nginx 重启时整个起不来。
- reload 之后确认公网端口确实由 nginx 监听、`error.log` 没有新增 `[emerg]`；失败时优先打印本次新增的 `error.log` 内容、撤销本次 Nginx 配置（放回原有配置）并退出 1，结尾横幅不再「假成功」。`nginx -t`、`sshd -t` 等任何一步中途失败，同样放回原有配置；nginx 原本没运行就不替你启动。
- 回滚时如果放回的旧配置本来就没生效（它的端口被别的程序占着），会明确告警并给出删除命令——留着它下次重启 nginx 会起不来，但脚本不替你删生产机上的文件。
- 检测主机防火墙的 input 链兜底 reject/drop（手写 nftables、iptables-nft）：没放行公网端口时提示，并在结尾按实际情况给出带成功标志的分步登记命令（nft insert / nft add / iptables），不自动改防火墙。已知局限：端口写在命名集合里会多提示一次，reject 写在 jump 过去的自定义链里会漏提示。

**插件面板**
- 「📜 配置脚本」每次展开都重新获取，保存配置后自动刷新，不再显示改端口之前的旧脚本。
- 新增「仅保存」按钮：只保存配置、不改变隧道开关，给新服务器生成脚本时不用先去连一台还没配置好的服务器。

### v1.4.0

**不兼容变更（升级前必读）**
- **移除局域网直连**：本地网桥固定只监听 `127.0.0.1`，手机统一经云服务器 mTLS 隧道访问；配置项 `lanDirectEnabled` 与接口 `/api/cloud-tunnel/lan-toggle` 已删除，旧配置会自动清理。
- **移除 SSH 密码登录**：只支持私钥；旧配置里的密码会被自动删除。服务器侧改用专用隧道账号 `dshtunnel`（重新运行面板生成的配置脚本后，在面板把服务器用户名改为 `dshtunnel`）。
- **Android 客户端 4.1.0**：改为单设备、只走公网；签名改为固定的标准调试密钥，首次安装需先卸载旧版并重新扫码配对。

**安全**
- 管理接口「拿不准就拒绝」：DSH 鉴权服务缺失、返回无法识别的结果或抛异常时一律 503；Host / Origin / 跨站检查始终执行；POST 只接收 `application/json`。
- 服务器地址与用户名做格式校验，防止被 ssh 当作命令行选项；ssh 使用独立的 `~/.dsh/cloud-tunnel-known_hosts`。
- 换令牌、改端口、网桥重建时立即断开所有已建立的 WebSocket。
- 服务器脚本：`umask 077`、证书密码不再出现在命令行参数、自签证书带 subjectAltName（公网地址是 IP 时用 `IP:`）、隧道账号只允许转发一个端口并禁止本地转发。
- 本地网桥没在监听时（例如 58000 被其他程序占用）不启动 SSH 隧道，避免云端流量和 Token 被转给占用端口的程序；面板显示原因，网桥重试成功后自动连接。
- 管理接口只接受 JSON 对象请求体，其他内容立即返回 400；DSH 鉴权返回的拒绝状态码不在 400–599 时一律按 503 处理。

**稳定性**
- 域名解析失败（开机 / 唤醒时网络未就绪）改为退避重试；网桥端口被占时按 2/4/8/16/30 秒重试；DSH 内部端口变化时网桥自动跟随；孤儿 ssh 清理超时放宽到 10 秒。
- DSH 登录格式自检：启动时（以及网桥端口被占后靠重试、改端口或手动重连才起来时）确认 DSH 认可插件签发的登录凭证，不兼容时面板显示红色提示，并会重新读取 DSH 密钥后重试；可手动调用 `POST /api/cloud-tunnel/self-check`。
- 网桥的启动、重建、关闭改为串行执行，连续保存配置不会留下多余的监听端口。
- 服务器脚本兼容 Ubuntu 22/24、Debian 12 自带的 Nginx（去掉 `http2 on;`），支持 apt-get / dnf / yum，Nginx 与 sshd 配置校验失败会自动回滚并退出。
- 服务器脚本支持 RHEL 系（Rocky / Alma / RHEL / Alibaba Cloud Linux 3）：Nginx 设为开机自启，自动处理 SELinux（`httpd_can_network_connect`、非 443 端口的 `http_port_t` 标签）和 firewalld；OpenSSH 低于 7.8 或 OpenSSL 低于 1.1.1 时在安装任何软件之前直接报错退出；`UsePAM no` 的服务器上隧道账号也能用密钥登录。
- SSH 主机密钥变化时，提示里写明要清理的是插件自己的 `cloud-tunnel-known_hosts`（按实际 DSH_HOME 给出完整路径）。

**日志**
- 新增落盘日志 `~/.dsh/logs/dsh-cloud-tunnel.log`（1MB 轮转、保留 3 份、本地时间带时区）：启动版本、网桥与 SSH 状态、自检结果、登录审计（经隧道的请求记录手机真实 IP）；Token、Cookie、密钥自动打码。
- Android 客户端日志在应用私有目录，菜单「☰ → 导出诊断日志」可导出。

**开发**
- 新增 `npm test`（Node 自带测试框架，模拟 DSH 运行，无需安装到 DSH）。

### v1.3.0

- **默认开启局域网直连**：新配置 `lanDirectEnabled` 默认 `true`，已有配置缺少该字段时同样视为开启，同一 Wi-Fi 下扫码即可使用。
- **修复「需要点击两次才能开启云端中转」**：控制面板的「保存并连接」现在会一次性保存配置并启动 SSH 隧道；开关状态以运行时 `config.enabled` 为准，避免连接中/重试状态下反向切换。
- **真实 SSH 端口转发确认**：通过 OpenSSH `DEBUG1` 日志中的 `remote forward success` 判定连通，替代原先 3.5 秒盲等；15 秒未完成转发会判定超时并重试，认证脚本只在隧道就绪或退出后清理。
- **失败退避与防封禁**：认证失败、域名解析失败、主机密钥变更等确定性错误不再自动重试；网络抖动与端口占用采用 5s→10s→20s→40s→60s 指数退避。
- **孤儿进程清理**：除 PID 文件外，按精确的 `-R 127.0.0.1:<remotePort>:127.0.0.1:<localPort>` 命令行特征清理残留 SSH 进程，避免云服务器端口被长期占用。
- **本地网桥健壮性**：独立上报 `bridgeActive` / `bridgeError`，网桥端口被占用时不会误报隧道已连通；补充 HTTP/WebSocket 连接关闭时的上游清理。
- **管理接口鉴权**：`/api/cloud-tunnel/*` 统一走 DSH `connection.admit` 鉴权，并在回退路径校验 Host / Origin / `Sec-Fetch-Site`，防止本地 CSRF 与令牌泄露。
- **局域网开关独立**：新增 `/api/cloud-tunnel/lan-toggle`，切换局域网直连不再提交整份未保存表单，也不会打断正在运行的云端隧道。
- **DSH 凭据解析**：支持 `$DSH_HOME`，并优先匹配 `client-connection/browser-session` 的签名密钥，避免误读其他凭据。
- **设置页体验**：设置中的「云端远程穿透」改为状态摘要卡片，点击打开完整控制面板；支持按 `Esc` 关闭弹窗，并补充复制失败回退与接口错误提示。
