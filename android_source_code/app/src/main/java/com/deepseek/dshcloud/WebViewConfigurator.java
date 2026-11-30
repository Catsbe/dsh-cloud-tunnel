package com.deepseek.dshcloud;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Handler;
import android.os.Looper;
import android.webkit.ClientCertRequest;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.Arrays;
import java.util.Locale;

/**
 * 主 WebView 的安全配置与回调：禁止混合内容与第三方 Cookie；只对 wanUrl 同源授予网页权限；
 * 只向 wanUrl 的 host:port 提供客户端证书；SSL 错误只对 wanUrl 主机按固定指纹放行。
 */
final class WebViewConfigurator {
    private static final String TAG = "WebView";

    interface Host {
        /** 主线程：当前配置（只读使用）。 */
        TunnelConfig currentConfig();

        void onMainFramePageFinished(String url);

        /** 同源页面地址变化（包括单页应用 pushState），用于重连时保留路径。 */
        void onWanUrlVisited(String url);

        void onMainFrameError(String title, String detail);

        void onFirstTrustRequired(String host, String fingerprint);

        void onPinMismatch(String host, String fingerprint);

        void onClientCertUnavailable(String host, int port, String error);

        void onPairingLink(String link);

        boolean onShowFileChooser(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params);

        /** 来源已校验为 wanUrl 同源，由宿主处理系统运行时权限后授予。 */
        void onSameOriginPermissionRequest(PermissionRequest request);

        void onDownloadRequested(String url, String contentDisposition, String mimeType);
    }

    private WebViewConfigurator() {
    }

