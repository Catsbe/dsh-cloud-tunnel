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

/**
 * WebView 下载：同源（wanUrl）地址带 mTLS 客户端证书、固定指纹校验、网桥令牌与 Cookie；
 * 其他地址按普通 HTTPS 下载，不带任何凭据。Android 10+ 存入系统「下载」目录，更低版本存入应用专属目录。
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
                URL url = new URL(urlStr);
                conn = ConnectionManager.openConnection(app, url, cfg, null);
                conn.setConnectTimeout(AppConstants.DOWNLOAD_CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(AppConstants.DOWNLOAD_READ_TIMEOUT_MS);
                if (cfg.isSameOriginAsWan(Uri.parse(urlStr))) {
                    String cookies = CookieManager.getInstance().getCookie(urlStr);
                    if (cookies != null && !cookies.isEmpty()) {
                        conn.setRequestProperty("Cookie", cookies);
                    }
                }
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    throw new IOException("HTTP " + code);
                }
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
