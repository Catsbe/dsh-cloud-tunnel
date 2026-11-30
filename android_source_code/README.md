# DSH 云端直连 4.1 (DSH-Cloud) · Android 客户端

包名 `com.deepseek.dshcloud`。无第三方依赖的原生 `WebView` 外壳：把一台电脑上的 DSH WebUI，经「云服务器 Nginx mTLS + SSH 反向隧道」安全地带到手机上。

> **4.1 起只连一台电脑、只走公网 https。** 局域网直连、`/24` 网段扫描、局域网/公网自动切换、多电脑设备中心均已移除（电脑端网桥只监听 `127.0.0.1`）。

## ⚠️ 从 4.0 升级：必须先卸载旧版

4.1 改用固定签名（见下文「签名」），与 4.0 每次随机生成的签名不同，系统不允许覆盖安装。请：

1. 卸载旧版「DSH 远控」；
2. 安装新版 APK；
3. 重新扫码配对、重新导入 `.p12` 证书（旧数据不会迁移）。

## 功能范围

1. **扫码 / 粘贴配对**：扫描电脑端「手机远程连接」面板的二维码，或粘贴 `dsh-tunnel://cfg?d=...` 配对码（JSON 字段 `name`、`wanUrl`、`token`；旧电脑多带的 `lanUrls`、`localPort` 会被忽略）。从外部链接、扫码、粘贴、网页内链接导入时**一律先弹确认框**，显示电脑名与公网主机名，确认后才保存；新码地址变了且没带令牌时会清空旧令牌，服务器变了会清除已固定的证书指纹。
2. **mTLS 客户端证书**：在「设置」里导入 `.p12` 文件（输入密码，文件 ≤ 5MB，保存在应用私有目录），或选择系统中已安装的证书。只向公网地址的 `host:port` 提供客户端证书。
3. **服务端证书指纹固定**：服务器证书受系统信任时直接连接；使用自签名证书（可能没有 SAN）时，首次连接弹窗显示 SHA-256 指纹，确认后固定。之后证书不受系统信任时只接受该指纹，指纹变化会拒绝连接并提示；如确实更换了证书，可在「设置」中清除已固定指纹后重新确认。
4. **网桥鉴权**：加载页面前先 `POST /_dsh_bridge_auth` 取会话 Cookie 写入 WebView，主文档请求同时带 `X-DSH-Bridge-Token` 头。
5. **连接恢复**：回到前台、系统默认网络恢复时，对公网地址做一次 `/_dsh_ping` 健康检查；失败显示带「重试」的提示层，成功且页面之前加载失败则按原路径重新加载（保留当前 WebUI 路径）。所有连接请求走同一入口，过期结果自动丢弃。
6. **安全加固**：令牌与 `.p12` 密码用 AndroidKeyStore 中不可导出的 AES-256-GCM 密钥加密后保存；禁止云备份与设备间迁移；禁止明文 HTTP、不信任用户安装的 CA；WebView 禁止混合内容与第三方 Cookie，摄像头等网页权限只授予公网地址同源页面。

## 诊断日志

- **位置**：应用私有目录 `files/logs/`（`/data/data/com.deepseek.dshcloud/files/logs/`），`app.log` 超过 1MB 轮转，保留 `app.log`、`app.1.log`、`app.2.log` 三份。
- **内容**：启动时间、版本号、Android 版本、设备型号、WebView 版本；连接/健康检查/鉴权结果；页面加载错误、HTTP 错误、SSL 错误、客户端证书请求；未捕获异常的完整堆栈；Android 11+ 还会记录系统保存的上一次异常退出原因（崩溃、ANR、低内存被杀等）。
- **脱敏**：令牌、`.p12` 密码、Cookie 值、`Authorization` / `X-DSH-Bridge-Token` 头、配对码内容都会打码，不会写进日志。
- **导出**：点右上角悬浮按钮「☰」→「📄 导出诊断日志」，选择保存位置，三份日志会按时间顺序合并成一个 `.txt` 文件。

## 构建

版本号的唯一来源是 `version.properties`（`versionCode` / `versionName`），`build_apk.ps1` 和 `app/build.gradle` 都从这里读取，`AndroidManifest.xml` 不写版本号。每次发版至少把 `versionCode` 加 1。

### 方式一：PowerShell 轻量化脚本（无需 Gradle 下载依赖）

前置要求：JDK 17+、`ANDROID_HOME`（已安装 `build-tools` 与 `platforms;android-34`）。

```powershell
cd android_source_code
.\build_apk.ps1
```

产物：`android_source_code\build-out\DSH-Cloud-V<versionName>.apk`（例如 `DSH-Cloud-V4.1.0.apk`）。

### 方式二：Android Studio / Gradle

用 Android Studio 打开 `android_source_code/` 目录编译调试。

## 签名

- **默认（未配置发布签名）**：使用 Android 标准调试密钥 `%USERPROFILE%\.android\debug.keystore`（别名 `androiddebugkey`，口令 `android`），不存在时脚本会用 `keytool` 按这套标准参数创建一次。每次构建签名一致，与 Android Studio 的调试签名也一致，后续版本可以直接覆盖安装。
- **发布签名（可选）**：复制 `signing.properties.example` 为 `signing.properties` 填入自己的 `.jks` 路径与口令，或设置环境变量 `DSH_KEYSTORE_PATH` / `DSH_KEYSTORE_PASS` / `DSH_KEY_ALIAS` / `DSH_KEY_PASS`（`signing.properties` 与 `*.jks` 已在 `.gitignore` 中）。配置了但文件不存在时脚本会直接报错，不会悄悄换成调试签名。
- 注意：调试密钥与发布密钥签出的 APK 互相不能覆盖安装，切换签名方式同样需要卸载重装。
