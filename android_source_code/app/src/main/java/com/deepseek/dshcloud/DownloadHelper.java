package com.deepseek.dshcloud;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.webkit.CookieManager;
import android.webkit.URLUtil;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.GeneralSecurityException;

/**
 * WebView 下载：与 wanUrl 同源（scheme+host+port）的地址带 mTLS 客户端证书、固定指纹校验、网桥令牌与 Cookie；
 * 其他地址按普通 HTTPS 下载，不带任何凭据。重定向手动跟随（最多 5 次），每一跳重新判断是否同源。
 * Android 10+ 存入系统「下载」目录，更低版本存入应用专属目录。
 */
final class DownloadHelper {
    private static final String TAG = "Download";

    private DownloadHelper() {
    }

    static void download(Activity activity, final TunnelConfig cfg, final String urlStr,
                         String contentDisposition, final String mimeType) {
        final Context app = activity.getApplicationContext();
        final Handler mainHandler = new Handler(Looper.getMainLooper());
        final String fileName = URLUtil.guessFileName(urlStr, contentDisposition, mimeType);
        UiKit.toast(activity, "开始下载: " + fileName);
        AppLog.i(TAG, "开始下载: " + fileName + " host=" + WebViewConfigurator.hostOf(urlStr));
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                conn = openFollowingRedirects(app, cfg, urlStr);
                final String savedTo;
                try (InputStream is = conn.getInputStream()) {
                    savedTo = Build.VERSION.SDK_INT >= 29
                            ? saveToDownloads(app, is, fileName, mimeType)
                            : saveToAppDir(app, is, fileName);
                }
                AppLog.i(TAG, "下载完成: " + fileName);
                mainHandler.post(() -> UiKit.toast(app, "下载完成: " + savedTo));
            } catch (Exception e) {
                AppLog.w(TAG, "下载失败: " + fileName + ": " + e);
                final String msg = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                mainHandler.post(() -> UiKit.toast(app, "下载失败: " + msg));
            } finally {
                if (conn != null) conn.disconnect();
            }
        }, "dsh-download").start();
    }

    /** 关闭自动重定向，手动跟随；返回状态码为 2xx 的连接。 */
    private static HttpURLConnection openFollowingRedirects(Context app, TunnelConfig cfg, String startUrl)
            throws IOException, GeneralSecurityException {
        URL url = new URL(startUrl);
        for (int hop = 0; hop <= AppConstants.MAX_DOWNLOAD_REDIRECTS; hop++) {
            boolean sameOrigin = cfg.isSameOriginAsWan(Uri.parse(url.toString()));
            // openConnection 只对同源地址配置客户端证书、固定指纹与令牌头；非同源一律不带
            HttpURLConnection conn = ConnectionManager.openConnection(app, url, cfg, null);
            try {
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(AppConstants.DOWNLOAD_CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(AppConstants.DOWNLOAD_READ_TIMEOUT_MS);
                if (sameOrigin) {
                    String cookies = CookieManager.getInstance().getCookie(url.toString());
                    if (cookies != null && !cookies.isEmpty()) {
                        conn.setRequestProperty("Cookie", cookies);
                    }
                }
                int code = conn.getResponseCode();
                if (!isRedirect(code)) {
                    if (code < 200 || code >= 300) {
                        throw new IOException("HTTP " + code);
                    }
                    return conn;
                }
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("重定向缺少目标地址 (HTTP " + code + ")");
                }
                URL next = new URL(url, location.trim());
                boolean nextSameOrigin = cfg.isSameOriginAsWan(Uri.parse(next.toString()));
                AppLog.i(TAG, "下载重定向 #" + (hop + 1) + " (HTTP " + code + ") -> " + originOf(next)
                        + (nextSameOrigin ? "（同源，继续携带凭据）" : "（非同源，不携带客户端证书、令牌与 Cookie）"));
                url = next;
            } catch (IOException | RuntimeException e) {
                conn.disconnect();
                throw e;
            }
        }
        throw new IOException("重定向次数超过 " + AppConstants.MAX_DOWNLOAD_REDIRECTS + " 次");
    }

    private static boolean isRedirect(int code) {
        return code == 301 || code == 302 || code == 303 || code == 307 || code == 308;
    }

    /** 日志只记 scheme://host[:port]，不记路径与查询参数。 */
    private static String originOf(URL url) {
        return url.getProtocol() + "://" + url.getHost() + (url.getPort() > 0 ? (":" + url.getPort()) : "");
    }

    /** API 29+：写入 MediaStore 的系统「下载」目录。 */
    private static String saveToDownloads(Context ctx, InputStream is, String fileName, String mimeType) throws IOException {
        ContentValues cv = new ContentValues();
        cv.put(MediaStore.MediaColumns.DISPLAY_NAME, fileName);
        if (mimeType != null && !mimeType.isEmpty()) {
            cv.put(MediaStore.MediaColumns.MIME_TYPE, mimeType);
        }
        cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        Uri outUri = ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
        if (outUri == null) throw new IOException("无法在下载目录创建文件");
        try (OutputStream os = ctx.getContentResolver().openOutputStream(outUri)) {
            if (os == null) throw new IOException("无法写入下载文件");
            copy(is, os);
        }
        return "系统下载目录/" + fileName;
    }

    private static String saveToAppDir(Context ctx, InputStream is, String fileName) throws IOException {
        File dir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (dir == null) throw new IOException("外部存储不可用");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建下载目录");
        File out = new File(dir, fileName);
        try (FileOutputStream fos = new FileOutputStream(out)) {
            copy(is, fos);
        }
        return out.getAbsolutePath();
    }

    private static void copy(InputStream is, OutputStream os) throws IOException {
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) != -1) {
            os.write(buf, 0, n);
        }
        os.flush();
    }
}
