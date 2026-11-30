package com.deepseek.dshcloud;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * 设置页（单台电脑）：扫码/粘贴配对、名称与公网地址、连接令牌、客户端证书、固定指纹。
 * 证书相关操作（导入/切换/清除指纹）由宿主立即保存；名称、地址、令牌在点「保存并连接」时保存。
 */
final class ConfigOverlayHelper {

    interface Host {
        void onScanRequested();

        void onPasteRequested();

        void onPickP12Requested();

        void onReloadP12Requested(String password);

        void onSystemCertRequested();

        void onClearPinRequested();

        /**
         * 只回传本页可编辑的三项文本。证书模式、别名、.p12 密码、固定指纹由宿主一律从当前配置取，
         * 避免设置页打开期间这些字段被别处更新后，用过期草稿覆盖。
         */
        void onSaveRequested(String name, String wanUrl, String token);

        void onCloseRequested();
    }

    private final Activity activity;
    private final Host host;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private TunnelConfig draft = new TunnelConfig();
    private TextView tvSecretsHint;
    private EditText etName;
    private EditText etWanUrl;
    private EditText etToken;
    private EditText etP12Pass;
    private TextView tvCertStatus;
    private TextView tvPinStatus;
    private Button btnClearPin;
    private boolean tokenVisible;
    private boolean passVisible;
    /** 丢弃过期的异步证书状态刷新结果（只在主线程读写）。 */
    private int certStatusGeneration;

    ConfigOverlayHelper(Activity activity, Host host) {
        this.activity = activity;
        this.host = host;
    }

