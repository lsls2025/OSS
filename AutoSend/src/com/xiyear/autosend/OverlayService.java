package com.xiyear.autosend;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

/**
 * 悬浮窗控制面板：常驻无障碍之外的一个悬浮球，点开后可开始/暂停、调间隔/上限/模式，
 * 并支持收起成球、放大成完整设置卡片；必须先开悬浮窗，不再从主界面直接开始发送。
 */
public class OverlayService extends Service {
    private static final int NOTIF_ID = 1002;
    private static final String CHANNEL_ID = "autosend_overlay";
    private static final int REQ_OVERLAY = 31;

    private static volatile boolean serviceAlive = false;

    private WindowManager wm;
    private WindowManager.LayoutParams lp;
    private FrameLayout root;
    private BallView ball;
    private LinearLayout panel;
    private LinearLayout extraBox;
    private View dotView;
    private TextView headStatus, progressLine, intervalVal, maxVal;
    private Button actionBtn, modeBtn, lockBtn, sizeBtn, settingsBtn, closeBtn;
    private Button ivMinus, ivPlus, maxMinus, maxPlus;
    private final List<Button> intervalPresetBtns = new ArrayList<>();
    private final List<Integer> intervalPresetVals = new ArrayList<>();
    private final List<Button> maxPresetBtns = new ArrayList<>();
    private final List<Integer> maxPresetVals = new ArrayList<>();

    private SharedPreferences sp;
    private final Handler handler = new Handler(Looper.getMainLooper());

    private boolean overlayShown = false;
    private boolean expanded = false;
    private boolean large = false;

    private long countdownEnd = 0L;
    private String countdownPkg = "";

    private float downRawX, downRawY;
    private int startX, startY;
    private boolean dragged = false;

    public static boolean isRunning() {
        return serviceAlive;
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private final Runnable refreshRunnable = new Runnable() {
        @Override
        public void run() {
            if (!overlayShown) return;
            updateUi();
            handler.postDelayed(this, 300);
        }
    };

    private final Runnable countdownTick = new Runnable() {
        @Override
        public void run() {
            if (countdownEnd == 0) return;
            long now = SystemClock.uptimeMillis();
            if (now >= countdownEnd) {
                String pkg = countdownPkg;
                if (pkg.isEmpty()) pkg = AutoSendService.currentTargetPackageStatic();
                countdownEnd = 0;
                sp.edit()
                        .putString(Config.KEY_LOCK_PKG, pkg)
                        .putInt(Config.KEY_SENT_COUNT, 0)
                        .putBoolean(Config.KEY_RUNNING, true)
                        .apply();
                updateUi();
                return;
            }
            updateUi();
            handler.postDelayed(this, 200);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        serviceAlive = true;
        sp = Config.sp(this);
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        startAsForeground();
        if (!canOverlay()) {
            sp.edit().putBoolean(Config.KEY_OVERLAY_WANT, false).apply();
            stopSelf();
            return;
        }
        showOverlay();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!overlayShown && canOverlay()) showOverlay();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        overlayShown = false;
        handler.removeCallbacks(refreshRunnable);
        handler.removeCallbacks(countdownTick);
        // 关掉悬浮窗即停止发送，避免无人看守时继续发
        if (sp != null) {
            sp.edit().putBoolean(Config.KEY_RUNNING, false).putString(Config.KEY_LOCK_PKG, "").apply();
        }
        try {
            if (root != null && root.isAttachedToWindow()) wm.removeView(root);
        } catch (Throwable ignored) {}
        root = null;
        serviceAlive = false;
        try { stopForeground(true); } catch (Throwable ignored) {}
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean canOverlay() {
        if (Build.VERSION.SDK_INT >= 23) {
            try { return Settings.canDrawOverlays(this); } catch (Throwable t) { return false; }
        }
        return true;
    }

    private void startAsForeground() {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "悬浮窗控制",
                        NotificationManager.IMPORTANCE_LOW);
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(this, 0, open, piFlags);
            Notification.Builder b = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(this, CHANNEL_ID)
                    : new Notification.Builder(this);
            b.setSmallIcon(android.R.drawable.ic_menu_manage)
                    .setContentTitle("自动连发悬浮窗")
                    .setContentText("点悬浮球可开始/暂停和调整设置")
                    .setOngoing(true)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(pi);
            Notification notif = b.build();
            if (Build.VERSION.SDK_INT >= 34) {
                try {
                    startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
                    return;
                } catch (Throwable ignored) {}
            }
            startForeground(NOTIF_ID, notif);
        } catch (Throwable ignored) {}
    }

