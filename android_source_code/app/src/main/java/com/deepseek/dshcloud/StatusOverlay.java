package com.deepseek.dshcloud;

import android.content.Context;
import android.graphics.Color;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

/** 连接状态遮罩：进度/失败标题、详情（可选中复制，例如证书指纹）、「重试」与「设置」按钮。 */
final class StatusOverlay {

    interface Actions {
        void onRetryClicked();

        void onSettingsClicked();
    }

    private final Context ctx;
    private View root;
    private ProgressBar progress;
    private TextView title;
    private TextView detail;
    private Button retry;

    StatusOverlay(Context ctx) {
        this.ctx = ctx;
    }

    View build(final Actions actions) {
        FrameLayout wrap = new FrameLayout(ctx);
        wrap.setBackgroundColor(Color.parseColor("#EE0F172A"));
        wrap.setClickable(true);
        wrap.setVisibility(View.GONE);

        LinearLayout card = new LinearLayout(ctx);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(20), dp(22), dp(20), dp(20));
        card.setBackground(UiKit.roundRect(ctx, "#1E293B", 16, "#334155"));

        LinearLayout top = new LinearLayout(ctx);
        top.setOrientation(LinearLayout.HORIZONTAL);
        top.setGravity(Gravity.CENTER_VERTICAL);
        progress = new ProgressBar(ctx);
        LinearLayout.LayoutParams pbLp = new LinearLayout.LayoutParams(dp(24), dp(24));
        pbLp.rightMargin = dp(12);
        top.addView(progress, pbLp);
        title = UiKit.text(ctx, "", "#F8FAFC", 17, true);
        top.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        card.addView(top);

        detail = UiKit.text(ctx, "", "#CBD5E1", 13, false);
        detail.setLineSpacing(dp(4), 1f);
        detail.setPadding(0, dp(12), 0, dp(16));
        detail.setTextIsSelectable(true);
        card.addView(detail);

        LinearLayout row = new LinearLayout(ctx);
        row.setOrientation(LinearLayout.HORIZONTAL);
        retry = UiKit.button(ctx, "🔄 重试", "#2563EB", "#FFFFFF");
        retry.setOnClickListener(v -> actions.onRetryClicked());
        row.addView(retry, UiKit.weighted(8, ctx));
        Button settings = UiKit.button(ctx, "⚙️ 设置", "#334155", "#F8FAFC");
        settings.setOnClickListener(v -> actions.onSettingsClicked());
        row.addView(settings, UiKit.weighted(0, ctx));
        card.addView(row);

        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
        cardLp.leftMargin = dp(20);
        cardLp.rightMargin = dp(20);
        wrap.addView(card, cardLp);
        root = wrap;
        return wrap;
    }

    void show(boolean busy, String titleText, String detailText, boolean showRetry) {
        progress.setVisibility(busy ? View.VISIBLE : View.GONE);
        title.setText(titleText);
        detail.setText(detailText);
        retry.setVisibility(showRetry ? View.VISIBLE : View.GONE);
        root.setVisibility(View.VISIBLE);
    }

    void hide() {
        root.setVisibility(View.GONE);
    }

    boolean isVisible() {
        return root.getVisibility() == View.VISIBLE;
    }

    private int dp(int v) {
        return UiKit.dp(ctx, v);
    }
}