    View build() {
        FrameLayout backdrop = new FrameLayout(activity);
        backdrop.setBackgroundColor(Color.parseColor("#0F172A"));
        backdrop.setClickable(true);
        backdrop.setFocusable(true);

        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        LinearLayout container = new LinearLayout(activity);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(dp(16), dp(14), dp(16), dp(28));

        LinearLayout header = new LinearLayout(activity);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(0, 0, 0, dp(12));
        header.addView(UiKit.text(activity, "⚙️ 连接设置", "#F8FAFC", 18, true),
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button btnClose = UiKit.smallButton(activity, "返回", "#334155", "#E2E8F0");
        btnClose.setOnClickListener(v -> host.onCloseRequested());
        header.addView(btnClose);
        container.addView(header);

        tvSecretsHint = UiKit.text(activity, "⚠️ 安全存储中的令牌或证书密码无法解密，已清除。请重新扫码配对，并重新导入 .p12 证书。",
                "#FCA5A5", 12, false);
        tvSecretsHint.setVisibility(View.GONE);
        container.addView(tvSecretsHint, UiKit.matchWrap(0, 10, activity));

        // ① 扫码配对
        LinearLayout pairCard = UiKit.card(activity);
        pairCard.addView(UiKit.text(activity, "① 扫码配对", "#F8FAFC", 15, true));
        pairCard.addView(hint("扫描电脑端「手机远程连接」面板的二维码，或粘贴 dsh-tunnel:// 配对码。导入前会先请你确认电脑名与服务器地址。"));
        Button btnScan = UiKit.button(activity, "📷 扫码配对", "#059669", "#FFFFFF");
        btnScan.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        btnScan.setTypeface(Typeface.DEFAULT_BOLD);
        btnScan.setOnClickListener(v -> host.onScanRequested());
        pairCard.addView(btnScan, UiKit.matchWrap(8, 0, activity));
        Button btnPaste = UiKit.button(activity, "📋 粘贴配对码", "#334155", "#F8FAFC");
        btnPaste.setOnClickListener(v -> host.onPasteRequested());
        pairCard.addView(btnPaste, UiKit.matchWrap(8, 0, activity));
        container.addView(pairCard, UiKit.matchWrap(0, 12, activity));

        // ② 电脑与公网地址
        LinearLayout netCard = UiKit.card(activity);
        netCard.addView(UiKit.text(activity, "② 电脑与公网地址", "#F8FAFC", 15, true));
        netCard.addView(label("电脑名称"));
        etName = UiKit.input(activity, "例如：办公电脑", false);
        netCard.addView(etName);
        netCard.addView(label("公网地址（云服务器 Nginx mTLS 端口，必须 https://）"));
        etWanUrl = UiKit.input(activity, "例如：https://dsh.example.com:8443", false);
        netCard.addView(etWanUrl);
        netCard.addView(label("连接令牌（扫码自动填入）"));
        etToken = UiKit.input(activity, "扫码或粘贴配对码后自动填入", true);
        netCard.addView(passwordRow(etToken, true));
        container.addView(netCard, UiKit.matchWrap(0, 12, activity));

        // ③ 客户端证书
        LinearLayout certCard = UiKit.card(activity);
        certCard.addView(UiKit.text(activity, "③ 客户端证书（mTLS）", "#F8FAFC", 15, true));
        certCard.addView(hint("云服务器要求手机出示客户端证书。请导入服务器初始化脚本生成的 dsh-client.p12，或选择系统中已安装的证书。"));
        tvCertStatus = UiKit.text(activity, "", "#FCD34D", 12, false);
        tvCertStatus.setPadding(dp(10), dp(8), dp(10), dp(8));
        tvCertStatus.setBackground(UiKit.roundRect(activity, "#0F172A", 8, "#334155"));
        certCard.addView(tvCertStatus, UiKit.matchWrap(8, 0, activity));
        certCard.addView(label(".p12 证书密码（导入或重新加载证书时使用，无密码请留空）"));
        etP12Pass = UiKit.input(activity, "请输入 .p12 证书密码", true);
        certCard.addView(passwordRow(etP12Pass, false));

        LinearLayout certBtns = new LinearLayout(activity);
        certBtns.setOrientation(LinearLayout.HORIZONTAL);
        certBtns.setPadding(0, dp(10), 0, 0);
        Button btnPickP12 = UiKit.button(activity, "📂 导入 .p12 文件", "#2563EB", "#FFFFFF");
        btnPickP12.setOnClickListener(v -> host.onPickP12Requested());
        certBtns.addView(btnPickP12, UiKit.weighted(8, activity));
        Button btnSystem = UiKit.button(activity, "🔑 选系统证书", "#334155", "#F8FAFC");
        btnSystem.setOnClickListener(v -> host.onSystemCertRequested());
        certBtns.addView(btnSystem, UiKit.weighted(0, activity));
        certCard.addView(certBtns);

        Button btnReload = UiKit.smallButton(activity, "用上面的密码重新加载已导入的 .p12", "#1E293B", "#38BDF8");
        btnReload.setOnClickListener(v -> host.onReloadP12Requested(getP12PasswordInput()));
        certCard.addView(btnReload, UiKit.matchWrap(8, 0, activity));

        tvPinStatus = UiKit.text(activity, "", "#94A3B8", 11, false);
        tvPinStatus.setPadding(0, dp(10), 0, 0);
        tvPinStatus.setTextIsSelectable(true);
        certCard.addView(tvPinStatus);
        btnClearPin = UiKit.smallButton(activity, "清除已固定的服务器证书指纹", "#1E293B", "#FCA5A5");
        btnClearPin.setOnClickListener(v -> host.onClearPinRequested());
        certCard.addView(btnClearPin, UiKit.matchWrap(6, 0, activity));
        container.addView(certCard, UiKit.matchWrap(0, 12, activity));

        Button btnSave = UiKit.button(activity, "💾 保存并连接", "#2563EB", "#FFFFFF");
        btnSave.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        btnSave.setTypeface(Typeface.DEFAULT_BOLD);
        btnSave.setOnClickListener(v -> save());
        LinearLayout.LayoutParams saveLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48));
        saveLp.topMargin = dp(6);
        container.addView(btnSave, saveLp);

