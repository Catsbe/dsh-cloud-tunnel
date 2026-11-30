package com.deepseek.dshcloud;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.WebView;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.regex.Pattern;

/**
 * 落盘日志：files/logs/app.log，超过 1MB 轮转，保留 app.log / app.1.log / app.2.log 三份。
 * 所有写入都经过 {@link #redact(String)} 脱敏，令牌、密码、Cookie、Authorization 不会落盘。
 */
final class AppLog {
    private static final String LOGCAT_TAG = "DSHCloud";
    private static final String DIR_NAME = "logs";
    /** 下标越大越旧：[0]=app.log（当前），[1]=app.1.log，[2]=app.2.log。 */
    private static final String[] FILE_NAMES = {"app.log", "app.1.log", "app.2.log"};
    private static final String PREFS = "dsh_app_log";
    private static final String KEY_LAST_EXIT_TS = "last_exit_ts";
    private static final int MIN_SECRET_LENGTH = 6;
    private static final String MASK = "***";

    private static final Object LOCK = new Object();
    private static final Set<String> SECRETS = new CopyOnWriteArraySet<>();
    /** 仅在持有 LOCK 时使用（SimpleDateFormat 非线程安全）。 */
    private static final SimpleDateFormat TS_FORMAT = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US);
    private static volatile File logDir;
    private static boolean crashHandlerInstalled;

    /** 脱敏规则：与 REPLACEMENTS 一一对应。 */
    private static final Pattern[] PATTERNS = {
            // 配对码里的 d= 参数是含令牌的 Base64
            Pattern.compile("(?i)(dsh-tunnel://[^\\s\"']*?[?&]d=)[^\\s&\"']+"),
            // 敏感请求/响应头：整行值打码
            Pattern.compile("(?i)\\b(x-dsh-bridge-token|authorization|set-cookie|cookie)(\\s*[:=]\\s*)[^\\r\\n]*"),
            Pattern.compile("(?i)\\b(bearer)\\s+[A-Za-z0-9._~+/=-]+"),
            // key=value / "key":"value" 形式的令牌与密码
            Pattern.compile("(?i)(\"?\\b(?:token|bridgeToken|password|passwd|p12Password|secret)\"?\\s*[:=]\\s*\"?)[^\\s\"&;,]+"),
            // 网桥/DSH 会话 Cookie 的 name=value
            Pattern.compile("(?i)\\b(dsh[\\w-]*)=([^;\\s&\"']+)")
    };
    private static final String[] REPLACEMENTS = {
            "$1" + MASK,
            "$1$2" + MASK,
            "$1 " + MASK,
            "$1" + MASK,
            "$1=" + MASK
    };

    private AppLog() {
    }

    /** 幂等：确定日志目录。须在任何其他日志调用前执行一次。 */
    static void init(Context ctx) {
        File dir = new File(ctx.getApplicationContext().getFilesDir(), DIR_NAME);
        if (!dir.isDirectory() && !dir.mkdirs()) {
            Log.w(LOGCAT_TAG, "无法创建日志目录: " + dir.getAbsolutePath());
        }
        logDir = dir;
    }

    static void d(String tag, String msg) {
        write("D", tag, msg, null);
    }

    static void i(String tag, String msg) {
        write("I", tag, msg, null);
    }

    static void w(String tag, String msg) {
        write("W", tag, msg, null);
    }

    static void w(String tag, String msg, Throwable t) {
        write("W", tag, msg, t);
    }

    static void e(String tag, String msg) {
        write("E", tag, msg, null);
    }

    static void e(String tag, String msg, Throwable t) {
        write("E", tag, msg, t);
    }

    /** 登记需要打码的明文（令牌、p12 密码等）；过短的值不登记，避免误伤普通文本。 */
    static void registerSecret(String value) {
        if (value == null) return;
        String v = value.trim();
        if (v.length() >= MIN_SECRET_LENGTH) {
            SECRETS.add(v);
        }
    }

    /** 统一脱敏：先替换已登记的明文，再按模式打码 token=、Cookie:、Authorization:、X-DSH-Bridge-Token 等。 */
    static String redact(String input) {
        if (input == null || input.isEmpty()) return input == null ? "" : input;
        String out = input;
        for (String secret : SECRETS) {
            if (out.contains(secret)) {
                out = out.replace(secret, MASK);
            }
        }
        for (int i = 0; i < PATTERNS.length; i++) {
            out = PATTERNS[i].matcher(out).replaceAll(REPLACEMENTS[i]);
        }
        return out;
    }

    static String stackTraceOf(Throwable t) {
        StringWriter sw = new StringWriter();
        PrintWriter pw = new PrintWriter(sw);
        t.printStackTrace(pw);
        pw.flush();
        return sw.toString();
    }

    private static void write(String level, String tag, String msg, Throwable t) {
        String body = msg == null ? "" : msg;
        if (t != null) {
            body = body + "\n" + stackTraceOf(t);
        }
        body = redact(body);
        logcat(level, tag, body);
        File dir = logDir;
        if (dir == null) return;
        synchronized (LOCK) {
            String line = TS_FORMAT.format(new Date()) + " " + level + "/" + tag
                    + " [" + Thread.currentThread().getName() + "] " + body + "\n";
            appendLocked(dir, line);
        }
    }

    private static void logcat(String level, String tag, String body) {
        String text = tag + ": " + body;
        switch (level) {
            case "E":
                Log.e(LOGCAT_TAG, text);
                break;
            case "W":
                Log.w(LOGCAT_TAG, text);
                break;
            case "I":
                Log.i(LOGCAT_TAG, text);
                break;
            default:
                Log.d(LOGCAT_TAG, text);
                break;
        }
    }

    private static void appendLocked(File dir, String line) {
        File current = new File(dir, FILE_NAMES[0]);
        if (current.length() >= AppConstants.LOG_MAX_BYTES) {
            rotateLocked(dir);
        }
        try (FileOutputStream fos = new FileOutputStream(current, true)) {
            fos.write(line.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            // 日志系统自身故障只能退回 logcat，不能再递归写文件
            Log.w(LOGCAT_TAG, "写日志文件失败: " + e);
        }
    }

    private static void rotateLocked(File dir) {
        for (int i = FILE_NAMES.length - 1; i > 0; i--) {
            File src = new File(dir, FILE_NAMES[i - 1]);
            File dst = new File(dir, FILE_NAMES[i]);
            if (!src.exists()) continue;
            if (dst.exists() && !dst.delete()) {
                Log.w(LOGCAT_TAG, "删除旧日志失败: " + dst.getName());
            }
            if (!src.renameTo(dst)) {
                Log.w(LOGCAT_TAG, "日志轮转重命名失败: " + src.getName());
            }
        }
    }

    /** 未捕获异常：先同步把完整堆栈写进日志，再交给原来的默认 handler（系统崩溃弹窗/退出）。 */
    static void installCrashHandler() {
        synchronized (LOCK) {
            if (crashHandlerInstalled) return;
            crashHandlerInstalled = true;
        }
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread thread, Throwable ex) {
                try {
                    write("E", "Crash", "未捕获异常，进程即将退出 (thread=" + thread.getName() + ")", ex);
                } catch (Throwable logError) {
                    Log.e(LOGCAT_TAG, "崩溃日志写入失败", logError);
                }
                if (previous != null) {
                    previous.uncaughtException(thread, ex);
                } else {
                    android.os.Process.killProcess(android.os.Process.myPid());
                    System.exit(10);
                }
            }
        });
    }

    /** 版本号运行时从 PackageManager 读取，不在代码里硬编码。 */
    @SuppressWarnings("deprecation")
    static String describeEnvironment(Context ctx) {
        String versionName = "?";
        long versionCode = -1;
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            versionName = pi.versionName;
            versionCode = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
        } catch (PackageManager.NameNotFoundException e) {
            w("App", "读取版本信息失败", e);
        }
        String webView = "未知";
        if (Build.VERSION.SDK_INT >= 26) {
            PackageInfo wv = WebView.getCurrentWebViewPackage();
            if (wv != null) {
                webView = wv.packageName + " " + wv.versionName;
            }
        }
        return "versionName=" + versionName + " versionCode=" + versionCode
                + " Android " + Build.VERSION.RELEASE + " (API " + Build.VERSION.SDK_INT + ")"
                + " 设备=" + Build.MANUFACTURER + " " + Build.MODEL
                + " WebView=" + webView;
    }

    static void logStartupInfo(Context ctx) {
        i("App", "应用启动 " + describeEnvironment(ctx));
    }

    /**
     * API 30+：读取系统记录的历史进程退出原因（崩溃、ANR、被系统杀死、低内存等），
     * 覆盖「进程被直接终止、程序内来不及记录」的情况。只记录比上次已记录时间更新的条目。
     */
    static void logHistoricalExitReasons(Context ctx) {
        if (Build.VERSION.SDK_INT < 30) {
            d("ExitInfo", "系统版本低于 Android 11，无法读取历史退出原因");
            return;
        }
        try {
            ExitReasonsApi30.log(ctx.getApplicationContext());
        } catch (RuntimeException e) {
            w("ExitInfo", "读取历史退出原因失败", e);
        }
    }

    /** 单独的嵌套类，避免低版本系统校验 AppLog 时解析 API 30 的类。 */
    private static final class ExitReasonsApi30 {
        static void log(Context ctx) {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            if (am == null) {
                w("ExitInfo", "获取 ActivityManager 失败");
                return;
            }
            List<ApplicationExitInfo> infos = am.getHistoricalProcessExitReasons(ctx.getPackageName(), 0, 16);
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            long lastLogged = sp.getLong(KEY_LAST_EXIT_TS, 0L);
            long newest = lastLogged;
            int logged = 0;
            // 系统按时间从新到旧返回，倒序遍历以按时间先后写入
            for (int idx = infos.size() - 1; idx >= 0; idx--) {
                ApplicationExitInfo info = infos.get(idx);
                long ts = info.getTimestamp();
                if (ts <= lastLogged) continue;
                newest = Math.max(newest, ts);
                int reason = info.getReason();
                String text = "历史进程退出: 原因=" + reasonName(reason) + "(" + reason + ")"
                        + " 时间=" + formatTime(ts)
                        + " pid=" + info.getPid()
                        + " status=" + info.getStatus()
                        + " importance=" + info.getImportance()
                        + " pss=" + info.getPss() + "KB rss=" + info.getRss() + "KB"
                        + " 描述=" + info.getDescription();
                if (isAbnormal(reason, info.getStatus())) {
                    w("ExitInfo", text);
                } else {
                    i("ExitInfo", text);
                }
                logged++;
            }
            if (newest > lastLogged) {
                sp.edit().putLong(KEY_LAST_EXIT_TS, newest).apply();
            }
            d("ExitInfo", "本次新记录 " + logged + " 条历史退出原因");
        }

        static boolean isAbnormal(int reason, int status) {
            if (reason == ApplicationExitInfo.REASON_EXIT_SELF) return status != 0;
            return reason != ApplicationExitInfo.REASON_USER_REQUESTED
                    && reason != ApplicationExitInfo.REASON_USER_STOPPED;
        }

        static String reasonName(int reason) {
            switch (reason) {
                case ApplicationExitInfo.REASON_EXIT_SELF:
                    return "EXIT_SELF 自行退出";
                case ApplicationExitInfo.REASON_SIGNALED:
                    return "SIGNALED 被信号终止";
                case ApplicationExitInfo.REASON_LOW_MEMORY:
                    return "LOW_MEMORY 低内存被系统杀死";
                case ApplicationExitInfo.REASON_CRASH:
                    return "CRASH Java 崩溃";
                case ApplicationExitInfo.REASON_CRASH_NATIVE:
                    return "CRASH_NATIVE 原生崩溃";
                case ApplicationExitInfo.REASON_ANR:
                    return "ANR 应用无响应";
                case ApplicationExitInfo.REASON_INITIALIZATION_FAILURE:
                    return "INITIALIZATION_FAILURE 初始化失败";
                case ApplicationExitInfo.REASON_PERMISSION_CHANGE:
                    return "PERMISSION_CHANGE 权限变更";
                case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE:
                    return "EXCESSIVE_RESOURCE_USAGE 资源占用过高";
                case ApplicationExitInfo.REASON_USER_REQUESTED:
                    return "USER_REQUESTED 用户强行停止";
                case ApplicationExitInfo.REASON_USER_STOPPED:
                    return "USER_STOPPED 用户停止";
                case ApplicationExitInfo.REASON_DEPENDENCY_DIED:
                    return "DEPENDENCY_DIED 依赖进程退出";
                case ApplicationExitInfo.REASON_OTHER:
                    return "OTHER 系统其他原因";
                default:
                    return "UNKNOWN";
            }
        }
    }

    private static String formatTime(long ts) {
        synchronized (LOCK) {
            return TS_FORMAT.format(new Date(ts));
        }
    }

    /** 当前日志文件（从旧到新），供导出与诊断使用。 */
    private static byte[] snapshotLogs() throws IOException {
        File dir = logDir;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (dir == null) return out.toByteArray();
        synchronized (LOCK) {
            byte[] buf = new byte[8192];
            for (int i = FILE_NAMES.length - 1; i >= 0; i--) {
                File f = new File(dir, FILE_NAMES[i]);
                if (!f.isFile()) continue;
                out.write(("\n===== " + FILE_NAMES[i] + " =====\n").getBytes(StandardCharsets.UTF_8));
                try (FileInputStream in = new FileInputStream(f)) {
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                    }
                }
            }
        }
        return out.toByteArray();
    }

    /** 后台线程导出，结束后在主线程用 Toast 提示结果（使用 Application Context，界面关闭也不受影响）。 */
    static void exportAsync(Context ctx, final Uri target) {
        final Context app = ctx.getApplicationContext();
        final Handler mainHandler = new Handler(Looper.getMainLooper());
        new Thread(() -> {
            String result;
            try {
                exportTo(app, target);
                result = "诊断日志已导出";
            } catch (IOException | RuntimeException e) {
                w("App", "导出诊断日志失败", e);
                result = "导出失败: " + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            }
            final String message = result;
            mainHandler.post(() -> UiKit.toast(app, message));
        }, "dsh-log-export").start();
    }

    /** 按时间顺序合并三份日志写入用户通过 SAF 选择的位置。在后台线程调用。 */
    static void exportTo(Context ctx, Uri target) throws IOException {
        byte[] logs = snapshotLogs();
        String header = "DSH 云端直连 诊断日志\n导出时间: " + formatTime(System.currentTimeMillis())
                + "\n" + describeEnvironment(ctx) + "\n";
        try (OutputStream os = ctx.getContentResolver().openOutputStream(target)) {
            if (os == null) throw new IOException("无法打开导出目标文件");
            os.write(header.getBytes(StandardCharsets.UTF_8));
            os.write(logs);
            os.flush();
        }
        i("App", "诊断日志已导出 (" + logs.length + " 字节)");
    }
}
