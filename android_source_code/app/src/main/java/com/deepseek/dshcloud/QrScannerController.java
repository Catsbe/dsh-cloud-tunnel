package com.deepseek.dshcloud;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * 扫码页：独立 WebView 加载 res/raw/scanner.html（虚拟 https 来源 https://localhost/），
 * jsQR 通过 shouldInterceptRequest 从 res/raw/jsqr.js 提供；摄像头权限只授予这个固定来源。
 */
final class QrScannerController {
    private static final String TAG = "Scanner";

    interface Listener {
        void onQrDetected(String code);

        void onPasteRequested();

        void onPickImageRequested();

        /** 扫码页显示/隐藏（宿主据此隐藏悬浮菜单按钮）。 */
        void onScannerVisibilityChanged(boolean visible);
    }

    private final Activity activity;
    private final Listener listener;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private FrameLayout overlay;
    private WebView webView;
    private boolean open;
    private boolean destroyed;

    QrScannerController(Activity activity, Listener listener) {
        this.activity = activity;
        this.listener = listener;
    }

    View buildView() {
        overlay = new FrameLayout(activity);
        overlay.setBackgroundColor(Color.parseColor("#0B0F19"));
        overlay.setClickable(true);
        overlay.setVisibility(View.GONE);
        createWebView();
        return overlay;
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void createWebView() {
        webView = new WebView(activity);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setAllowFileAccess(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        webView.setBackgroundColor(Color.parseColor("#0B0F19"));
        webView.addJavascriptInterface(new Object() {
            @JavascriptInterface
            public void onQrDetected(final String code) {
                mainHandler.post(() -> {
                    if (destroyed) return;
                    close();
                    listener.onQrDetected(code);
                });
            }

            @JavascriptInterface
            public void onCloseScanner() {
                mainHandler.post(() -> {
                    if (!destroyed) close();
                });
            }

            @JavascriptInterface
            public void onPickQrImage() {
                mainHandler.post(() -> {
                    if (!destroyed) listener.onPickImageRequested();
                });
            }

            @JavascriptInterface
            public void onPasteManual() {
                mainHandler.post(() -> {
                    if (destroyed) return;
                    close();
                    listener.onPasteRequested();
                });
            }
        }, "AndroidScanner");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url != null && AppConstants.SCANNER_JSQR_URL.equals(url.toString())) {
                    try {
                        return new WebResourceResponse("application/javascript", "UTF-8",
                                activity.getResources().openRawResource(R.raw.jsqr));
                    } catch (RuntimeException e) {
                        AppLog.w(TAG, "读取内置 jsQR 失败", e);
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // 扫码页带有 JS 桥，禁止跳转到任何其他页面
                AppLog.w(TAG, "已阻止扫码页跳转: " + request.getUrl());
                return true;
            }

            /** API 26+ 才会回调。所有 WebView 共用渲染进程，这里也必须返回 true 并重建，否则整个 App 会被杀。 */
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                boolean crashed = Build.VERSION.SDK_INT >= 26 && detail != null && detail.didCrash();
                AppLog.e(TAG, "扫码页 WebView 渲染进程退出 crashed=" + crashed + "，重建扫码页 WebView");
                if (view == webView && !destroyed) {
                    recreateWebView();
                }
                return true;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                Uri origin = request.getOrigin();
                boolean wantsVideo = Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
                if (wantsVideo && TunnelConfig.sameOrigin(origin, Uri.parse(AppConstants.SCANNER_ORIGIN))) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    AppLog.w(TAG, "扫码页拒绝权限请求: origin=" + origin + " resources=" + Arrays.toString(request.getResources()));
                    request.deny();
                }
            }
        });

        overlay.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    /** 渲染进程退出后：旧 WebView 移除并销毁，换一个新的；扫码页随之关闭。 */
    private void recreateWebView() {
        boolean wasOpen = open;
        open = false;
        overlay.setVisibility(View.GONE);
        overlay.removeView(webView);
        webView.destroy();
        createWebView();
        if (wasOpen) {
            listener.onScannerVisibilityChanged(false);
            UiKit.toast(activity, "扫码页异常退出，请重新打开");
        }
    }

    boolean isOpen() {
        return open;
    }

    void open() {
        if (destroyed) return;
        String html = readRawText(R.raw.scanner);
        if (html == null) {
            UiKit.toast(activity, "扫码页加载失败，请改用粘贴配对码");
            return;
        }
        open = true;
        overlay.setVisibility(View.VISIBLE);
        webView.loadDataWithBaseURL(AppConstants.SCANNER_BASE_URL, html, "text/html", "UTF-8", null);
        AppLog.i(TAG, "打开扫码页");
        listener.onScannerVisibilityChanged(true);
    }

    void close() {
        if (!open) return;
        open = false;
        webView.evaluateJavascript("try{stopStream();}catch(e){}", null);
        webView.loadUrl("about:blank");
        overlay.setVisibility(View.GONE);
        listener.onScannerVisibilityChanged(false);
    }

    void destroy() {
        if (destroyed) return;
        open = false;
        destroyed = true;
        mainHandler.removeCallbacksAndMessages(null);
        overlay.removeView(webView);
        webView.destroy();
    }

    /** 相册选图识别：后台缩放并转 PNG Base64，再交给页面里的 jsQR 识别。 */
    void decodeImage(final Uri uri) {
        new Thread(() -> {
            try (InputStream is = activity.getContentResolver().openInputStream(uri)) {
                if (is == null) throw new IOException("无法打开图片");
                byte[] raw = readLimited(is, AppConstants.MAX_QR_IMAGE_BYTES);
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeByteArray(raw, 0, raw.length, bounds);
                int sample = 1;
                int maxDim = Math.max(bounds.outWidth, bounds.outHeight);
                while (maxDim / sample > AppConstants.QR_IMAGE_MAX_DIM) {
                    sample *= 2;
                }
                BitmapFactory.Options opts = new BitmapFactory.Options();
                opts.inSampleSize = sample;
                Bitmap bmp = BitmapFactory.decodeByteArray(raw, 0, raw.length, opts);
                if (bmp == null) throw new IOException("无法解码该图片");
                ByteArrayOutputStream png = new ByteArrayOutputStream();
                bmp.compress(Bitmap.CompressFormat.PNG, 100, png);
                bmp.recycle();
                final String js = "decodeImageDataUrl('data:image/png;base64,"
                        + Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP) + "')";
                mainHandler.post(() -> {
                    if (open && !destroyed) webView.evaluateJavascript(js, null);
                });
            } catch (IOException | RuntimeException e) {
                AppLog.w(TAG, "读取二维码图片失败", e);
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                mainHandler.post(() -> {
                    if (!destroyed) UiKit.toast(activity, "读取二维码图片失败: " + msg);
                });
            }
        }, "dsh-qr-image").start();
    }

    private String readRawText(int resId) {
        try (InputStream is = activity.getResources().openRawResource(resId)) {
            return new String(readLimited(is, 512 * 1024), StandardCharsets.UTF_8);
        } catch (IOException | RuntimeException e) {
            AppLog.e(TAG, "读取内置扫码页失败", e);
            return null;
        }
    }

    private static byte[] readLimited(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = is.read(buf)) != -1) {
            total += n;
            if (total > maxBytes) throw new IOException("文件过大");
            baos.write(buf, 0, n);
        }
        return baos.toByteArray();
    }
}
