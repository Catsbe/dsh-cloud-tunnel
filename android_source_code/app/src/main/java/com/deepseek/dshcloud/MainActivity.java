package com.deepseek.dshcloud;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.security.KeyChain;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.Arrays;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 单台电脑、只走公网 https mTLS 的 WebView 外壳。
 * 连接/重连统一走 {@link #requestConnect}；WebView 安全回调在 {@link WebViewConfigurator}；
 * 配对导入在 {@link PairingImporter}；证书与指纹在 {@link ClientCertManager}。
 */
public class MainActivity extends Activity implements ConnectionManager.Host, WebViewConfigurator.Host,
        ConfigOverlayHelper.Host, QrScannerController.Listener, PairingImporter.Callback {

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
    private TunnelConfig config;
    private ConnectionManager connection;
    private ConfigOverlayHelper settings;
    private QrScannerController scanner;
    private FloatingMenuButton menuButton;

    private WebView webView;
    private View statusOverlay;
    private ProgressBar pbStatus;
    private TextView tvStatusTitle;
    private TextView tvStatusDetail;
    private Button btnStatusRetry;
    private View settingsView;
    private boolean settingsOpen;

    /** 页面处于加载失败或从未加载的状态：健康检查成功后据此决定是否按原路径重新加载。 */
    private volatile boolean pageLoadFailed = true;
    private boolean activityResumed;
    private boolean firstResumeHandled;
    /** 最近一次成功访问的同源路径（含查询与片段），重连时按原路径恢复。 */
    private String lastWanPath = "";
    private AlertDialog trustDialog;
    private ValueCallback<Uri[]> fileUploadCallback;
    private PermissionRequest pendingWebPermission;
    private long lastBackPressAt;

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
            new Thread(() -> AppLog.logHistoricalExitReasons(app), "dsh-exit-info").start();
        }

        config = TunnelConfig.load(this);
        connection = new ConnectionManager(this, this);
        buildUi();
        WebViewConfigurator.configure(webView, this);
        connection.startNetworkWatch();

        if (config.secretsLost) {
            new AlertDialog.Builder(this)
                    .setTitle("需要重新配对")
                    .setMessage("安全存储中的连接令牌或证书密码无法解密（系统密钥可能已被清除），已自动清除。\n请重新扫描电脑端二维码，并重新导入 .p12 证书。")
                    .setPositiveButton("知道了", null)
                    .show();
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
        scanner.destroy();
        connection.shutdown();
        super.onDestroy();
    }

    private void handlePairingIntent(Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data != null && AppConstants.PAIRING_SCHEME.equalsIgnoreCase(data.getScheme())) {
            PairingImporter.confirmAndImport(this, data.toString(), "外部链接", config, this);
        }
    }

    // ======================== 界面 ========================

    private void buildUi() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0F172A"));
        root.setFitsSystemWindows(true);

        webView = new WebView(this);
        root.addView(webView, matchParent());

        statusOverlay = buildStatusOverlay();
        statusOverlay.setVisibility(View.GONE);
        root.addView(statusOverlay, matchParent());

        menuButton = new FloatingMenuButton(this, root, this::showMenu);
        menuButton.attach();

        settings = new ConfigOverlayHelper(this, this);
        settingsView = settings.build();
        settingsView.setVisibility(View.GONE);
        root.addView(settingsView, matchParent());

        scanner = new QrScannerController(this, this);
        root.addView(scanner.buildView(), matchParent());

        setContentView(root);
    }

    private View buildStatusOverlay() {
        FrameLayout wrap = new FrameLayout(this);
        wrap.setBackgroundColor(Color.parseColor("#EE0F172A"));
        wrap.setClickable(true);

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(20), dp(22), dp(20), dp(20));
        card.setBackground(UiKit.roundRect(this, "#1E293B", 16, "#334155"));

        LinearLayout top = new LinearLayout(this);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        pbStatus = new ProgressBar(this);
        LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(dp(24), dp(24));
        pbLp.rightMargin = dp(12);
        top.addView(pbStatus, pbLp);
        tvStatusTitle = UiKit.text(this, "", "#F8FAFC", 17, true);
        top.addView(tvStatusTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(top);

        tvStatusDetail = UiKit.text(this, "", "#CBD5E1", 13, false);
        tvStatusDetail.setLineSpacing(dp(4), 1f);
        tvStatusDetail.setPadding(0, dp(12), 0, dp(16));
        tvStatusDetail.setTextIsSelectable(true);
        card.addView(tvStatusDetail);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        btnStatusRetry = UiKit.button(this, "🔄 重试", "#2563EB", "#FFFFFF");
        btnStatusRetry.setOnClickListener(v -> requestConnect(true, true, "用户点击重试"));
        row.addView(btnStatusRetry, UiKit.weighted(8, this));
        Button btnSettings = UiKit.button(this, "⚙️ 设置", "#334155", "#F8FAFC");
        btnSettings.setOnClickListener(v -> openSettings());
        row.addView(btnSettings, UiKit.weighted(0, this));
        card.addView(row);

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        cardLp.leftMargin = dp(20);
        cardLp.rightMargin = dp(20);
        wrap.addView(card, cardLp);
        return wrap;
    }

    private void showStatus(boolean busy, String title, String detail, boolean showRetry) {
        pbStatus.setVisibility(busy ? View.VISIBLE : View.GONE);
        tvStatusTitle.setText(title);
        tvStatusDetail.setText(detail);
        btnStatusRetry.setVisibility(showRetry ? View.VISIBLE : View.GONE);
        statusOverlay.setVisibility(View.VISIBLE);
    }

    private void hideStatus() {
        statusOverlay.setVisibility(View.GONE);
    }

    private void showNotConfigured() {
        menuButton.setStatus(COLOR_FAIL, "未配对");
        showStatus(false, "尚未配对电脑", "请点「设置」扫描电脑端「手机远程连接」二维码，或粘贴配对码。", false);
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
        new AlertDialog.Builder(this)
                .setCustomTitle(header)
                .setItems(items, (d, which) -> {
                    switch (which) {
                        case 0:
                            requestConnect(true, true, "菜单-重新连接");
                            break;
                        case 1:
                            if (pageLoadFailed) {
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
                .show();
    }

    private void openSettings() {
        settings.bind(config);
        settingsOpen = true;
        settingsView.setVisibility(View.VISIBLE);
    }

    private void closeSettings() {
        settingsOpen = false;
        settingsView.setVisibility(View.GONE);
        if (!config.isComplete()) {
            showNotConfigured();
        }
    }

    // ======================== 连接（唯一入口） ========================

    private void requestConnect(boolean forceReload, boolean showProgress, String reason) {
        if (!config.isComplete()) {
            showNotConfigured();
            return;
        }
        connection.connect(config.copy(), forceReload, showProgress, reason);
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
        menuButton.setStatus(COLOR_OK, latencyMs + "ms");
        hideStatus();
        if (reload || pageLoadFailed) {
            loadWebUi(cookies);
        }
    }

    @Override
    public void onConnectFailed(int generation, ConnectionManager.CheckResult result) {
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
        ConnectionManager.applyCookies(config.getNormalizedWanUrl(), cookies);
        String basePath = config.getWanBasePath();
        String path = lastWanPath.isEmpty() ? (basePath + "/") : lastWanPath;
        Map<String, String> headers = new HashMap<>();
        if (!config.token.isEmpty()) {
            headers.put(AppConstants.HEADER_BRIDGE_TOKEN, config.token);
        }
        pageLoadFailed = false;
        int cut = indexOfAny(path, '?', '#');
        AppLog.i(TAG, "加载 WebUI: " + config.getWanOrigin() + (cut >= 0 ? path.substring(0, cut) : path));
        webView.loadUrl(config.getWanOrigin() + path, headers);
    }

    private static int indexOfAny(String s, char a, char b) {
        int ia = s.indexOf(a);
        int ib = s.indexOf(b);
        if (ia < 0) return ib;
        if (ib < 0) return ia;
        return Math.min(ia, ib);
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
            hideStatus();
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
        trustDialog = new AlertDialog.Builder(this)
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
                    requestConnect(true, true, "首次信任证书");
                })
                .setNegativeButton("不信任", (d, w) -> {
                    AppLog.w(TAG, "用户拒绝信任服务器证书: " + fingerprint);
                    showStatus(false, "服务器证书未被信任", "已取消连接。\nSHA-256: " + fingerprint, true);
                })
                .show();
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
        pageLoadFailed = true;
        showStatus(false, "需要 mTLS 客户端证书", "服务器 " + host + ":" + port + " 要求客户端证书。\n"
                + (error.isEmpty() ? "请先在「设置」中导入 .p12 证书。" : error), true);
    }

    @Override
    public void onPairingLink(String link) {
        PairingImporter.confirmAndImport(this, link, "网页链接", config, this);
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
        config = saved;
        if (serverChanged) {
            lastWanPath = "";
        }
        ClientCertManager.invalidate();
        if (settingsOpen) {
            closeSettings();
        }
        requestConnect(true, true, "导入配对码");
    }

    @Override
    public void onQrDetected(String code) {
        PairingImporter.confirmAndImport(this, code, "扫码", config, this);
    }

    @Override
    public void onPasteRequested() {
        final EditText input = UiKit.input(this, "粘贴 dsh-tunnel://cfg?d=... 配对码", false);
        input.setSingleLine(false);
        input.setMinLines(2);
        input.setMaxLines(4);
        input.setText(readClipboardPairingCode());
        LinearLayout wrap = new LinearLayout(this);
        wrap.setPadding(dp(20), dp(12), dp(20), 0);
        wrap.addView(input, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        new AlertDialog.Builder(this)
                .setTitle("粘贴电脑端配对码")
                .setView(wrap)
                .setPositiveButton("下一步", (d, w) ->
                        PairingImporter.confirmAndImport(this, input.getText().toString(), "粘贴", config, this))
                .setNegativeButton("取消", null)
                .show();
    }

    private String readClipboardPairingCode() {
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null || !cm.hasPrimaryClip()) return "";
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) return "";
            CharSequence text = clip.getItemAt(0).coerceToText(this);
            String s = text == null ? "" : text.toString().trim();
            String prefix = AppConstants.PAIRING_SCHEME + "://";
            return s.regionMatches(true, 0, prefix, 0, prefix.length()) ? s : "";
        } catch (RuntimeException e) {
            AppLog.w(TAG, "读取剪贴板失败", e);
            return "";
        }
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
        new AlertDialog.Builder(this)
                .setTitle("清除已固定的服务器证书指纹？")
                .setMessage("清除后，若服务器证书不受系统信任，下次连接会重新请你确认指纹。只在确认服务器更换了证书时才需要这样做。")
                .setPositiveButton("清除", (d, w) -> {
                    config.pinnedSha256 = "";
                    config.save(this);
                    AppLog.i(TAG, "用户清除了已固定的服务器证书指纹");
                    settings.bindCert(config);
                })
                .setNegativeButton("取消", null)
                .show();
    }

    @Override
    public void onSaveRequested(TunnelConfig edited) {
        boolean serverChanged = !edited.sameServerAs(config);
        if (serverChanged) {
            edited.pinnedSha256 = "";
            lastWanPath = "";
        }
        if (!edited.save(this)) {
            toast("安全存储失败：令牌/密码仅本次有效（详见诊断日志）");
        }
        config = edited;
        ClientCertManager.invalidate();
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
                    TunnelConfig candidate = config.copy();
                    candidate.certMode = TunnelConfig.CERT_P12;
                    candidate.p12Password = password;
                    applyCertChange(candidate);
                    toast("已导入客户端证书: " + id.subjectCn);
                });
            } catch (IOException | RuntimeException e) {
                AppLog.w(TAG, "导入 .p12 失败: " + e.getMessage());
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                mainHandler.post(() -> promptP12Password(uri, msg));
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
        new AlertDialog.Builder(this)
                .setTitle("导入 .p12 证书失败")
                .setMessage(errMsg)
                .setView(wrap)
                .setPositiveButton("用此密码重试", (d, w) -> importP12(uri, input.getText().toString()))
                .setNegativeButton("取消", null)
                .show();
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

    private void exportLogs(final Uri target) {
        final Context app = getApplicationContext();
        new Thread(() -> {
            try {
                AppLog.exportTo(app, target);
                mainHandler.post(() -> toast("诊断日志已导出"));
            } catch (IOException | RuntimeException e) {
                AppLog.w(TAG, "导出诊断日志失败", e);
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                mainHandler.post(() -> toast("导出失败: " + msg));
            }
        }, "dsh-log-export").start();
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
            exportLogs(uri);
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
        if (statusOverlay.getVisibility() != View.VISIBLE && webView.canGoBack()) {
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