    @SuppressLint("SetJavaScriptEnabled")
    static void configure(final WebView webView, final Host host) {
        final Context appCtx = webView.getContext().getApplicationContext();
        final Handler mainHandler = new Handler(Looper.getMainLooper());

        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setSupportZoom(true);
        ws.setBuiltInZoomControls(true);
        ws.setDisplayZoomControls(false);
        ws.setAllowFileAccess(false);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, false);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedClientCertRequest(WebView view, final ClientCertRequest request) {
                TunnelConfig live = host.currentConfig();
                final String reqHost = request.getHost();
                final int reqPort = request.getPort();
                if (live == null || !live.isWanHostPort(reqHost, reqPort)) {
                    AppLog.w(TAG, "拒绝向非公网主机提供客户端证书: " + reqHost + ":" + reqPort);
                    request.ignore();
                    return;
                }
                final TunnelConfig cfg = live.copy();
                AppLog.i(TAG, "服务器请求客户端证书: " + reqHost + ":" + reqPort);
                new Thread(() -> {
                    ClientCertManager.CertIdentity id = ClientCertManager.getIdentity(appCtx, cfg);
                    if (id != null && id.isValid()) {
                        request.proceed(id.privateKey, id.chain);
                        return;
                    }
                    final String err = ClientCertManager.getLastError();
                    AppLog.w(TAG, "没有可用的客户端证书，未提供证书继续请求: " + err);
                    request.ignore();
                    mainHandler.post(() -> host.onClientCertUnavailable(reqHost, reqPort, err));
                }, "dsh-webview-mtls").start();
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                TunnelConfig cfg = host.currentConfig();
                String errHost = hostOf(error.getUrl());
                if (cfg == null || !cfg.isWanHost(errHost)) {
                    AppLog.w(TAG, "SSL 错误来自非公网主机，已取消: host=" + errHost
                            + " primaryError=" + error.getPrimaryError());
                    handler.cancel();
                    return;
                }
                String fp = ClientCertManager.sha256Of(error.getCertificate());
                String pinned = ClientCertManager.normalizeFingerprint(cfg.pinnedSha256);
                if (!fp.isEmpty() && fp.equals(pinned)) {
                    AppLog.d(TAG, "SSL 错误 primaryError=" + error.getPrimaryError() + "，但叶子证书与固定指纹一致，放行");
                    handler.proceed();
                    return;
                }
                handler.cancel();
                if (pinned.isEmpty()) {
                    AppLog.w(TAG, "公网服务器证书不受系统信任且尚未固定指纹 primaryError="
                            + error.getPrimaryError() + " fp=" + fp);
                    host.onFirstTrustRequired(errHost, fp);
                } else {
                    // 已固定的指纹不会被任何请求（包括子资源）覆盖
                    AppLog.e(TAG, "公网服务器证书与固定指纹不一致，已拒绝: 收到=" + fp + " 已固定=" + pinned);
                    host.onPinMismatch(errHost, fp);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                host.onMainFramePageFinished(url);
            }

            @Override
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                super.doUpdateVisitedHistory(view, url, isReload);
                host.onWanUrlVisited(url);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request == null || !request.isForMainFrame()) return;
                int code = error != null ? error.getErrorCode() : 0;
                String desc = error != null && error.getDescription() != null
                        ? error.getDescription().toString() : "网络连接中断";
                AppLog.w(TAG, "主框架加载失败: code=" + code + " " + desc + " url=" + stripQuery(request.getUrl()));
                host.onMainFrameError("页面加载失败", "原因: " + desc + " (错误码 " + code + ")");
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                super.onReceivedHttpError(view, request, response);
                if (request == null || !request.isForMainFrame() || response == null) return;
                int code = response.getStatusCode();
                AppLog.w(TAG, "主框架 HTTP 错误: " + code + " url=" + stripQuery(request.getUrl()));
                TunnelConfig cfg = host.currentConfig();
                ConnectionManager.CheckResult r = new ConnectionManager.CheckResult();
                ConnectionManager.describeHttpFailure(code, cfg != null ? cfg : new TunnelConfig(), r);
                host.onMainFrameError(r.title, r.detail);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return true;
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
                if (AppConstants.PAIRING_SCHEME.equals(scheme)) {
                    AppLog.i(TAG, "网页内点击了配对链接");
                    host.onPairingLink(uri.toString());
                    return true;
                }
                TunnelConfig cfg = host.currentConfig();
                if (cfg != null && cfg.isSameOriginAsWan(uri)) {
                    return false;
                }
                if ("http".equals(scheme) || "https".equals(scheme) || "mailto".equals(scheme) || "tel".equals(scheme)) {
                    AppLog.i(TAG, "外部链接交给系统处理: " + scheme + "://" + uri.getHost());
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        appCtx.startActivity(intent);
                    } catch (ActivityNotFoundException e) {
                        AppLog.w(TAG, "没有应用能打开该链接", e);
                    }
                } else {
                    AppLog.w(TAG, "已阻止不支持的链接协议: " + scheme);
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback,
                                             FileChooserParams fileChooserParams) {
                return host.onShowFileChooser(filePathCallback, fileChooserParams);
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                Uri origin = request.getOrigin();
                TunnelConfig cfg = host.currentConfig();
                if (cfg == null || !cfg.isSameOriginAsWan(origin)) {
                    AppLog.w(TAG, "拒绝网页权限请求: origin=" + origin + " resources=" + Arrays.toString(request.getResources()));
                    request.deny();
                    return;
                }
                AppLog.i(TAG, "同源网页请求权限: " + Arrays.toString(request.getResources()));
                host.onSameOriginPermissionRequest(request);
            }
        });

        webView.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) ->
                host.onDownloadRequested(url, contentDisposition, mimeType));
    }

    static String hostOf(String url) {
        if (url == null) return "";
        String h = Uri.parse(url).getHost();
        return h == null ? "" : h;
    }

    /** 日志里只记 scheme://host/path，不记查询参数与片段（可能含敏感信息）。 */
    static String stripQuery(Uri uri) {
        if (uri == null) return "";
        return uri.getScheme() + "://" + uri.getAuthority() + (uri.getPath() == null ? "" : uri.getPath());
    }
}
