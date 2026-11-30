package com.deepseek.dshcloud;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.net.Uri;
import android.util.Base64;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.LinearLayout;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;

/**
 * 配对码解析与导入：dsh-tunnel://cfg?d=base64url(JSON)，JSON 字段为 name、wanUrl、token。
 * 旧版电脑生成的码可能多出 lanUrls、localPort，直接忽略。
 * 任何来源（外部链接、扫码、粘贴、网页内链接）导入前一律弹确认框，用户确认后才保存。
 */
final class PairingImporter {
    private static final String TAG = "Pairing";
    private static final String PREFIX = AppConstants.PAIRING_SCHEME + "://";

    interface Callback {
        /** 主线程：当前配置。确认导入时以「点确认那一刻」的配置为准合并，避免用过期快照覆盖。 */
        TunnelConfig currentConfig();

        /** 主线程：用户确认且已保存。 */
        void onPairingSaved(TunnelConfig saved, boolean serverChanged);

        /** 主线程：弹出了对话框，宿主登记后在界面销毁时统一关闭。 */
        void onDialogShown(AlertDialog dialog);
    }

    static final class Pairing {
        final String name;
        final String wanUrl;
        final String token;

        Pairing(String name, String wanUrl, String token) {
            this.name = name;
            this.wanUrl = wanUrl;
            this.token = token;
        }
    }

    private PairingImporter() {
    }

