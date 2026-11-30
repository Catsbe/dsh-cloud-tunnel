package com.deepseek.dshcloud;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.CookieManager;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;

/**
 * 连接管理：唯一的连接/重连入口 {@link #connect}，用递增的「连接代数」丢弃过期结果；
 * 公网 /_dsh_ping 健康检查、/_dsh_bridge_auth 取会话 Cookie；监听系统默认网络的可用/丢失。
 */
final class ConnectionManager {
    private static final String TAG = "Conn";

    interface Host {
        /** 主线程：一次连接尝试开始。 */
        void onConnectStarted(int generation, boolean showProgress);

        /** 主线程：健康检查成功。reload=true 时 cookies 为本次鉴权拿到的会话 Cookie（可能为空列表）。 */
        void onConnectSucceeded(int generation, boolean reload, List<String> cookies, long latencyMs);

        /** 主线程：健康检查失败。 */
        void onConnectFailed(int generation, CheckResult result);

        /** 任意线程：页面当前是否处于加载失败/从未加载的状态（决定健康检查成功后是否重新加载）。 */
        boolean needsReload();

        /** 主线程：系统默认网络真正发生变化（可用/丢失）。 */
        void onDefaultNetworkChanged(boolean available);
    }

    static final class CheckResult {
        boolean ok;
        int httpCode;
        long latencyMs;
        String title = "";
        String detail = "";
        /** 非空：服务端证书不受信任且尚未固定指纹，需要用户首次确认。 */
        String untrustedFingerprint = "";
    }

    private final Context appCtx;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger generation = new AtomicInteger(0);
    private final ExecutorService executor = Executors.newCachedThreadPool();

    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networkCallback;
    /** 当前默认网络：注册前在主线程初始化，之后只在网络回调线程读写。 */
    private volatile Network currentDefault;
    private volatile boolean pendingAvailable;
    private final Runnable networkEventDispatcher;

    ConnectionManager(Context ctx, Host host) {
        this.appCtx = ctx.getApplicationContext();
        this.host = host;
        this.networkEventDispatcher = () -> this.host.onDefaultNetworkChanged(pendingAvailable);
    }

    /**
     * 唯一的连接/重连入口。每次调用递增连接代数，之前尚未返回的结果一律丢弃；新请求从不因旧请求未完成而被丢弃。
     *
     * @param forceReload true：成功后必定重新鉴权并按原路径加载（启动、重试、配置变化）；
     *                    false：只做健康检查，页面处于加载失败状态时才重新加载（回前台、网络恢复）。
     */
    int connect(final TunnelConfig snapshot, final boolean forceReload, boolean showProgress, final String reason) {
        final int gen = generation.incrementAndGet();
        if (executor.isShutdown()) {
            AppLog.w(TAG, "界面已销毁，忽略连接请求 #" + gen + " 原因=" + reason);
            return gen;
        }
        AppLog.i(TAG, "连接 #" + gen + " 开始: 原因=" + reason + " 强制加载=" + forceReload
                + " 目标=" + snapshot.getWanOrigin());
        host.onConnectStarted(gen, showProgress);
        executor.execute(() -> {
            final CheckResult result = ping(snapshot);
            final boolean reload = result.ok && (forceReload || host.needsReload());
            final List<String> cookies = reload ? authenticate(snapshot) : null;
            mainHandler.post(() -> {
                if (gen != generation.get()) {
                    AppLog.d(TAG, "丢弃过期的连接结果 #" + gen + "（当前 #" + generation.get() + "）");
                    return;
                }
                if (result.ok) {
                    AppLog.i(TAG, "连接 #" + gen + " 健康检查通过 " + result.latencyMs + "ms，重新加载=" + reload);
                    host.onConnectSucceeded(gen, reload, cookies, result.latencyMs);
                } else {
                    host.onConnectFailed(gen, result);
                }
            });
        });
        return gen;
    }

