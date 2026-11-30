package com.deepseek.dshcloud;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.security.KeyChain;
import android.util.TypedValue;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Date;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 单台电脑、只走公网 https mTLS 的 WebView 外壳。
 * 连接/重连统一走 {@link #requestConnect}；WebView 安全回调在 {@link WebViewConfigurator}；
 * 配对导入在 {@link PairingImporter}；证书与指纹在 {@link ClientCertManager}。
 */
public class MainActivity extends Activity implements ConnectionManager.Host, WebViewConfigurator.Host,
        ConfigOverlayHelper.Host, QrScannerController.Listener, PairingImporter.Callback, StatusOverlay.Actions {

    private static final String TAG = "Main";
    private static final int REQ_PICK_P12 = 1001;
    private static final int REQ_WEB_FILE_CHOOSER = 1003;
    private static final int REQ_WEB_CAMERA = 1004;
    private static final int REQ_SCANNER_CAMERA = 1005;
    private static final int REQ_PICK_QR_IMAGE = 1006;
    private static final int REQ_EXPORT_LOG = 1007;
    private static final String COLOR_BUSY = "#F59E0B";
    private static final String COLOR_OK = "#10B981";
    private static final String COLOR_FAIL = "#EF4444";

    /** 每个进程只记录一次启动信息与历史退出原因。 */
    private static boolean processDiagnosticsLogged;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final List<AlertDialog> openDialogs = new ArrayList<>();
    private TunnelConfig config;
    private ConnectionManager connection;
    private ConfigOverlayHelper settings;
    private QrScannerController scanner;
    private FloatingMenuButton menuButton;
    private StatusOverlay status;

    private FrameLayout rootLayout;
    private WebView webView;
    private View settingsView;
    private boolean settingsOpen;

    /** 页面处于加载失败或从未加载的状态：健康检查成功后据此决定是否按原路径重新加载。 */
    private volatile boolean pageLoadFailed = true;
    /** 粘性的「强制重新鉴权并加载」意图：每次请求合并进来，只有真正执行加载后才清零（只在主线程读写）。 */
    private boolean pendingForceReload;
    private boolean activityResumed;
    private boolean firstResumeHandled;
    /** 最近一次成功访问的同源路径（含查询与片段），重连时按原路径恢复。 */
    private String lastWanPath = "";
    private AlertDialog trustDialog;
    private ValueCallback<Uri[]> fileUploadCallback;
    private PermissionRequest pendingWebPermission;
    private long lastBackPressAt;
    private long rendererWindowStart;
    private int rendererRecreates;

    // ======================== 生命周期 ========================

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        AppLog.init(this);
        AppLog.installCrashHandler();
        if (!processDiagnosticsLogged) {
            processDiagnosticsLogged = true;
            AppLog.logStartupInfo(this);
            final Context app = getApplicationContext();
            new Thread(() -> {
                TunnelConfig.cleanupLegacyDataOnce(app);
                AppLog.logHistoricalExitReasons(app);
            }, "dsh-startup-diag").start();
        }

        config = TunnelConfig.load(this);
        connection = new ConnectionManager(this, this);
        buildUi();
        connection.startNetworkWatch();

        if (config.secretsLost) {
            track(new AlertDialog.Builder(this)
                    .setTitle("需要重新配对")
                    .setMessage("安全存储中的连接令牌或证书密码无法解密（系统密钥可能已被清除），已自动清除。\n请重新扫描电脑端二维码，并重新导入 .p12 证书。")
                    .setPositiveButton("知道了", null)
                    .show());
        }
        if (config.isComplete()) {
            requestConnect(true, true, "启动");
        } else {
            showNotConfigured();
            openSettings();
        }
        if (savedInstanceState == null) {
            handlePairingIntent(getIntent());
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handlePairingIntent(intent);
    }

    @Override
    protected void onResume() {
        super.onResume();
        activityResumed = true;
        if (!firstResumeHandled) {
            firstResumeHandled = true; // onCreate 已经发起过连接
            return;
        }
        if (config.isComplete()) {
            requestConnect(false, false, "回到前台");
        }
    }

    @Override
    protected void onPause() {
        activityResumed = false;
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        AppLog.i(TAG, "界面销毁");
        mainHandler.removeCallbacksAndMessages(null);
        dismissAllDialogs();
        if (fileUploadCallback != null) {
            fileUploadCallback.onReceiveValue(null);
            fileUploadCallback = null;
        }
        if (pendingWebPermission != null) {
            pendingWebPermission.deny();
            pendingWebPermission = null;
        }
        scanner.destroy();
        connection.shutdown(); // 丢弃进行中的连接结果并注销网络回调
        destroyMainWebView();
        super.onDestroy();
    }

    /** 异步回调（后台线程 post 回来的结果）在界面已关闭时一律不再操作界面。 */
    private boolean isGone() {
        return isFinishing() || isDestroyed();
    }

    private void handlePairingIntent(Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data != null && AppConstants.PAIRING_SCHEME.equalsIgnoreCase(data.getScheme())) {
            PairingImporter.confirmAndImport(this, data.toString(), "外部链接", this);
        }
    }

    // ======================== 界面 ========================

    private void buildUi() {
        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(Color.parseColor("#0F172A"));
        rootLayout.setFitsSystemWindows(true);

        createMainWebView();

        status = new StatusOverlay(this);
        rootLayout.addView(status.build(this), matchParent());

        menuButton = new FloatingMenuButton(this, rootLayout, this::showMenu);
        menuButton.attach();

        settings = new ConfigOverlayHelper(this, this);
        settingsView = settings.build();
        settingsView.setVisibility(View.GONE);
        rootLayout.addView(settingsView, matchParent());

        scanner = new QrScannerController(this, this);
        rootLayout.addView(scanner.buildView(), matchParent());

        setContentView(rootLayout);
    }

    /** 主 WebView 总在最底层（下标 0），渲染进程退出后可整体重建。 */
    private void createMainWebView() {
        webView = new WebView(this);
        rootLayout.addView(webView, 0, matchParent());
        WebViewConfigurator.configure(webView, this);
    }

    private void destroyMainWebView() {
        if (webView == null) return;
        rootLayout.removeView(webView);
        webView.destroy();
        webView = null;
    }

    private AlertDialog track(AlertDialog dialog) {
        Iterator<AlertDialog> it = openDialogs.iterator();
        while (it.hasNext()) {
            if (!it.next().isShowing()) it.remove();
        }
        openDialogs.add(dialog);
        return dialog;
    }

    private void dismissAllDialogs() {
        for (AlertDialog d : openDialogs) {
            if (d.isShowing()) d.dismiss();
        }
        openDialogs.clear();
        trustDialog = null;
    }

    @Override
    public void onDialogShown(AlertDialog dialog) {
        track(dialog);
    }

    private void showStatus(boolean busy, String title, String detail, boolean showRetry) {
        status.show(busy, title, detail, showRetry);
    }

    private void showNotConfigured() {
        menuButton.setStatus(COLOR_FAIL, "未配对");
        showStatus(false, "尚未配对电脑", "请点「设置」扫描电脑端「手机远程连接」二维码，或粘贴配对码。", false);
    }

    @Override
    public void onRetryClicked() {
        requestConnect(true, true, "用户点击重试");
    }

    @Override
    public void onSettingsClicked() {
        openSettings();
    }

    /** 设置页或扫码页显示时隐藏悬浮菜单按钮，避免盖住它们右上角的「返回」。 */
    private void updateMenuButtonVisibility() {
        menuButton.setVisible(!settingsOpen && !scanner.isOpen());
    }

    @Override
    public void onScannerVisibilityChanged(boolean visible) {
        updateMenuButtonVisibility();
    }

    private void showMenu() {
        ClientCertManager.CertIdentity cert = ClientCertManager.getCachedIdentity();
        TextView header = new TextView(this);
        header.setText("电脑：" + config.name
                + "\n公网：" + (config.isComplete() ? config.getWanOrigin() : "未配置")
                + "\n证书：" + (cert != null && cert.isValid() ? cert.summary() : "未加载")
                + "\n服务器指纹：" + (config.pinnedSha256.isEmpty() ? "未固定" : "已固定"));
        header.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        header.setPadding(dp(20), dp(16), dp(20), dp(8));
        header.setLineSpacing(dp(3), 1f);

        String[] items = {"🔄 重新连接", "↻ 刷新当前页面", "🏠 返回 DSH 首页", "⚙️ 连接设置与证书", "📄 导出诊断日志"};
        track(new AlertDialog.Builder(this)
                .setCustomTitle(header)
                .setItems(items, (d, which) -> {
                    switch (which) {
                        case 0:
                            requestConnect(true, true, "菜单-重新连接");
                            break;
                        case 1:
                            if (pageLoadFailed || webView == null) {
                                requestConnect(true, true, "菜单-刷新（页面处于失败状态）");
                            } else {
                                AppLog.i(TAG, "菜单：刷新当前页面");
                                webView.reload();
                            }
                            break;
                        case 2:
                            lastWanPath = "";
                            requestConnect(true, true, "菜单-返回首页");
                            break;
                        case 3:
                            openSettings();
                            break;
                        case 4:
                            startLogExport();
                            break;
                        default:
                            break;
                    }
                })
                .setNegativeButton("关闭", null)
                .show());
    }

    private void openSettings() {
        settings.bind(config);
        settingsOpen = true;
        settingsView.setVisibility(View.VISIBLE);
        updateMenuButtonVisibility();
    }

    private void closeSettings() {
        settingsOpen = false;
        settingsView.setVisibility(View.GONE);
        updateMenuButtonVisibility();
        if (!config.isComplete()) {
            showNotConfigured();
        }
    }

    /** 固定指纹被更换/清除或服务器变更时，清掉 WebView 记住的 SSL 放行/拒绝决定与客户端证书选择。 */
    private void resetWebViewTrust(String why) {
        if (webView != null) {
            webView.clearSslPreferences();
        }
        WebView.clearClientCertPreferences(null);
        AppLog.i(TAG, "已清除 WebView 的 SSL 决定与客户端证书选择: " + why);
    }

    // ======================== 连接（唯一入口） ========================

    private void requestConnect(boolean forceReload, boolean showProgress, String reason) {
        if (!config.isComplete()) {
            showNotConfigured();
            return;
        }
        pendingForceReload |= forceReload;
        connection.connect(config.copy(), pendingForceReload, showProgress, reason);
    }

    @Override
    public void onConnectStarted(int generation, boolean showProgress) {
        menuButton.setStatus(COLOR_BUSY, "连接中");
        if (showProgress) {
            showStatus(true, "正在连接「" + config.name + "」…", "正在检查云服务器与电脑端网桥…", false);
        }
    }

    @Override
    public void onConnectSucceeded(int generation, boolean reload, List<String> cookies, long latencyMs) {
        if (isGone()) return;
        menuButton.setStatus(COLOR_OK, latencyMs + "ms");
        status.hide();
        if (reload || pageLoadFailed || pendingForceReload) {
            loadWebUi(cookies);
        }
    }

    @Override
    public void onConnectFailed(int generation, ConnectionManager.CheckResult result) {
        if (isGone()) return;
        menuButton.setStatus(COLOR_FAIL, "未连接");
        showStatus(false, result.title, result.detail, true);
        if (!result.untrustedFingerprint.isEmpty()) {
            onFirstTrustRequired(config.getWanHost(), result.untrustedFingerprint);
        }
    }

    @Override
    public boolean needsReload() {
        return pageLoadFailed;
    }

    @Override
    public void onDefaultNetworkChanged(boolean available) {
        if (isGone()) return;
        if (!available) {
            menuButton.setStatus(COLOR_FAIL, "无网络");
            return;
        }
        if (activityResumed && config.isComplete()) {
            requestConnect(false, false, "网络可用");
        }
    }

    /** 按原路径加载 WebUI：先写入网桥会话 Cookie，主文档请求再带上网桥令牌头。 */
    private void loadWebUi(List<String> cookies) {
        if (webView == null) return;
        ConnectionManager.applyCookies(config.getNormalizedWanUrl(), cookies);
        String path = lastWanPath.isEmpty() ? (config.getWanBasePath() + "/") : lastWanPath;
        Map<String, String> headers = new HashMap<>();
        if (!config.token.isEmpty()) {
            headers.put(AppConstants.HEADER_BRIDGE_TOKEN, config.token);
        }
        pageLoadFailed = false;
        pendingForceReload = false;
        String url = config.getWanOrigin() + path;
        AppLog.i(TAG, "加载 WebUI: " + WebViewConfigurator.stripQuery(Uri.parse(url)));
        webView.loadUrl(url, headers);
    }

    // ======================== WebView 回调 ========================

    @Override
    public TunnelConfig currentConfig() {
        return config;
    }

    @Override
    public void onMainFramePageFinished(String url) {
        if (isWanUrl(url) && !pageLoadFailed) {
            rememberPath(url);
            status.hide();
        }
    }

    @Override
    public void onWanUrlVisited(String url) {
        if (isWanUrl(url) && !pageLoadFailed) {
            rememberPath(url);
        }
    }

    @Override
    public void onMainFrameError(String title, String detail) {
        pageLoadFailed = true;
        menuButton.setStatus(COLOR_FAIL, "加载失败");
        showStatus(false, title, detail, true);
    }

    @Override
    public void onFirstTrustRequired(String host, final String fingerprint) {
        pageLoadFailed = true;
        if (fingerprint.isEmpty()) {
            showStatus(false, "无法读取服务器证书", "服务器证书不受系统信任，且无法计算其指纹，已拒绝连接。", true);
            return;
        }
        if (!config.pinnedSha256.isEmpty()) return; // 已固定的指纹绝不被覆盖
        if (trustDialog != null && trustDialog.isShowing()) return;
        final String expectedWan = config.getNormalizedWanUrl();
        AppLog.i(TAG, "弹出首次信任确认: host=" + host + " fp=" + fingerprint);
        trustDialog = track(new AlertDialog.Builder(this)
                .setTitle("首次连接：确认服务器证书")
                .setMessage("服务器 " + host + " 的 HTTPS 证书不受系统信任（自签名证书常见）。\n\nSHA-256 指纹：\n" + fingerprint
                        + "\n\n请与服务器上的证书指纹核对一致后再信任。信任后会固定此指纹，以后证书变化将拒绝连接。")
                .setCancelable(false)
                .setPositiveButton("信任并连接", (d, w) -> {
                    if (!expectedWan.equals(config.getNormalizedWanUrl()) || !config.pinnedSha256.isEmpty()) {
                        AppLog.w(TAG, "配置已变化，忽略本次指纹确认");
                        return;
                    }
                    config.pinnedSha256 = fingerprint;
                    config.save(this);
                    AppLog.i(TAG, "用户确认信任并固定服务器证书指纹: " + fingerprint);
                    resetWebViewTrust("固定新指纹");
                    if (settingsOpen) {
                        settings.bindCert(config); // 设置页开着时同步刷新，避免显示过期的指纹状态
                    }
                    requestConnect(true, true, "首次信任证书");
                })
                .setNegativeButton("不信任", (d, w) -> {
                    AppLog.w(TAG, "用户拒绝信任服务器证书: " + fingerprint);
                    showStatus(false, "服务器证书未被信任", "已取消连接。\nSHA-256: " + fingerprint, true);
                })
                .show());
    }

    @Override
    public void onPinMismatch(String host, String fingerprint) {
        pageLoadFailed = true;
        menuButton.setStatus(COLOR_FAIL, "证书异常");
        showStatus(false, "服务器证书与已固定的指纹不一致",
                "收到：" + fingerprint + "\n已固定：" + config.pinnedSha256
                        + "\n如果确认服务器更换了证书，请到「设置」中清除已固定指纹后重新连接；否则可能存在中间人攻击。", true);
    }

    @Override
    public void onClientCertUnavailable(String host, int port, String error) {
        if (isGone()) return;
        pageLoadFailed = true;
        showStatus(false, "需要 mTLS 客户端证书", "服务器 " + host + ":" + port + " 要求客户端证书。\n"
                + (error.isEmpty() ? "请先在「设置」中导入 .p12 证书。" : error), true);
    }

    @Override
    public void onPairingLink(String link) {
        PairingImporter.confirmAndImport(this, link, "网页链接", this);
    }

    @Override
    public boolean onShowFileChooser(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (fileUploadCallback != null) {
            fileUploadCallback.onReceiveValue(null);
        }
        fileUploadCallback = callback;
        try {
            Intent intent = params != null ? params.createIntent() : new Intent(Intent.ACTION_GET_CONTENT).setType("*/*");
            startActivityForResult(intent, REQ_WEB_FILE_CHOOSER);
            return true;
        } catch (ActivityNotFoundException e) {
            AppLog.w(TAG, "没有可用的文件选择器", e);
            fileUploadCallback = null;
            return false;
        }
    }

    @Override
    public void onSameOriginPermissionRequest(PermissionRequest request) {
        boolean needsCamera = Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
        if (needsCamera && checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            if (pendingWebPermission != null) {
                pendingWebPermission.deny();
            }
            pendingWebPermission = request;
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_WEB_CAMERA);
        } else {
            request.grant(request.getResources());
        }
    }

    @Override
    public void onDownloadRequested(String url, String contentDisposition, String mimeType) {
        DownloadHelper.download(this, config.copy(), url, contentDisposition, mimeType);
    }

    /** 渲染进程退出：移除并销毁旧 WebView、重建后走统一入口强制重新加载；1 分钟内超过 3 次则停下等用户重试。 */
    @Override
    public void onRenderProcessGone(WebView deadView) {
        if (deadView != webView) {
            AppLog.w(TAG, "收到非当前主 WebView 的渲染进程退出回调，忽略");
            return;
        }
        destroyMainWebView();
        if (isGone()) return;
        createMainWebView();
        pageLoadFailed = true;
        long now = SystemClock.elapsedRealtime();
        if (now - rendererWindowStart > AppConstants.RENDERER_CRASH_WINDOW_MS) {
            rendererWindowStart = now;
            rendererRecreates = 0;
        }
        rendererRecreates++;
        AppLog.w(TAG, "已重建主 WebView（窗口内第 " + rendererRecreates + " 次）");
        if (rendererRecreates > AppConstants.RENDERER_MAX_RECREATES) {
            menuButton.setStatus(COLOR_FAIL, "页面崩溃");
            showStatus(false, "网页渲染进程反复退出",
                    "短时间内已自动恢复多次仍然退出，已停止自动重试。请点「重试」，若仍失败请导出诊断日志。", true);
            return;
        }
        requestConnect(true, true, "WebView 渲染进程退出后重建");
    }

    private boolean isWanUrl(String url) {
        return url != null && config.isSameOriginAsWan(Uri.parse(url));
    }

    private void rememberPath(String url) {
        Uri u = Uri.parse(url);
        String path = u.getEncodedPath();
        StringBuilder sb = new StringBuilder((path == null || path.isEmpty()) ? "/" : path);
        if (u.getEncodedQuery() != null) sb.append('?').append(u.getEncodedQuery());
        if (u.getEncodedFragment() != null) sb.append('#').append(u.getEncodedFragment());
        lastWanPath = sb.toString();
    }

    // ======================== 配对导入 ========================

    @Override
    public void onPairingSaved(TunnelConfig saved, boolean serverChanged) {
        if (isGone()) return;
        config = saved;
        if (serverChanged) {
            lastWanPath = "";
            resetWebViewTrust("配对导入更换了服务器");
        }
        ClientCertManager.invalidate();
        if (settingsOpen) {
            closeSettings();
        }
        requestConnect(true, true, "导入配对码");
    }

    @Override
    public void onQrDetected(String code) {
        PairingImporter.confirmAndImport(this, code, "扫码", this);
    }

    @Override
    public void onPasteRequested() {
        PairingImporter.showPasteDialog(this, this);
    }

    @Override
    public void onPickImageRequested() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        startForResult(Intent.createChooser(intent, "选择电脑配对二维码图片"), REQ_PICK_QR_IMAGE);
    }

    // ======================== 设置页回调 ========================

    @Override
    public void onScanRequested() {
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_SCANNER_CAMERA);
        } else {
            scanner.open();
        }
    }

    @Override
    public void onPickP12Requested() {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                "application/x-pkcs12", "application/pkcs12", "application/octet-stream"});
        startForResult(Intent.createChooser(intent, "选择 .p12 客户端证书"), REQ_PICK_P12);
    }

    @Override
    public void onReloadP12Requested(String password) {
        if (!ClientCertManager.hasStoredP12(this)) {
            toast("尚未导入过 .p12 文件");
            return;
        }
        final TunnelConfig candidate = config.copy();
        candidate.certMode = TunnelConfig.CERT_P12;
        candidate.p12Password = password;
        final Context app = getApplicationContext();
        new Thread(() -> {
            final ClientCertManager.CertIdentity id = ClientCertManager.getIdentity(app, candidate);
            final String err = ClientCertManager.getLastError();
            mainHandler.post(() -> {
                if (isGone()) return;
                if (id != null) {
                    applyCertChange(candidate);
                    toast("证书解锁成功: " + id.subjectCn);
                } else {
                    toast(err);
                }
            });
        }, "dsh-p12-reload").start();
    }

    @Override
    public void onSystemCertRequested() {
        KeyChain.choosePrivateKeyAlias(this, alias -> mainHandler.post(() -> {
            if (isGone()) return;
            if (alias == null || alias.isEmpty()) {
                toast("未选择系统证书");
                return;
            }
            AppLog.i(TAG, "已选择系统证书 alias=" + alias);
            TunnelConfig candidate = config.copy();
            candidate.certMode = TunnelConfig.CERT_SYSTEM;
            candidate.systemCertAlias = alias;
            applyCertChange(candidate);
        }), new String[]{"RSA", "EC"}, null, config.getWanHost(), config.getWanPort(), config.systemCertAlias);
    }

    @Override
    public void onClearPinRequested() {
        track(new AlertDialog.Builder(this)
                .setTitle("清除已固定的服务器证书指纹？")
                .setMessage("清除后，若服务器证书不受系统信任，下次连接会重新请你确认指纹。只在确认服务器更换了证书时才需要这样做。")
                .setPositiveButton("清除", (d, w) -> {
                    config.pinnedSha256 = "";
                    config.save(this);
                    AppLog.i(TAG, "用户清除了已固定的服务器证书指纹");
                    resetWebViewTrust("清除固定指纹");
                    settings.bindCert(config);
                })
                .setNegativeButton("取消", null)
                .show());
    }

    /**
     * 只取设置页的名称、地址、令牌；证书模式、别名、.p12 密码、固定指纹一律从当前配置取。
     * 改到另一台服务器且令牌框没改动时，按配对导入的规则清空旧令牌。
     */
    @Override
    public void onSaveRequested(String name, String wanUrl, String token) {
        TunnelConfig next = config.copy();
        next.name = name;
        next.wanUrl = wanUrl;
        next.token = token;
        boolean serverChanged = !next.sameServerAs(config);
        if (serverChanged) {
            next.pinnedSha256 = "";
            lastWanPath = "";
            if (config.isComplete() && !token.isEmpty() && token.equals(config.token)) {
                next.token = "";
                AppLog.w(TAG, "设置页更换了服务器且令牌未改动，已清空旧令牌");
                toast("已更换服务器：旧令牌已清空，请扫码配对获取新服务器的令牌");
            }
        }
        if (!next.token.isEmpty()) {
            next.secretsLost = false;
        }
        if (!next.save(this)) {
            toast("安全存储失败：令牌/密码仅本次有效（详见诊断日志）");
        }
        config = next;
        ClientCertManager.invalidate();
        if (serverChanged) {
            resetWebViewTrust("设置页更换了服务器");
        }
        AppLog.i(TAG, "设置页保存配置，服务器变更=" + serverChanged);
        closeSettings();
        requestConnect(true, true, "设置已保存");
    }

    @Override
    public void onCloseRequested() {
        closeSettings();
    }

    /** 证书相关变更立即保存，并清掉 WebView 记住的客户端证书选择。 */
    private void applyCertChange(TunnelConfig withCert) {
        config.certMode = withCert.certMode;
        config.p12Password = withCert.p12Password;
        config.systemCertAlias = withCert.systemCertAlias;
        if (!config.save(this)) {
            toast("安全存储失败：证书密码仅本次有效（详见诊断日志）");
        }
        ClientCertManager.invalidate();
        WebView.clearClientCertPreferences(null);
        settings.bindCert(config);
    }

    private void importP12(final Uri uri, final String password) {
        final Context app = getApplicationContext();
        new Thread(() -> {
            try {
                final ClientCertManager.CertIdentity id = ClientCertManager.importP12(app, uri, password);
                mainHandler.post(() -> {
                    if (isGone()) return;
                    TunnelConfig candidate = config.copy();
                    candidate.certMode = TunnelConfig.CERT_P12;
                    candidate.p12Password = password;
                    applyCertChange(candidate);
                    toast("已导入客户端证书: " + id.subjectCn);
                });
            } catch (IOException | RuntimeException e) {
                AppLog.w(TAG, "导入 .p12 失败: " + e.getMessage());
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                mainHandler.post(() -> {
                    if (!isGone()) promptP12Password(uri, msg);
                });
            }
        }, "dsh-p12-import").start();
    }

    private void promptP12Password(final Uri uri, String errMsg) {
        final EditText input = UiKit.input(this, "输入 .p12 证书密码（无密码直接点确定）", true);
        input.setText(settings.getP12PasswordInput());
        LinearLayout wrap = new LinearLayout(this);
        wrap.setPadding(dp(20), dp(8), dp(20), 0);
        wrap.addView(input, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        track(new AlertDialog.Builder(this)
                .setTitle("导入 .p12 证书失败")
                .setMessage(errMsg)
                .setView(wrap)
                .setPositiveButton("用此密码重试", (d, w) -> importP12(uri, input.getText().toString()))
                .setNegativeButton("取消", null)
                .show());
    }

    // ======================== 日志导出 ========================

    private void startLogExport() {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("text/plain");
        intent.putExtra(Intent.EXTRA_TITLE, "dsh-cloud-log-"
                + new SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new Date()) + ".txt");
        startForResult(intent, REQ_EXPORT_LOG);
    }

    // ======================== 系统回调 ========================

    private void startForResult(Intent intent, int requestCode) {
        try {
            startActivityForResult(intent, requestCode);
        } catch (ActivityNotFoundException e) {
            AppLog.w(TAG, "没有可处理该请求的系统界面 requestCode=" + requestCode, e);
            toast("系统缺少可用的文件选择器");
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_WEB_FILE_CHOOSER) {
            if (fileUploadCallback != null) {
                fileUploadCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
                fileUploadCallback = null;
            }
            return;
        }
        Uri uri = (resultCode == RESULT_OK && data != null) ? data.getData() : null;
        if (uri == null) {
            AppLog.d(TAG, "选择已取消 requestCode=" + requestCode);
            return;
        }
        if (requestCode == REQ_PICK_P12) {
            importP12(uri, settings.getP12PasswordInput());
        } else if (requestCode == REQ_PICK_QR_IMAGE) {
            scanner.decodeImage(uri);
        } else if (requestCode == REQ_EXPORT_LOG) {
            AppLog.exportAsync(this, uri);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (requestCode == REQ_SCANNER_CAMERA) {
            if (!granted) {
                AppLog.w(TAG, "用户未授予摄像头权限（扫码）");
                toast("未授予摄像头权限，仍可在扫码页「从相册选图」或「粘贴配对码」");
            }
            scanner.open();
        } else if (requestCode == REQ_WEB_CAMERA && pendingWebPermission != null) {
            if (granted) {
                pendingWebPermission.grant(pendingWebPermission.getResources());
            } else {
                AppLog.w(TAG, "用户未授予摄像头权限（网页）");
                pendingWebPermission.deny();
            }
            pendingWebPermission = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (scanner.isOpen()) {
            scanner.close();
            return;
        }
        if (settingsOpen) {
            closeSettings();
            return;
        }
        if (!status.isVisible() && webView != null && webView.canGoBack()) {
            webView.goBack();
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackPressAt < AppConstants.BACK_EXIT_WINDOW_MS) {
            super.onBackPressed();
        } else {
            lastBackPressAt = now;
            toast("再按一次返回键退出");
        }
    }

    private static FrameLayout.LayoutParams matchParent() {
        return new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    private int dp(int v) {
        return UiKit.dp(this, v);
    }

    private void toast(String msg) {
        UiKit.toast(this, msg);
    }
}