    static Pairing parse(String raw) {
        if (raw == null || raw.trim().isEmpty()) {
            throw new IllegalArgumentException("配对码为空");
        }
        String trimmed = raw.trim();
        if (!trimmed.regionMatches(true, 0, PREFIX, 0, PREFIX.length())) {
            throw new IllegalArgumentException("请使用 " + PREFIX + " 开头的配对码");
        }
        String d = Uri.parse(trimmed).getQueryParameter("d");
        if (d == null || d.trim().isEmpty()) {
            throw new IllegalArgumentException("配对码缺少参数 d");
        }
        String json;
        try {
            byte[] decoded = Base64.decode(d.trim(), Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
            json = new String(decoded, StandardCharsets.UTF_8);
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("配对码不是有效的 Base64URL 编码");
        }
        JSONObject obj;
        try {
            obj = new JSONObject(json);
        } catch (JSONException e) {
            throw new IllegalArgumentException("配对码内容不是有效的 JSON");
        }
        String name = obj.optString("name", "").trim();
        String rawWan = obj.optString("wanUrl", "").trim();
        String wan = TunnelConfig.normalizeHttpsUrl(rawWan);
        String token = obj.optString("token", "").trim();
        if (wan.isEmpty()) {
            throw new IllegalArgumentException(rawWan.isEmpty()
                    ? "配对码里没有公网地址 (wanUrl)，请先在电脑端填写公网地址并开启云端中转"
                    : "公网地址必须是 https:// 开头");
        }
        return new Pairing(name.isEmpty() ? TunnelConfig.DEFAULT_NAME : name, wan, token);
    }

    /** 解析 → 确认框（显示电脑名与公网主机名）→ 用户确认后保存并回调。 */
    static void confirmAndImport(final Activity activity, String raw, final String source, final Callback callback) {
        if (activity.isFinishing() || activity.isDestroyed()) {
            AppLog.w(TAG, "界面已关闭，忽略配对码 (来源=" + source + ")");
            return;
        }
        final Pairing p;
        try {
            p = parse(raw);
        } catch (IllegalArgumentException e) {
            AppLog.w(TAG, "配对码解析失败 (来源=" + source + "): " + e.getMessage());
            UiKit.toast(activity, "无法识别配对码: " + e.getMessage());
            return;
        }
        TunnelConfig current = callback.currentConfig();
        TunnelConfig preview = applyTo(current.copy(), p);
        boolean previewServerChanged = current.isComplete() && !preview.sameServerAs(current);
        AppLog.i(TAG, "收到配对码 (来源=" + source + "): 电脑=" + p.name + " 主机=" + preview.getWanHost()
                + " 端口=" + preview.getWanPort() + " 含令牌=" + !p.token.isEmpty());

        StringBuilder msg = new StringBuilder();
        msg.append("电脑名称：").append(p.name)
                .append("\n公网主机：").append(preview.getWanHost());
        if (preview.getWanPort() != 443) {
            msg.append(":").append(preview.getWanPort());
        }
        msg.append("\n连接令牌：").append(p.token.isEmpty() ? "未包含" : "已包含");
        if (current.isComplete() && !current.getNormalizedWanUrl().equals(preview.getNormalizedWanUrl())) {
            msg.append("\n\n将替换当前电脑「").append(current.name).append("」(")
                    .append(current.getWanHost()).append(")");
            if (p.token.isEmpty()) {
                msg.append("，旧令牌会被清空");
            }
            if (previewServerChanged) {
                msg.append("，并清除已固定的服务器证书指纹");
            }
            msg.append("。");
        }
        msg.append("\n\n只导入你自己电脑生成的配对码。");

        AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle("导入电脑配对信息？")
                .setMessage(msg.toString())
                .setPositiveButton("确认导入", (d, which) -> {
                    // 以确认这一刻的最新配置为基础合并（期间可能固定了指纹或导入了证书）
                    TunnelConfig latest = callback.currentConfig();
                    TunnelConfig next = applyTo(latest.copy(), p);
                    boolean serverChanged = latest.isComplete() && !next.sameServerAs(latest);
                    next.secretsLost = false;
                    boolean stored = next.save(activity);
                    AppLog.i(TAG, "用户确认导入配对码 (来源=" + source + ")，服务器变更=" + serverChanged);
                    if (!stored) {
                        UiKit.toast(activity, "安全存储失败：令牌仅本次有效，下次启动需重新配对（详见诊断日志）");
                    }
                    callback.onPairingSaved(next, serverChanged);
                })
                .setNegativeButton("取消", (d, which) ->
                        AppLog.i(TAG, "用户取消导入配对码 (来源=" + source + ")"))
                .show();
        callback.onDialogShown(dialog);
    }

    /**
     * 合并规则：名称与 wanUrl 以新码为准；新码带 token 就替换；wanUrl 变了且新码没带 token 则清空旧 token；
     * 服务器（host+port）变了则清除已固定的证书指纹。
     */
    static TunnelConfig applyTo(TunnelConfig target, Pairing p) {
        boolean wanChanged = !p.wanUrl.equals(target.getNormalizedWanUrl());
        TunnelConfig before = target.copy();
        target.name = p.name;
        target.wanUrl = p.wanUrl;
        if (!p.token.isEmpty()) {
            target.token = p.token;
        } else if (wanChanged) {
            target.token = "";
        }
        if (!target.sameServerAs(before)) {
            target.pinnedSha256 = "";
        }
        return target;
    }

    /** 粘贴配对码对话框：剪贴板里是配对码时自动填入，点「下一步」进入确认框。 */
    static void showPasteDialog(final Activity activity, final Callback callback) {
        if (activity.isFinishing() || activity.isDestroyed()) return;
        final EditText input = UiKit.input(activity, "粘贴 " + PREFIX + "cfg?d=... 配对码", false);
        input.setSingleLine(false);
        input.setMinLines(2);
        input.setMaxLines(4);
        input.setText(readClipboardCode(activity));
        LinearLayout wrap = new LinearLayout(activity);
        int pad = UiKit.dp(activity, 20);
        wrap.setPadding(pad, UiKit.dp(activity, 12), pad, 0);
        wrap.addView(input, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        AlertDialog dialog = new AlertDialog.Builder(activity)
                .setTitle("粘贴电脑端配对码")
                .setView(wrap)
                .setPositiveButton("下一步", (d, which) ->
                        confirmAndImport(activity, input.getText().toString(), "粘贴", callback))
                .setNegativeButton("取消", null)
                .show();
        callback.onDialogShown(dialog);
    }

    private static String readClipboardCode(Context ctx) {
        try {
            ClipboardManager cm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null || !cm.hasPrimaryClip()) return "";
            ClipData clip = cm.getPrimaryClip();
            if (clip == null || clip.getItemCount() == 0) return "";
            CharSequence text = clip.getItemAt(0).coerceToText(ctx);
            String s = text == null ? "" : text.toString().trim();
            return s.regionMatches(true, 0, PREFIX, 0, PREFIX.length()) ? s : "";
        } catch (RuntimeException e) {
            AppLog.w(TAG, "读取剪贴板失败", e);
            return "";
        }
    }
}