    /** 让所有进行中的连接结果失效（例如配置被替换时）。 */
    void invalidatePending() {
        generation.incrementAndGet();
    }

    void shutdown() {
        invalidatePending();
        stopNetworkWatch();
        executor.shutdownNow();
    }

    // ---------------- 公网 HTTP ----------------

    /**
     * 打开 HTTP 连接：只有 URL 与 wanUrl 同源时才配置 mTLS 客户端证书、固定指纹校验并带上网桥令牌；
     * 其他地址使用系统默认 TLS，不带任何凭据。
     */
    static HttpURLConnection openConnection(Context ctx, URL url, TunnelConfig cfg,
                                            ClientCertManager.TlsObservation obs)
            throws IOException, GeneralSecurityException {
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        boolean isWan = cfg != null && "https".equalsIgnoreCase(url.getProtocol())
                && cfg.isWanHostPort(url.getHost(), url.getPort());
        if (isWan) {
            if (conn instanceof HttpsURLConnection) {
                ClientCertManager.configureWanConnection(ctx, (HttpsURLConnection) conn, cfg, obs);
            }
            if (!cfg.token.isEmpty()) {
                conn.setRequestProperty(AppConstants.HEADER_BRIDGE_TOKEN, cfg.token);
            }
        }
        return conn;
    }