        scroll.addView(container);
        backdrop.addView(scroll);
        return backdrop;
    }

    /** 用配置填充全部字段。 */
    void bind(TunnelConfig cfg) {
        draft = cfg.copy();
        etName.setText(draft.name);
        etWanUrl.setText(draft.getNormalizedWanUrl());
        etToken.setText(draft.token);
        etP12Pass.setText(draft.p12Password);
        tvSecretsHint.setVisibility(draft.secretsLost ? View.VISIBLE : View.GONE);
        refreshCertStatus();
    }

    /** 只刷新证书相关字段，保留用户正在编辑的名称、地址、令牌。 */
    void bindCert(TunnelConfig cfg) {
        draft.certMode = cfg.certMode;
        draft.systemCertAlias = cfg.systemCertAlias;
        draft.p12Password = cfg.p12Password;
        draft.pinnedSha256 = cfg.pinnedSha256;
        etP12Pass.setText(cfg.p12Password);
        refreshCertStatus();
    }

    String getP12PasswordInput() {
        return etP12Pass.getText().toString();
    }

    private void save() {
        String wan = TunnelConfig.normalizeHttpsUrl(etWanUrl.getText().toString());
        if (wan.isEmpty()) {
            UiKit.toast(activity, "请填写 https:// 开头的有效公网地址");
            return;
        }
        String name = etName.getText().toString().trim();
        host.onSaveRequested(name.isEmpty() ? TunnelConfig.DEFAULT_NAME : name, wan,
                etToken.getText().toString().trim());
    }

    /** 证书状态可能要访问 KeyChain，放到后台线程读取。 */
    private void refreshCertStatus() {
        final int gen = ++certStatusGeneration;
        final TunnelConfig snapshot = draft.copy();
        tvCertStatus.setText("正在读取证书状态…");
        tvCertStatus.setTextColor(Color.parseColor("#94A3B8"));
        new Thread(() -> {
            ClientCertManager.CertIdentity id = ClientCertManager.getIdentity(activity, snapshot);
            final String[] status = describeCert(snapshot, id, ClientCertManager.getLastError());
            mainHandler.post(() -> {
                if (gen != certStatusGeneration || activity.isFinishing() || activity.isDestroyed()) return;
                tvCertStatus.setText(status[0]);
                tvCertStatus.setTextColor(Color.parseColor(status[1]));
            });
        }, "dsh-cert-status").start();

        String pin = ClientCertManager.normalizeFingerprint(draft.pinnedSha256);
        if (pin.isEmpty()) {
            tvPinStatus.setText("服务器证书指纹：未固定（服务器使用自签名证书时，首次连接会请你确认指纹）");
            btnClearPin.setVisibility(View.GONE);
        } else {
            tvPinStatus.setText("已固定服务器证书指纹 (SHA-256)：\n" + pin);
            btnClearPin.setVisibility(View.VISIBLE);
        }
    }

    private static String[] describeCert(TunnelConfig cfg, ClientCertManager.CertIdentity id, String error) {
        if (id != null && id.isValid()) {
            return new String[]{"✅ " + id.summary(), "#34D399"};
        }
        if (TunnelConfig.CERT_NONE.equals(cfg.certMode)) {
            return new String[]{"⚠️ 尚未配置客户端证书，连接云服务器前请先导入 .p12", "#FCD34D"};
        }
        return new String[]{"❌ " + (error.isEmpty() ? "证书不可用" : error), "#FCA5A5"};
    }

    private LinearLayout passwordRow(final EditText field, final boolean isToken) {
        LinearLayout row = new LinearLayout(activity);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.addView(field, UiKit.weighted(8, activity));
        final Button eye = UiKit.smallButton(activity, "显示", "#334155", "#CBD5E1");
        eye.setOnClickListener(v -> {
            boolean visible;
            if (isToken) {
                tokenVisible = UiKit.togglePasswordVisible(field, tokenVisible);
                visible = tokenVisible;
            } else {
                passVisible = UiKit.togglePasswordVisible(field, passVisible);
                visible = passVisible;
            }
            eye.setText(visible ? "隐藏" : "显示");
        });
        row.addView(eye);
        return row;
    }

    private TextView label(String txt) {
        TextView tv = UiKit.text(activity, txt, "#CBD5E1", 12, false);
        tv.setPadding(0, dp(10), 0, dp(4));
        return tv;
    }

    private TextView hint(String txt) {
        TextView tv = UiKit.text(activity, txt, "#94A3B8", 12, false);
        tv.setPadding(0, dp(4), 0, 0);
        return tv;
    }

    private int dp(int v) {
        return UiKit.dp(activity, v);
    }
}