    // ==================== 视图样式工具 ====================

    private GradientDrawable roundRect(int fill, int radiusDp, int strokeColor, int strokeDp) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setCornerRadius(dp(radiusDp));
        if (strokeDp > 0) g.setStroke(dp(strokeDp), strokeColor);
        return g;
    }

    private GradientDrawable circle(int fill) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setShape(GradientDrawable.OVAL);
        return g;
    }

    private TextView tv(String text, float sizeSp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private Button chip(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        b.setTextColor(0xFF334155);
        b.setBackground(roundRect(0xFFF1F5F9, 17, 0xFFE2E8F0, 1));
        b.setPadding(0, 0, 0, 0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        return b;
    }

    private void styleChip(Button b, boolean active) {
        styleChip(b, active, false);
    }

    private void styleChip(Button b, boolean active, boolean danger) {
        if (danger) {
            b.setBackground(roundRect(0xFFFEF2F2, 17, 0xFFFECACA, 1));
            b.setTextColor(0xFFDC2626);
        } else if (active) {
            b.setBackground(roundRect(0xFF2563EB, 17, 0xFF2563EB, 1));
            b.setTextColor(Color.WHITE);
        } else {
            b.setBackground(roundRect(0xFFF1F5F9, 17, 0xFFE2E8F0, 1));
            b.setTextColor(0xFF334155);
        }
    }

    private Button smallBtn(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        b.setTextColor(0xFF334155);
        b.setBackground(roundRect(0xFFF1F5F9, 17, 0xFFE2E8F0, 1));
        b.setPadding(0, 0, 0, 0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        return b;
    }

    private LinearLayout.LayoutParams llp(int w, int h) {
        return new LinearLayout.LayoutParams(w, h);
    }

    private LinearLayout.LayoutParams llp(int w, int h, float weight) {
        return new LinearLayout.LayoutParams(w, h, weight);
    }

    private LinearLayout.LayoutParams llpMargin(int w, int h, float weight, int left, int top, int right, int bottom) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(w, h, weight);
        p.setMargins(dp(left), dp(top), dp(right), dp(bottom));
        return p;
    }

    // ==================== 构建悬浮窗 ====================

    private void showOverlay() {
        if (overlayShown) return;
        root = new FrameLayout(this);

        // 收起状态：圆形悬浮球
        ball = new BallView(this);
        FrameLayout.LayoutParams ballLp = new FrameLayout.LayoutParams(dp(56), dp(56));
        root.addView(ball, ballLp);

        // 展开状态：面板
        panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(15), dp(12), dp(15), dp(12));
        panel.setBackground(roundRect(0xF8FFFFFF, 22, 0xFFE2E8F0, 1));
        panel.setVisibility(View.GONE);
        FrameLayout.LayoutParams panelLp = new FrameLayout.LayoutParams(dp(274), ViewGroup.LayoutParams.WRAP_CONTENT);
        root.addView(panel, panelLp);

        // ---- 顶栏（可拖动）----
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(0, dp(2), 0, dp(6));
        header.setOnTouchListener(new DragTouch(false));

        dotView = new View(this);
        dotView.setBackground(circle(0xFF94A3B8));
        header.addView(dotView, new LinearLayout.LayoutParams(dp(10), dp(10)));

        TextView title = tv("自动连发", 16, 0xFF0F172A, true);
        header.addView(title, llpMargin(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 7, 0, 0, 0));

        headStatus = tv("待命", 12, 0xFF64748B, false);
        header.addView(headStatus, llpMargin(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, 1f, 8, 0, 0, 0));

        Button collapseBtn = chip("—");
        collapseBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        collapseBtn.setOnClickListener(v -> setExpanded(false));
        header.addView(collapseBtn, llp(dp(34), dp(28)));
        panel.addView(header);

        progressLine = tv("", 11.5f, 0xFF64748B, false);
        panel.addView(progressLine, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 8));

        // ---- 开始/暂停 ----
        actionBtn = new Button(this);
        actionBtn.setAllCaps(false);
        actionBtn.setText("开始发送");
        actionBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        actionBtn.setTypeface(Typeface.DEFAULT_BOLD);
        actionBtn.setTextColor(Color.WHITE);
        actionBtn.setBackground(roundRect(0xFF16A34A, 22, 0xFF16A34A, 0));
        actionBtn.setPadding(0, 0, 0, 0);
        actionBtn.setMinHeight(0);
        actionBtn.setMinimumHeight(0);
        actionBtn.setOnClickListener(v -> onActionClick());
        panel.addView(actionBtn, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, dp(44), 0f, 0, 0, 0, 10));

        // ---- 模式 / 锁定 ----
        LinearLayout modeRow = new LinearLayout(this);
        modeRow.setOrientation(LinearLayout.HORIZONTAL);
        modeBtn = chip("模式：顺序");
        modeBtn.setOnClickListener(v -> {
            boolean seq = "seq".equals(sp.getString(Config.KEY_MODE, "seq"));
            sp.edit().putString(Config.KEY_MODE, seq ? "rand" : "seq").apply();
            updateUi();
        });
        modeRow.addView(modeBtn, llpMargin(0, dp(34), 1f, 0, 0, 3, 0));
        lockBtn = chip("仅QQ：开");
        lockBtn.setOnClickListener(v -> {
            boolean on = sp.getBoolean(Config.KEY_LOCK_ON, true);
            sp.edit().putBoolean(Config.KEY_LOCK_ON, !on).apply();
            updateUi();
        });
        modeRow.addView(lockBtn, llpMargin(0, dp(34), 1f, 3, 0, 0, 0));
        panel.addView(modeRow, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 7));

        // ---- 间隔 ----
        LinearLayout intervalRow = new LinearLayout(this);
        intervalRow.setOrientation(LinearLayout.HORIZONTAL);
        intervalRow.setGravity(Gravity.CENTER_VERTICAL);
        intervalRow.addView(tv("间隔", 12, 0xFF475569, false), llp(dp(38), ViewGroup.LayoutParams.WRAP_CONTENT));
        ivMinus = smallBtn("−");
        ivMinus.setOnClickListener(v -> changeInterval(-1));
        intervalRow.addView(ivMinus, llp(dp(34), dp(30)));
        intervalVal = tv("400 ms", 13, 0xFF0F172A, true);
        intervalVal.setGravity(Gravity.CENTER);
        intervalRow.addView(intervalVal, llp(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        ivPlus = smallBtn("+");
        ivPlus.setOnClickListener(v -> changeInterval(1));
        intervalRow.addView(ivPlus, llp(dp(34), dp(30)));
        panel.addView(intervalRow, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 6));

        // ---- 上限 ----
        LinearLayout maxRow = new LinearLayout(this);
        maxRow.setOrientation(LinearLayout.HORIZONTAL);
        maxRow.setGravity(Gravity.CENTER_VERTICAL);
        maxRow.addView(tv("上限", 12, 0xFF475569, false), llp(dp(38), ViewGroup.LayoutParams.WRAP_CONTENT));
        maxMinus = smallBtn("−");
        maxMinus.setOnClickListener(v -> changeMax(-1));
        maxRow.addView(maxMinus, llp(dp(34), dp(30)));
        maxVal = tv("不限", 13, 0xFF0F172A, true);
        maxVal.setGravity(Gravity.CENTER);
        maxRow.addView(maxVal, llp(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        maxPlus = smallBtn("+");
        maxPlus.setOnClickListener(v -> changeMax(1));
        maxRow.addView(maxPlus, llp(dp(34), dp(30)));
        panel.addView(maxRow, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 6));

        // ---- 放大后多出来的设置区域 ----
        extraBox = new LinearLayout(this);
        extraBox.setOrientation(LinearLayout.VERTICAL);
        extraBox.setVisibility(View.GONE);
        panel.addView(extraBox, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        buildExtraBox();

        // ---- 底部：放大 / 完整设置 / 关闭 ----
        LinearLayout footer = new LinearLayout(this);
        footer.setOrientation(LinearLayout.HORIZONTAL);
        sizeBtn = chip("放大");
        sizeBtn.setOnClickListener(v -> toggleLarge());
        footer.addView(sizeBtn, llpMargin(0, dp(32), 1f, 0, 0, 3, 0));
        settingsBtn = chip("完整设置");
        settingsBtn.setOnClickListener(v -> openMain());
        footer.addView(settingsBtn, llpMargin(0, dp(32), 1f, 2, 0, 2, 0));
        closeBtn = chip("关闭");
        closeBtn.setOnClickListener(v -> closeOverlay());
        footer.addView(closeBtn, llpMargin(0, dp(32), 1f, 3, 0, 0, 0));
        panel.addView(footer, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 8, 0, 0));

        attachDrag(ball, true);
        header.setOnTouchListener(new DragTouch(false));

        // 初始位置：屏幕右侧中上部
        DisplayMetrics dm = getResources().getDisplayMetrics();
        lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                Build.VERSION.SDK_INT >= 26
                        ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                        : WindowManager.LayoutParams.TYPE_PHONE,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        lp.x = Math.max(0, dm.widthPixels - dp(72));
        lp.y = (int) (dm.heightPixels * 0.34f);

        try {
            wm.addView(root, lp);
            overlayShown = true;
        } catch (Throwable t) {
            overlayShown = false;
            sp.edit().putBoolean(Config.KEY_OVERLAY_WANT, false).apply();
            stopSelf();
            return;
        }
        updateUi();
        handler.removeCallbacks(refreshRunnable);
        handler.postDelayed(refreshRunnable, 300);
    }

    private void buildExtraBox() {
        View divider = new View(this);
        divider.setBackgroundColor(0xFFE2E8F0);
        LinearLayout.LayoutParams divLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1));
        divLp.setMargins(0, dp(4), 0, dp(8));
        extraBox.addView(divider, divLp);

        extraBox.addView(tv("间隔快捷", 11, 0xFF64748B, false), llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 4));
        LinearLayout ipRow = new LinearLayout(this);
        ipRow.setOrientation(LinearLayout.HORIZONTAL);
        int[] ips = {1, 50, 100, 300};
        for (int i = 0; i < ips.length; i++) {
            final int val = ips[i];
            Button b = chip(String.valueOf(val));
            b.setOnClickListener(v -> {
                sp.edit().putString(Config.KEY_INTERVAL, String.valueOf(val)).apply();
                updateUi();
            });
            intervalPresetBtns.add(b);
            intervalPresetVals.add(val);
            LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(0, dp(30), 1f);
            if (i > 0) p.setMargins(dp(5), 0, 0, 0);
            ipRow.addView(b, p);
        }
        extraBox.addView(ipRow, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 8));

        extraBox.addView(tv("上限快捷", 11, 0xFF64748B, false), llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 4));
        LinearLayout mpRow = new LinearLayout(this);
        mpRow.setOrientation(LinearLayout.HORIZONTAL);
        int[] mps = {5, 10, 20, 0};
        for (int i = 0; i < mps.length; i++) {
            final int val = mps[i];
            Button b = chip(val == 0 ? "不限" : String.valueOf(val));
            b.setOnClickListener(v -> {
                sp.edit().putString(Config.KEY_MAX, String.valueOf(val)).apply();
                updateUi();
            });
            maxPresetBtns.add(b);
            maxPresetVals.add(val);
            LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(0, dp(30), 1f);
            if (i > 0) p.setMargins(dp(5), 0, 0, 0);
            mpRow.addView(b, p);
        }
        extraBox.addView(mpRow, llpMargin(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, 0f, 0, 0, 0, 2));
    }

    // ==================== 拖动 / 展开 / 放大 ====================

    private class DragTouch implements View.OnTouchListener {
        private final boolean isBall;
        DragTouch(boolean isBall) { this.isBall = isBall; }

        @Override
        public boolean onTouch(View v, MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    downRawX = e.getRawX();
                    downRawY = e.getRawY();
                    startX = lp.x;
                    startY = lp.y;
                    dragged = false;
                    return true;
                case MotionEvent.ACTION_MOVE: {
                    float dx = e.getRawX() - downRawX;
                    float dy = e.getRawY() - downRawY;
                    if (!dragged && (Math.abs(dx) > dp(6) || Math.abs(dy) > dp(6))) dragged = true;
                    if (dragged) {
                        lp.x = clampX(startX + (int) dx);
                        lp.y = clampY(startY + (int) dy);
                        try { wm.updateViewLayout(root, lp); } catch (Throwable ignored) {}
                    }
                    return true;
                }
                case MotionEvent.ACTION_UP:
                    if (!dragged && isBall) setExpanded(true);
                    return true;
                case MotionEvent.ACTION_CANCEL:
                    return true;
                default:
                    return false;
            }
        }
    }

    private void attachDrag(View v, boolean isBall) {
        v.setOnTouchListener(new DragTouch(isBall));
    }

    private int currentRootWidth() {
        if (root != null && root.getWidth() > 0) return root.getWidth();
        return expanded ? dp(large ? 336 : 274) : dp(56);
    }

    private int currentRootHeight() {
        if (root != null && root.getHeight() > 0) return root.getHeight();
        return expanded ? dp(large ? 360 : 250) : dp(56);
    }

    private int clampX(int x) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int maxX = Math.max(0, dm.widthPixels - currentRootWidth());
        return Math.max(0, Math.min(x, maxX));
    }

    private int clampY(int y) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int maxY = Math.max(0, dm.heightPixels - currentRootHeight() - dp(12));
        return Math.max(0, Math.min(y, maxY));
    }

    private void clampWindowSoon() {
        if (root == null) return;
        root.post(new Runnable() {
            @Override
            public void run() {
                if (root == null || !overlayShown) return;
                lp.x = clampX(lp.x);
                lp.y = clampY(lp.y);
                try { wm.updateViewLayout(root, lp); } catch (Throwable ignored) {}
            }
        });
    }

    private void setExpanded(boolean exp) {
        if (expanded == exp || root == null) return;
        expanded = exp;
        ball.setVisibility(exp ? View.GONE : View.VISIBLE);
        panel.setVisibility(exp ? View.VISIBLE : View.GONE);
        clampWindowSoon();
        updateUi();
    }

    private void toggleLarge() {
        large = !large;
        extraBox.setVisibility(large ? View.VISIBLE : View.GONE);
        sizeBtn.setText(large ? "缩小" : "放大");
        ViewGroup.LayoutParams p = panel.getLayoutParams();
        p.width = dp(large ? 336 : 274);
        panel.setLayoutParams(p);
        clampWindowSoon();
    }

    // ==================== 操作逻辑 ====================

    private int parseInt(String s, int def) {
        try { return Integer.parseInt(s.trim()); } catch (Throwable t) { return def; }
    }

    private long parseLong(String s, long def) {
        try { return Long.parseLong(s.trim()); } catch (Throwable t) { return def; }
    }

    private void changeInterval(int dir) {
        long cur = parseLong(sp.getString(Config.KEY_INTERVAL, "800"), 800);
        long step = cur < 50 ? 10 : (cur < 200 ? 50 : 100);
        long next = cur + dir * step;
        if (next < 1) next = 1;
        if (next > 60000) next = 60000;
        sp.edit().putString(Config.KEY_INTERVAL, String.valueOf(next)).apply();
        updateUi();
    }

    private void changeMax(int delta) {
        int cur = parseInt(sp.getString(Config.KEY_MAX, "0"), 0);
        int next = cur + delta;
        if (next < 0) next = 0;
        if (next > 999) next = 999;
        sp.edit().putString(Config.KEY_MAX, String.valueOf(next)).apply();
        updateUi();
    }

    private boolean isAccessibilityEnabled() {
        try {
            String enabled = Settings.Secure.getString(getContentResolver(),
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
            if (enabled == null) return false;
            String c1 = getPackageName() + "/" + AutoSendService.class.getName();
            String c2 = getPackageName() + "/.AutoSendService";
            for (String s : enabled.split(":")) {
                if (s.equalsIgnoreCase(c1) || s.equalsIgnoreCase(c2)) return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private void onActionClick() {
        long now = SystemClock.uptimeMillis();
        if (countdownEnd > now) {
            cancelCountdown();
            updateUi();
            return;
        }
        if (sp.getBoolean(Config.KEY_RUNNING, false)) {
            stopRunning();
            updateUi();
            return;
        }
        if (!isAccessibilityEnabled()) {
            openMain();
            return;
        }
        List<String> words = Config.words(sp.getString(Config.KEY_WORDS, ""));
        if (words.isEmpty()) return;
        if (sp.getBoolean(Config.KEY_COUNTDOWN, false)) {
            countdownPkg = AutoSendService.currentTargetPackageStatic();
            countdownEnd = now + 3000;
            handler.removeCallbacks(countdownTick);
            handler.post(countdownTick);
            updateUi();
        } else {
            countdownEnd = 0;
            handler.removeCallbacks(countdownTick);
            String pkg = AutoSendService.currentTargetPackageStatic();
            sp.edit()
                    .putString(Config.KEY_LOCK_PKG, pkg)
                    .putInt(Config.KEY_SENT_COUNT, 0)
                    .putBoolean(Config.KEY_RUNNING, true)
                    .apply();
            updateUi();
        }
    }

    private void cancelCountdown() {
        countdownEnd = 0;
        handler.removeCallbacks(countdownTick);
    }

    private void stopRunning() {
        cancelCountdown();
        sp.edit().putBoolean(Config.KEY_RUNNING, false).putString(Config.KEY_LOCK_PKG, "").apply();
    }

    private void openMain() {
        try {
            Intent it = new Intent(this, MainActivity.class);
            it.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            startActivity(it);
        } catch (Throwable ignored) {}
    }

    private void closeOverlay() {
        stopRunning();
        sp.edit().putBoolean(Config.KEY_OVERLAY_WANT, false).apply();
        overlayShown = false;
        handler.removeCallbacks(refreshRunnable);
        try {
            if (root != null && root.isAttachedToWindow()) wm.removeView(root);
        } catch (Throwable ignored) {}
        root = null;
        serviceAlive = false;
        stopSelf();
    }

    // ==================== 状态刷新 ====================

    private void updateUi() {
        if (!overlayShown || root == null) return;
        boolean running = sp.getBoolean(Config.KEY_RUNNING, false);
        long now = SystemClock.uptimeMillis();
        boolean cd = countdownEnd > now;
        boolean lockOn = sp.getBoolean(Config.KEY_LOCK_ON, true);
        List<String> words = Config.words(sp.getString(Config.KEY_WORDS, ""));
        int n = words.size();
        int sent = sp.getInt(Config.KEY_SENT_COUNT, 0);
        boolean seq = "seq".equals(sp.getString(Config.KEY_MODE, "seq"));
        int idx = n > 0 ? ((sp.getInt(Config.KEY_SEQ_INDEX, 0) % n) + n) % n : 0;
        int interval = (int) parseLong(sp.getString(Config.KEY_INTERVAL, "800"), 800);
        int max = parseInt(sp.getString(Config.KEY_MAX, "0"), 0);

        // 状态灯与悬浮球颜色
        int stateColor = cd ? 0xFFF59E0B : (running ? 0xFF16A34A : 0xFF94A3B8);
        dotView.setBackground(circle(stateColor));
        ball.setState(cd ? 1 : (running ? 2 : 0));

        // 状态文字
        if (cd) {
            long remMs = countdownEnd - now;
            int sec = (int) ((remMs + 999) / 1000);
            headStatus.setText(sec + " 秒");
            actionBtn.setText("取消 (" + sec + ")");
            actionBtn.setBackground(roundRect(0xFFF59E0B, 22, 0xFFF59E0B, 0));
        } else if (running) {
            headStatus.setText("运行中");
            actionBtn.setText("暂停发送");
            actionBtn.setBackground(roundRect(0xFFDC2626, 22, 0xFFDC2626, 0));
        } else {
            headStatus.setText("待命");
            actionBtn.setText("开始发送");
            actionBtn.setBackground(roundRect(0xFF16A34A, 22, 0xFF16A34A, 0));
        }
        actionBtn.setTextColor(Color.WHITE);

        StringBuilder prog = new StringBuilder();
        if (n == 0) {
            prog.append("词库为空");
        } else {
            prog.append("已发送 ").append(sent).append(" 条");
            if (max > 0) prog.append(" / ").append(max);
            prog.append("，").append(interval).append("ms，");
            prog.append(seq ? "顺序" : "随机");
        }
        progressLine.setText(prog.toString());

        // 控件状态
        modeBtn.setText("模式：" + (seq ? "顺序" : "随机"));
        styleChip(modeBtn, false);
        lockBtn.setText("仅QQ：" + (lockOn ? "开" : "关"));
        styleChip(lockBtn, lockOn);

        intervalVal.setText(interval + " ms");
        maxVal.setText(max <= 0 ? "不限" : max + " 条");
        for (int i = 0; i < intervalPresetBtns.size(); i++) {
            styleChip(intervalPresetBtns.get(i), intervalPresetVals.get(i) == interval);
        }
        for (int i = 0; i < maxPresetBtns.size(); i++) {
            styleChip(maxPresetBtns.get(i), maxPresetVals.get(i) == max);
        }
        }

    /** 自绘悬浮球：圆角渐变底 + 白色纸飞机 + 状态圆点 */
    private class BallView extends View {
        private int state = 0;
        private final Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint planePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint foldPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path plane = new Path();

        BallView(Context ctx) {
            super(ctx);
            planePaint.setColor(Color.WHITE);
            planePaint.setStyle(Paint.Style.FILL);
            foldPaint.setColor(0x552563EB);
            foldPaint.setStyle(Paint.Style.STROKE);
            foldPaint.setStrokeCap(Paint.Cap.ROUND);
            ringPaint.setColor(Color.WHITE);
            ringPaint.setStyle(Paint.Style.FILL);
            dotPaint.setStyle(Paint.Style.FILL);
        }

        void setState(int s) {
            if (state == s) return;
            state = s;
            applyShader();
            invalidate();
        }

        private int[] colors() {
            if (state == 1) return new int[]{0xFFFBBF24, 0xFFF59E0B};
            if (state == 2) return new int[]{0xFF34D399, 0xFF059669};
            return new int[]{0xFF60A5FA, 0xFF2563EB};
        }

        private void applyShader() {
            int w = getWidth(), h = getHeight();
            if (w <= 0 || h <= 0) return;
            int[] c = colors();
            bgPaint.setShader(new LinearGradient(0, 0, w, h, c[0], c[1], Shader.TileMode.CLAMP));
        }

        @Override
        protected void onSizeChanged(int w, int h, int oldw, int oldh) {
            super.onSizeChanged(w, h, oldw, oldh);
            applyShader();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            float cx = getWidth() / 2f;
            float cy = getHeight() / 2f;
            float r = Math.min(getWidth(), getHeight()) / 2f;
            canvas.drawCircle(cx, cy, r, bgPaint);

            // 纸飞机
            plane.reset();
            plane.moveTo(cx - r * 0.58f, cy + r * 0.04f);
            plane.lineTo(cx + r * 0.62f, cy - r * 0.44f);
            plane.lineTo(cx + r * 0.26f, cy + r * 0.60f);
            plane.lineTo(cx, cy + r * 0.16f);
            plane.close();
            canvas.drawPath(plane, planePaint);
            foldPaint.setStrokeWidth(Math.max(1.6f, r * 0.055f));
            canvas.drawLine(cx, cy + r * 0.16f, cx + r * 0.62f, cy - r * 0.44f, foldPaint);

            // 状态圆点
            int[] c = colors();
            dotPaint.setColor(c[1]);
            float dx = cx + r * 0.58f;
            float dy = cy - r * 0.58f;
            canvas.drawCircle(dx, dy, r * 0.27f, ringPaint);
            canvas.drawCircle(dx, dy, r * 0.18f, dotPaint);
        }
    }
}