    private CheckResult ping(TunnelConfig cfg) {
        CheckResult r = new CheckResult();
        String base = cfg.getNormalizedWanUrl();
        if (base.isEmpty()) {
            r.title = "尚未配置公网地址";
            r.detail = "请扫码或粘贴电脑端配对码。";
            return r;
        }
        long t0 = SystemClock.elapsedRealtime();
        ClientCertManager.TlsObservation obs = new ClientCertManager.TlsObservation();
        HttpURLConnection conn = null;
        try {
            conn = openConnection(appCtx, new URL(base + AppConstants.PING_PATH + "?t=" + System.currentTimeMillis()), cfg, obs);
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(AppConstants.PING_TIMEOUT_MS);
            conn.setReadTimeout(AppConstants.PING_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept", "application/json");
            int code = conn.getResponseCode();
            r.httpCode = code;
            r.latencyMs = Math.max(1, SystemClock.elapsedRealtime() - t0);
            String body = readSmallBody(code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream());
            if (code == 200 && isBridgeOk(body)) {
                r.ok = true;
                return r;
            }
            describeHttpFailure(code, cfg, r);
            AppLog.w(TAG, "健康检查失败: " + r.title + " (" + cfg.getWanOrigin() + ")");
        } catch (Exception e) {
            r.latencyMs = Math.max(1, SystemClock.elapsedRealtime() - t0);
            describeException(e, obs, r);
            AppLog.w(TAG, "健康检查失败: " + r.title + " (" + cfg.getWanOrigin() + "): " + e);
        } finally {
            if (conn != null) conn.disconnect();
        }
        return r;
    }

    /** 沿用原方式：POST /_dsh_bridge_auth 取网桥会话 Cookie，再由界面层写入 CookieManager。 */
    private List<String> authenticate(TunnelConfig cfg) {
        List<String> cookies = new ArrayList<>();
        if (cfg.token.isEmpty()) {
            AppLog.w(TAG, "没有连接令牌，跳过网桥鉴权（页面会显示网桥登录页）");
            return cookies;
        }
        HttpURLConnection conn = null;
        try {
            conn = openConnection(appCtx, new URL(cfg.getNormalizedWanUrl() + AppConstants.AUTH_PATH), cfg, null);
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(AppConstants.AUTH_TIMEOUT_MS);
            conn.setReadTimeout(AppConstants.AUTH_TIMEOUT_MS);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(false);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Accept", "application/json");
            try (OutputStream os = conn.getOutputStream()) {
                os.write("{}".getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            if (code >= 200 && code < 300) {
                Map<String, List<String>> headers = conn.getHeaderFields();
                if (headers != null) {
                    for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
                        if ("set-cookie".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                            cookies.addAll(entry.getValue());
                        }
                    }
                }
                AppLog.i(TAG, "网桥鉴权成功，获得 " + cookies.size() + " 个会话 Cookie");
            } else {
                AppLog.w(TAG, "网桥鉴权失败: HTTP " + code + (code == 401 ? "（令牌无效或已在电脑端重置）" : ""));
            }
        } catch (Exception e) {
            AppLog.w(TAG, "网桥鉴权请求异常: " + e);
        } finally {
            if (conn != null) conn.disconnect();
        }
        return cookies;
    }

    /** 把会话 Cookie 写入 WebView 的 CookieManager（主线程调用）。 */
    static void applyCookies(String baseUrl, List<String> cookies) {
        if (cookies == null || cookies.isEmpty()) return;
        CookieManager cm = CookieManager.getInstance();
        for (String c : cookies) {
            if (c != null && !c.isEmpty()) {
                cm.setCookie(baseUrl, c);
            }
        }
        cm.flush();
    }

    private static boolean isBridgeOk(String body) {
        try {
            JSONObject json = new JSONObject(body);
            return "ok".equals(json.optString("status", "")) && AppConstants.PLUGIN_ID.equals(json.optString("plugin", ""));
        } catch (JSONException e) {
            AppLog.w(TAG, "健康检查返回的不是 JSON: " + e.getMessage());
            return false;
        }
    }

    /** 主框架 HTTP 错误与健康检查共用的错误说明。 */
    static void describeHttpFailure(int code, TunnelConfig cfg, CheckResult r) {
        r.httpCode = code;
        if (code == 200) {
            r.title = "地址可以访问，但不是 DSH 网桥";
            r.detail = "请确认公网地址填写正确（应指向云服务器上的 Nginx mTLS 端口）。";
        } else if (code == 400 || code == 495 || code == 496) {
            r.title = "客户端证书被服务器拒绝 (HTTP " + code + ")";
            r.detail = "请在「设置」中导入正确的 .p12 客户端证书，并核对证书密码。";
        } else if (code == 401) {
            r.title = "连接令牌无效 (HTTP 401)";
            r.detail = cfg.token.isEmpty()
                    ? "当前没有连接令牌，请重新扫描电脑端二维码配对。"
                    : "令牌可能已在电脑端重置，请重新扫描电脑端二维码配对。";
        } else if (code == 403) {
            r.title = "网桥安全策略拒绝访问 (HTTP 403)";
            r.detail = "请检查电脑端插件版本与 Nginx 转发配置。";
        } else if (code == 429) {
            r.title = "鉴权失败次数过多 (HTTP 429)";
            r.detail = "请稍等一分钟后重试，并确认令牌正确。";
        } else if (code == 502 || code == 503 || code == 504) {
            r.title = "云服务器已连通，但电脑端不在线 (HTTP " + code + ")";
            r.detail = "手机已通过云服务器 mTLS 验证，但电脑端 DSH 未开启云端中转、SSH 隧道断开或电脑已休眠/关机。";
        } else if (code >= 300 && code < 400) {
            r.title = "遇到重定向 (HTTP " + code + ")";
            r.detail = "当前网络可能需要网页认证（如酒店/机场 Wi-Fi），请先完成认证。";
        } else {
            r.title = "服务器返回错误 (HTTP " + code + ")";
            r.detail = "请稍后重试；若持续出现，请导出诊断日志排查。";
        }
    }

    private static void describeException(Exception e, ClientCertManager.TlsObservation obs, CheckResult r) {
        if (!obs.untrustedLeafSha256.isEmpty()) {
            r.untrustedFingerprint = obs.untrustedLeafSha256;
            r.title = "服务器证书尚未受信任";
            r.detail = "服务器使用的 HTTPS 证书不受系统信任（常见于自签名证书），首次连接需要确认证书指纹。\nSHA-256: "
                    + obs.untrustedLeafSha256;
        } else if (!obs.pinMismatchLeafSha256.isEmpty()) {
            r.title = "服务器证书与已固定的指纹不一致";
            r.detail = "收到的 SHA-256: " + obs.pinMismatchLeafSha256
                    + "\n如果确认服务器更换了证书，请到「设置」中清除已固定指纹后重新连接；否则可能存在中间人攻击。";
        } else if (e instanceof SocketTimeoutException) {
            r.title = "连接云服务器超时";
            r.detail = "超过 " + (AppConstants.PING_TIMEOUT_MS / 1000) + " 秒没有响应，请检查网络或云服务器状态。";
        } else if (e instanceof UnknownHostException) {
            r.title = "无法解析服务器域名";
            r.detail = "手机当前可能没有网络，或域名配置有误。";
        } else if (e instanceof ConnectException) {
            r.title = "无法连接云服务器端口";
            r.detail = "请检查云服务器防火墙/安全组是否放行 mTLS 端口，以及 Nginx 是否在运行。";
        } else if (e instanceof SSLException) {
            r.title = "TLS 握手失败";
            r.detail = "请检查 .p12 客户端证书是否已导入且密码正确，或服务器 TLS 配置。\n(" + e.getClass().getSimpleName() + ")";
        } else {
            r.title = "连接失败";
            r.detail = e.getClass().getSimpleName() + (e.getMessage() == null ? "" : (": " + e.getMessage()));
        }
    }

    private static String readSmallBody(InputStream is) {
        if (is == null) return "";
        StringBuilder sb = new StringBuilder();
        try (Reader reader = new InputStreamReader(is, StandardCharsets.UTF_8)) {
            char[] buf = new char[1024];
            int n;
            while ((n = reader.read(buf)) != -1 && sb.length() < AppConstants.MAX_PING_BODY_CHARS) {
                sb.append(buf, 0, n);
            }
        } catch (IOException e) {
            AppLog.w(TAG, "读取响应内容失败: " + e);
        }
        return sb.toString();
    }

    // ---------------- 默认网络监听 ----------------

    /** 只关心默认网络的可用/丢失；不覆写 onCapabilitiesChanged，忽略信号强度、带宽变化。 */
    void startNetworkWatch() {
        connectivity = (ConnectivityManager) appCtx.getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivity == null) {
            AppLog.w(TAG, "获取 ConnectivityManager 失败，无法监听网络变化");
            return;
        }
        currentDefault = connectivity.getActiveNetwork();
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                if (network.equals(currentDefault)) return; // 注册时系统会先回调一次当前网络
                currentDefault = network;
                AppLog.i(TAG, "默认网络已切换/可用");
                dispatchNetworkEvent(true);
            }

            @Override
            public void onLost(Network network) {
                if (!network.equals(currentDefault)) return;
                currentDefault = null;
                AppLog.i(TAG, "默认网络已丢失");
                dispatchNetworkEvent(false);
            }
        };
        try {
            connectivity.registerDefaultNetworkCallback(networkCallback);
        } catch (RuntimeException e) {
            AppLog.w(TAG, "注册默认网络回调失败", e);
            networkCallback = null;
        }
    }

    private void dispatchNetworkEvent(boolean available) {
        pendingAvailable = available;
        mainHandler.removeCallbacks(networkEventDispatcher);
        mainHandler.postDelayed(networkEventDispatcher, AppConstants.NETWORK_DEBOUNCE_MS);
    }

    private void stopNetworkWatch() {
        mainHandler.removeCallbacks(networkEventDispatcher);
        if (connectivity != null && networkCallback != null) {
            try {
                connectivity.unregisterNetworkCallback(networkCallback);
            } catch (RuntimeException e) {
                AppLog.w(TAG, "注销网络回调失败", e);
            }
        }
        networkCallback = null;
    }
}
