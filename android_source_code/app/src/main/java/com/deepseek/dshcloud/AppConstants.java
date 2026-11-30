package com.deepseek.dshcloud;

/** 集中定义超时、大小上限、网桥协议路径等常量，避免散落在各处。 */
final class AppConstants {
    private AppConstants() {
    }

    // ---- 网络超时（毫秒） ----
    /** 公网 /_dsh_ping 健康检查的连接与读取超时。 */
    static final int PING_TIMEOUT_MS = 6000;
    /** /_dsh_bridge_auth 取会话 Cookie 的连接与读取超时。 */
    static final int AUTH_TIMEOUT_MS = 6000;
    /** WebView 下载文件的连接超时与读取超时。 */
    static final int DOWNLOAD_CONNECT_TIMEOUT_MS = 10000;
    static final int DOWNLOAD_READ_TIMEOUT_MS = 30000;
    /** 默认网络变化后的防抖时间，避免切网瞬间重复触发健康检查。 */
    static final long NETWORK_DEBOUNCE_MS = 1000;
    /** 连按两次返回键退出的时间窗口。 */
    static final long BACK_EXIT_WINDOW_MS = 2000;
    /** 下载时手动跟随重定向的最大次数（每一跳都重新判断是否与 wanUrl 同源）。 */
    static final int MAX_DOWNLOAD_REDIRECTS = 5;
    /** WebView 渲染进程退出后自动重建的限流：窗口内超过次数就停下等用户点重试，避免死循环。 */
    static final long RENDERER_CRASH_WINDOW_MS = 60000;
    static final int RENDERER_MAX_RECREATES = 3;

    // ---- 大小上限 ----
    static final int MAX_P12_BYTES = 5 * 1024 * 1024;
    static final int MAX_QR_IMAGE_BYTES = 12 * 1024 * 1024;
    static final int QR_IMAGE_MAX_DIM = 1200;
    static final int MAX_PING_BODY_CHARS = 16 * 1024;
    /** 单个日志文件超过该大小就轮转。 */
    static final long LOG_MAX_BYTES = 1024 * 1024;

    // ---- 网桥协议 ----
    static final String PING_PATH = "/_dsh_ping";
    static final String AUTH_PATH = "/_dsh_bridge_auth";
    static final String HEADER_BRIDGE_TOKEN = "X-DSH-Bridge-Token";
    static final String PLUGIN_ID = "dsh-cloud-tunnel";
    static final String PAIRING_SCHEME = "dsh-tunnel";

    // ---- 扫码页（本地资源，以虚拟 https 来源加载） ----
    static final String SCANNER_ORIGIN = "https://localhost";
    static final String SCANNER_BASE_URL = SCANNER_ORIGIN + "/";
    static final String SCANNER_JSQR_URL = SCANNER_ORIGIN + "/jsqr.js";
}
