package com.deepseek.dshcloud;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/** 可拖动的悬浮菜单按钮：显示连接状态圆点，点击打开操作菜单；位置按比例记住。 */
final class FloatingMenuButton {
    private static final String PREFS = "dsh_ui_prefs";
    private static final String KEY_X = "menuXRatio";
    private static final String KEY_Y = "menuYRatio";

    private final Context ctx;
    private final FrameLayout parent;
    private final Runnable onClick;
    private LinearLayout pill;
    private View dot;
    private TextView label;

    FloatingMenuButton(Context ctx, FrameLayout parent, Runnable onClick) {
        this.ctx = ctx;
        this.parent = parent;
        this.onClick = onClick;
    }

    void attach() {
        pill = new LinearLayout(ctx);
        pill.setOrientation(LinearLayout.HORIZONTAL);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        pill.setPadding(dp(10), dp(6), dp(10), dp(6));
        pill.setBackground(UiKit.roundRect(ctx, "#DC0F172A", 20, "#475569"));
        pill.setElevation(dp(6));

        dot = new View(ctx);
        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(Color.parseColor("#F59E0B"));
        dot.setBackground(dotBg);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(8), dp(8));
        dotLp.rightMargin = dp(6);
        pill.addView(dot, dotLp);

        label = UiKit.text(ctx, "☰ 菜单", "#F8FAFC", 11, true);
        pill.addView(label);
        installDrag();

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.TOP | Gravity.END;
        lp.topMargin = dp(10);
        lp.rightMargin = dp(12);
        parent.addView(pill, lp);
        parent.post(this::restorePosition);
    }

    /** 主线程调用。 */
    void setStatus(String colorHex, String text) {
        if (pill == null) return;
        ((GradientDrawable) dot.getBackground()).setColor(Color.parseColor(colorHex));
        label.setText("☰ " + text);
    }

    /** 设置页/扫码页显示时隐藏（悬浮按钮有 elevation，会盖住它们右上角的「返回」）。 */
    void setVisible(boolean visible) {
        if (pill == null) return;
        pill.setVisibility(visible ? View.VISIBLE : View.GONE);
    }

    @SuppressLint("ClickableViewAccessibility")
    private void installDrag() {
        final float[] down = new float[4]; // rawX, rawY, viewX, viewY
        final boolean[] moved = new boolean[1];
        pill.setOnTouchListener((v, ev) -> {
            switch (ev.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    down[0] = ev.getRawX();
                    down[1] = ev.getRawY();
                    down[2] = v.getX();
                    down[3] = v.getY();
                    moved[0] = false;
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = ev.getRawX() - down[0];
                    float dy = ev.getRawY() - down[1];
                    if (Math.hypot(dx, dy) > dp(6)) moved[0] = true;
                    if (moved[0]) {
                        float maxX = Math.max(0, parent.getWidth() - v.getWidth());
                        float maxY = Math.max(0, parent.getHeight() - v.getHeight());
                        v.setX(Math.max(0, Math.min(maxX, down[2] + dx)));
                        v.setY(Math.max(0, Math.min(maxY, down[3] + dy)));
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                    if (moved[0]) {
                        savePosition();
                    } else {
                        onClick.run();
                    }
                    return true;
                default:
                    return false;
            }
        });
    }

    private void savePosition() {
        if (parent.getWidth() <= 0 || parent.getHeight() <= 0) return;
        float maxX = Math.max(1f, parent.getWidth() - pill.getWidth());
        float maxY = Math.max(1f, parent.getHeight() - pill.getHeight());
        prefs().edit().putFloat(KEY_X, pill.getX() / maxX).putFloat(KEY_Y, pill.getY() / maxY).apply();
    }

    private void restorePosition() {
        SharedPreferences sp = prefs();
        float rx = sp.getFloat(KEY_X, -1f);
        float ry = sp.getFloat(KEY_Y, -1f);
        if (rx < 0f || ry < 0f) return;
        if (parent.getWidth() <= pill.getWidth() || parent.getHeight() <= pill.getHeight()) return;
        float maxX = parent.getWidth() - pill.getWidth();
        float maxY = parent.getHeight() - pill.getHeight();
        pill.setX(Math.max(0, Math.min(maxX, rx * maxX)));
        pill.setY(Math.max(0, Math.min(maxY, ry * maxY)));
    }

    private SharedPreferences prefs() {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private int dp(int v) {
        return UiKit.dp(ctx, v);
    }
}
