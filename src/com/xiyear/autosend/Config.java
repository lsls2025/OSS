package com.xiyear.autosend;

import android.content.Context;
import android.content.SharedPreferences;

import java.util.ArrayList;
import java.util.List;

public class Config {
    public static final String PREFS = "cfg";
    public static final String KEY_WORDS = "words";
    public static final String KEY_MODE = "mode";          // seq / rand
    public static final String KEY_INTERVAL = "interval_ms";
    public static final String KEY_MAX = "max_count";
    public static final String KEY_RUNNING = "running";
    public static final String KEY_SEQ_INDEX = "seq_index";
    public static final String KEY_SENT_COUNT = "sent_count";
    public static final String KEY_OVERLAY_WANT = "overlay_want";
    public static final String KEY_LOCK_PKG = "lock_pkg";
    public static final String KEY_LOCK_ON = "lock_on";
    public static final String KEY_UNSENT_PHRASE = "unsent_phrase";
    public static final String KEY_UNSENT_PKG = "unsent_pkg";
    public static final String KEY_COUNTDOWN = "countdown_3s";

    public static final String QQ_PKG = "com.tencent.mobileqq";
    public static final String[] PKGS = {QQ_PKG};
    public static final String[] NAMES = {"QQ"};

    public static SharedPreferences sp(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static String nameOf(String pkg) {
        if (pkg == null) return "";
        for (int i = 0; i < PKGS.length; i++) {
            if (PKGS[i].equals(pkg)) return NAMES[i];
        }
        return "";
    }

    public static boolean isTarget(SharedPreferences p, String pkg) {
        return pkg != null && QQ_PKG.equals(pkg);
    }

    public static List<String> words(String raw) {
        List<String> out = new ArrayList<>();
        if (raw == null) return out;
        for (String line : raw.split("\\r?\\n")) {
            String s = line.trim();
            if (!s.isEmpty()) out.add(s);
        }
        return out;
    }
}