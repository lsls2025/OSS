package com.xiyear.autosend;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.ScrollView;
import android.widget.TextView;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {
    private static final int REQ_IMPORT = 21;
    private static final int REQ_NOTIF = 22;

    private SharedPreferences sp;
    private EditText wordsEt, intervalEt, maxEt;
    private RadioButton seqRadio, randRadio;
    private TextView statusTv, countTv, progressTv, overlayStatusTv;
    private Button startBtn, openA11yBtn;
    private boolean loading = false;

    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private final Runnable progressTick = new Runnable() {
        @Override
        public void run() {
            refreshProgress();
            refreshStartButton();
            uiHandler.postDelayed(this, 500);
        }
    };

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private TextView tv(String s, float spSize, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, spSize);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    private LinearLayout card(LinearLayout parent, String title) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.setPadding(dp(16), dp(14), dp(16), dp(14));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.WHITE);
        bg.setCornerRadius(dp(14));
        bg.setStroke(dp(1), 0xFFE3E6EB);
        c.setBackground(bg);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        parent.addView(c, lp);
        if (title != null && !title.isEmpty()) {
            TextView t = tv(title, 15, 0xFF111827, true);
            c.addView(t);
            View gap = new View(this);
            c.addView(gap, new LinearLayout.LayoutParams(1, dp(8)));
        }
        return c;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        sp = Config.sp(this);

        // 状态栏/导航栏与页面同色，避免顶部出现默认灰色系统栏
        try {
            getWindow().setStatusBarColor(0xFFF4F5F7);
            getWindow().setNavigationBarColor(0xFFF4F5F7);
            int vis = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= 26) vis |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            getWindow().getDecorView().setSystemUiVisibility(vis);
        } catch (Throwable ignored) {}

        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(0xFFF4F5F7);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(18), dp(16), dp(24));
        scroll.addView(root, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setOrientation(LinearLayout.HORIZONTAL);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = tv("自动连发", 26, 0xFF0F172A, true);
        titleRow.addView(title, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        TextView brand = tv("昔年开发", 13, 0xFF6B7280, false);
        titleRow.addView(brand, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(titleRow);

        // ---------- 无障碍状态 ----------
        LinearLayout a11yCard = new LinearLayout(this);
        a11yCard.setOrientation(LinearLayout.HORIZONTAL);
        a11yCard.setGravity(Gravity.CENTER_VERTICAL);
        a11yCard.setPadding(dp(16), dp(12), dp(12), dp(12));
        GradientDrawable a11yBg = new GradientDrawable();
        a11yBg.setColor(Color.WHITE);
        a11yBg.setCornerRadius(dp(14));
        a11yBg.setStroke(dp(1), 0xFFE3E6EB);
        a11yCard.setBackground(a11yBg);
        LinearLayout.LayoutParams a11yLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        a11yLp.topMargin = dp(12);
        root.addView(a11yCard, a11yLp);

        statusTv = tv("无障碍：检查中", 14, 0xFF374151, true);
        a11yCard.addView(statusTv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        openA11yBtn = new Button(this);
        openA11yBtn.setText("设置");
        openA11yBtn.setAllCaps(false);
        openA11yBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        openA11yBtn.setTextColor(Color.WHITE);
        GradientDrawable a11yBtnBg = new GradientDrawable();
        a11yBtnBg.setColor(0xFF123C7A);
        a11yBtnBg.setCornerRadius(dp(18));
        openA11yBtn.setBackground(a11yBtnBg);
        openA11yBtn.setPadding(dp(14), dp(6), dp(14), dp(6));
        openA11yBtn.setMinHeight(0);
        openA11yBtn.setMinimumHeight(0);
        openA11yBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                try {
                    startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
                } catch (Exception ignored) {
                }
            }
        });
        a11yCard.addView(openA11yBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(34)));

        // ---------- 悬浮窗 ----------
        LinearLayout overlayCard = card(root, "悬浮窗");
        overlayStatusTv = tv("未显示", 14, 0xFF374151, true);
        overlayCard.addView(overlayStatusTv);

        // ---------- 发送内容 ----------
        LinearLayout wordsCard = card(root, "发送内容");
        LinearLayout countRow = new LinearLayout(this);
        countRow.setOrientation(LinearLayout.HORIZONTAL);
        countRow.setGravity(Gravity.CENTER_VERTICAL);
        countTv = tv("共 0 条", 12, 0xFF6B7280, false);
        countRow.addView(countTv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button importBtn = smallButton("导入TXT");
        importBtn.setOnClickListener(v -> openImportPicker());
        countRow.addView(importBtn, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(32)));
        Button resetBtn = smallButton("重置进度");
        LinearLayout.LayoutParams resetLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(32));
        resetLp.leftMargin = dp(8);
        resetBtn.setOnClickListener(v -> {
            sp.edit().putInt(Config.KEY_SEQ_INDEX, 0).putInt(Config.KEY_SENT_COUNT, 0).apply();
            refreshProgress();
        });
        countRow.addView(resetBtn, resetLp);
        wordsCard.addView(countRow);

        wordsEt = new EditText(this);
        wordsEt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        wordsEt.setGravity(Gravity.TOP | Gravity.START);
        wordsEt.setMinLines(6);
        wordsEt.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        wordsCard.addView(wordsEt, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(170)));

        String savedWords = sp.getString(Config.KEY_WORDS, "");
        loading = true;
        wordsEt.setText(savedWords);
        loading = false;
        updateWordCount(savedWords);
        wordsEt.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                if (loading) return;
                String txt = s.toString();
                sp.edit().putString(Config.KEY_WORDS, txt)
                        .putInt(Config.KEY_SEQ_INDEX, 0)
                        .putInt(Config.KEY_SENT_COUNT, 0)
                        .apply();
                updateWordCount(txt);
            }
        });

        // ---------- 发送设置 ----------
        LinearLayout setCard = card(root, "发送设置");
        RadioGroup rg = new RadioGroup(this);
        rg.setOrientation(RadioGroup.HORIZONTAL);
        seqRadio = new RadioButton(this);
        seqRadio.setText("顺序发送");
        seqRadio.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        seqRadio.setId(View.generateViewId());
        randRadio = new RadioButton(this);
        randRadio.setText("随机发送");
        randRadio.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        randRadio.setId(View.generateViewId());
        rg.addView(seqRadio);
        rg.addView(randRadio);
        boolean seqMode = "seq".equals(sp.getString(Config.KEY_MODE, "seq"));
        seqRadio.setChecked(seqMode);
        randRadio.setChecked(!seqMode);
        rg.setOnCheckedChangeListener((group, checkedId) ->
                sp.edit().putString(Config.KEY_MODE, checkedId == seqRadio.getId() ? "seq" : "rand").apply());
        setCard.addView(rg);

        LinearLayout row1 = new LinearLayout(this);
        row1.setOrientation(LinearLayout.HORIZONTAL);
        row1.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams row1Lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        row1Lp.topMargin = dp(6);
        TextView t1 = tv("间隔 ms", 14, 0xFF374151, false);
        row1.addView(t1, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        intervalEt = new EditText(this);
        intervalEt.setInputType(InputType.TYPE_CLASS_NUMBER);
        intervalEt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        intervalEt.setText(sp.getString(Config.KEY_INTERVAL, "800"));
        intervalEt.setGravity(Gravity.END);
        intervalEt.addTextChangedListener(new SimpleWatcher(txt -> {
            if (txt.trim().isEmpty()) return;
            sp.edit().putString(Config.KEY_INTERVAL, txt.trim()).apply();
        }));
        row1.addView(intervalEt, new LinearLayout.LayoutParams(dp(110), ViewGroup.LayoutParams.WRAP_CONTENT));
        setCard.addView(row1, row1Lp);

        LinearLayout row2 = new LinearLayout(this);
        row2.setOrientation(LinearLayout.HORIZONTAL);
        row2.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams row2Lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        row2Lp.topMargin = dp(4);
        TextView t2 = tv("最多条数", 14, 0xFF374151, false);
        row2.addView(t2, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        maxEt = new EditText(this);
        maxEt.setInputType(InputType.TYPE_CLASS_NUMBER);
        maxEt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        maxEt.setText(sp.getString(Config.KEY_MAX, "0"));
        maxEt.setGravity(Gravity.END);
        maxEt.addTextChangedListener(new SimpleWatcher(txt -> {
            if (txt.trim().isEmpty()) return;
            sp.edit().putString(Config.KEY_MAX, txt.trim()).apply();
        }));
        row2.addView(maxEt, new LinearLayout.LayoutParams(dp(110), ViewGroup.LayoutParams.WRAP_CONTENT));
        setCard.addView(row2, row2Lp);

        CheckBox countdownCb = new CheckBox(this);
        countdownCb.setText("开始前倒计时 3 秒");
        countdownCb.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        countdownCb.setTextColor(0xFF111827);
        countdownCb.setChecked(sp.getBoolean(Config.KEY_COUNTDOWN, false));
        countdownCb.setOnCheckedChangeListener((b, checked) ->
                sp.edit().putBoolean(Config.KEY_COUNTDOWN, checked).apply());
        LinearLayout.LayoutParams cdLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cdLp.topMargin = dp(8);
        setCard.addView(countdownCb, cdLp);

        // ---------- 开始/停止 ----------
        startBtn = new Button(this);
        startBtn.setAllCaps(false);
        startBtn.setText("显示悬浮窗");
        startBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        startBtn.setTextColor(Color.WHITE);
        startBtn.setTypeface(Typeface.DEFAULT_BOLD);
        GradientDrawable startBg = new GradientDrawable();
        startBg.setColor(0xFF123C7A);
        startBg.setCornerRadius(dp(28));
        startBtn.setBackground(startBg);
        startBtn.setMinHeight(0);
        startBtn.setMinimumHeight(0);
        LinearLayout.LayoutParams startLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(54));
        startLp.topMargin = dp(16);
        root.addView(startBtn, startLp);
        startBtn.setOnClickListener(v -> onOverlayButtonClick());

        progressTv = tv("", 13, 0xFF6B7280, false);
        progressTv.setGravity(Gravity.CENTER_HORIZONTAL);
        LinearLayout.LayoutParams progLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        progLp.topMargin = dp(10);
        root.addView(progressTv, progLp);

        setContentView(scroll);

        if (Build.VERSION.SDK_INT >= 33) {
            try {
                if (checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                        != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIF);
                }
            } catch (Throwable ignored) {}
        }
    }

    private Button smallButton(String text) {
        Button b = new Button(this);
        b.setText(text);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        b.setTextColor(0xFF123C7A);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xFFEFF3FA);
        bg.setCornerRadius(dp(16));
        bg.setStroke(dp(1), 0xFFD5DEEF);
        b.setBackground(bg);
        b.setPadding(dp(12), 0, dp(12), 0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        return b;
    }

    private interface TextCallback {
        void onText(String s);
    }

    private static class SimpleWatcher implements TextWatcher {
        private final TextCallback cb;
        SimpleWatcher(TextCallback cb) { this.cb = cb; }
        @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
        @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
        @Override public void afterTextChanged(Editable s) { cb.onText(s.toString()); }
    }

    private void updateWordCount(String raw) {
        int n = Config.words(raw).size();
        countTv.setText("共 " + n + " 条");
    }

    private void openImportPicker() {
        try {
            Intent it = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            it.addCategory(Intent.CATEGORY_OPENABLE);
            it.setType("text/*");
            startActivityForResult(it, REQ_IMPORT);
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_IMPORT && resultCode == RESULT_OK && data != null && data.getData() != null) {
            Uri uri = data.getData();
            try (InputStream is = getContentResolver().openInputStream(uri);
                 BufferedReader br = new BufferedReader(new InputStreamReader(is, "UTF-8"))) {
                StringBuilder sb = new StringBuilder();
                List<String> list = new ArrayList<>();
                String line;
                while ((line = br.readLine()) != null) {
                    line = line.trim();
                    if (!line.isEmpty()) list.add(line);
                }
                for (int i = 0; i < list.size(); i++) {
                    if (i > 0) sb.append('\n');
                    sb.append(list.get(i));
                }
                if (list.isEmpty()) return;
                wordsEt.setText(sb.toString());
            } catch (Exception ignored) {
            }
        }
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

    private void refreshA11yStatus() {
        boolean ok = isAccessibilityEnabled();
        if (ok) {
            statusTv.setText("无障碍：已开启");
            statusTv.setTextColor(0xFF15803D);
        } else {
            statusTv.setText("无障碍：未开启");
            statusTv.setTextColor(0xFFB91C1C);
        }
        openA11yBtn.setText("设置");
    }

    private void refreshStartButton() {
        boolean shown = OverlayService.isRunning();
        startBtn.setText(shown ? "隐藏悬浮窗" : "显示悬浮窗");
        if (overlayStatusTv != null) {
            overlayStatusTv.setText(shown ? "已显示" : "未显示");
            overlayStatusTv.setTextColor(shown ? 0xFF15803D : 0xFF374151);
        }
    }

    private boolean canDrawOverlay() {
        if (Build.VERSION.SDK_INT >= 23) {
            try { return Settings.canDrawOverlays(this); } catch (Throwable t) { return false; }
        }
        return true;
    }

    private void startOverlayService() {
        try {
            Intent it = new Intent(this, OverlayService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(it);
            else startService(it);
        } catch (Throwable ignored) {
        }
    }

    private void onOverlayButtonClick() {
        if (OverlayService.isRunning()) {
            sp.edit().putBoolean(Config.KEY_OVERLAY_WANT, false)
                    .putBoolean(Config.KEY_RUNNING, false)
                    .putString(Config.KEY_LOCK_PKG, "").apply();
            stopService(new Intent(this, OverlayService.class));
            startBtn.postDelayed(() -> refreshStartButton(), 250);
            refreshProgress();
            return;
        }
        sp.edit().putBoolean(Config.KEY_OVERLAY_WANT, true).apply();
        if (!canDrawOverlay()) {
            try {
                Intent it = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                startActivity(it);
            } catch (Throwable ignored) {
            }
            return;
        }
        startOverlayService();
        startBtn.postDelayed(() -> refreshStartButton(), 350);
    }

    private void refreshProgress() {
        int sent = sp.getInt(Config.KEY_SENT_COUNT, 0);
        progressTv.setText("已发送 " + sent + " 条");
    }

    @Override
    protected void onResume() {
        super.onResume();
        refreshA11yStatus();
        if (sp.getBoolean(Config.KEY_OVERLAY_WANT, false)) {
            if (canDrawOverlay()) {
                if (!OverlayService.isRunning()) startOverlayService();
            } else {
                sp.edit().putBoolean(Config.KEY_OVERLAY_WANT, false).apply();
            }
        }
        refreshStartButton();
        refreshProgress();
        uiHandler.removeCallbacks(progressTick);
        uiHandler.post(progressTick);
    }

    @Override
    protected void onPause() {
        super.onPause();
        uiHandler.removeCallbacks(progressTick);
    }
}