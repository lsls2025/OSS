package com.xiyear.autosend;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ThreadLocalRandom;

/**
 * 通用聊天窗口自动连发：无障碍读取当前窗口 → 找到底部输入框 → 填词 → 点发送。
 * 所有动作仅通过 AccessibilityNodeInfo 标准接口完成，不注入、不 hook、不联网。
 */
public class AutoSendService extends AccessibilityService {
    private static final String TAG = "AutoSend";
    private static final int NOTIF_ID = 1001;
    private static final String CHANNEL_ID = "autosend";

    private static volatile AutoSendService instance;

    private Handler handler;
    private SharedPreferences sp;

    private long lastSentAt = 0L;
    private long lastSendClickAt = 0L;
    private String pendingPhrase = null;
    private String pendingPkg = null;
    private String lastSentPhrase = null;
    private int lastNotifState = -2;
    private long lastSetTextAt = 0L;
    private long pendingSendSince = 0L;
    private int stuckSendRetries = 0;
    // 缓存输入框/发送按钮节点，避免每个 tick 都遍历整棵无障碍树
    private AccessibilityNodeInfo cachedInput;
    private AccessibilityNodeInfo cachedSend;
    private String cachePkg = "";
    private String cachedInputHint = "";
    private String wordsRawCache = null;
    private List<String> wordsCache = null;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            long delay = 350;
            try {
                delay = doTick();
            } catch (Throwable t) {
                Log.w(TAG, "tick error", t);
            }
            handler.postDelayed(this, Math.max(2, delay));
        }
    };

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        sp = Config.sp(this);
        handler = new Handler(Looper.getMainLooper());
        updateNotification(false);
        handler.postDelayed(tick, 300);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // 采用轮询状态机，不依赖事件内容
    }

    @Override
    public void onInterrupt() {
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (instance == this) instance = null;
        if (handler != null) handler.removeCallbacks(tick);
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_ID);
        } catch (Throwable ignored) {}
    }

    /** 悬浮窗点“开始”时调用：返回此刻最上层可见的目标聊天 App 包名，没有则返回空串。 */
    public String currentTargetPackage() {
        try {
            if (sp == null) sp = Config.sp(this);
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root != null) {
                CharSequence cs = root.getPackageName();
                String p = cs == null ? "" : cs.toString();
                if (Config.isTarget(sp, p)) return p;
            }
            List<android.view.accessibility.AccessibilityWindowInfo> wins = getWindows();
            if (wins != null) {
                for (android.view.accessibility.AccessibilityWindowInfo w : wins) {
                    if (w == null) continue;
                    try {
                        if (w.getType() != android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                        AccessibilityNodeInfo r = w.getRoot();
                        if (r == null) continue;
                        CharSequence cs = r.getPackageName();
                        String p = cs == null ? "" : cs.toString();
                        if (Config.isTarget(sp, p)) return p;
                    } catch (Throwable ignored) {}
                }
            }
        } catch (Throwable ignored) {}
        return "";
    }

    public static String currentTargetPackageStatic() {
        AutoSendService s = instance;
        return s == null ? "" : s.currentTargetPackage();
    }

    private long doTick() {
        if (sp == null) sp = Config.sp(this);
        boolean running = sp.getBoolean(Config.KEY_RUNNING, false);
        AccessibilityNodeInfo root = getRootInActiveWindow();
        String pkg = "";
        if (root != null) {
            CharSequence cs = root.getPackageName();
            pkg = cs == null ? "" : cs.toString();
        }
        // 悬浮窗面板或输入法偶尔会抢占“活动窗口”，此时从可见应用窗口里找目标聊天 App
        if (root == null || pkg.isEmpty() || getPackageName().equals(pkg)) {
            try {
                List<android.view.accessibility.AccessibilityWindowInfo> wins = getWindows();
                if (wins != null) {
                    for (android.view.accessibility.AccessibilityWindowInfo w : wins) {
                        if (w == null || w.getType() != android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                        AccessibilityNodeInfo wr = w.getRoot();
                        if (wr == null) continue;
                        CharSequence wcs = wr.getPackageName();
                        String wp = wcs == null ? "" : wcs.toString();
                        if (Config.isTarget(sp, wp)) {
                            root = wr;
                            pkg = wp;
                            break;
                        }
                    }
                }
            } catch (Throwable ignored) {}
        }
        if (root != null) {
            // 之前暂停/停止时留在输入框里的半截句子，等用户回到那个 App 后清掉（只清完全匹配的自有句子）
            tryCleanupUnsent(pkg, root);
        }
        if (!running) {
            // 暂停/停止时：如果已把一句话填进输入框但还没来得及点发送，立刻撤回或记下来，不留半截文本
            if (pendingPhrase != null && pendingPkg != null) {
                boolean cleared = false;
                if (root != null && pendingPkg.equals(pkg)) {
                    AccessibilityNodeInfo in = findInput(root);
                    if (in != null && sameText(actualText(in), pendingPhrase)) {
                        cleared = clearInputText(in);
                    } else if (in != null) {
                        cleared = true; // 输入框已被用户改动或已清空，不再追踪
                    }
                }
                if (!cleared) {
                    sp.edit().putString(Config.KEY_UNSENT_PHRASE, pendingPhrase)
                            .putString(Config.KEY_UNSENT_PKG, pendingPkg).apply();
                }
            }
            pendingPhrase = null;
            pendingPkg = null;
            lastSentPhrase = null;
            lastSentAt = 0L;
            lastSendClickAt = 0L;
            lastSetTextAt = 0L;
            pendingSendSince = 0L;
            stuckSendRetries = 0;
            updateNotification(false);
            return 150;
        }
        updateNotification(true);

        if (root == null) return 150;
        if (!Config.isTarget(sp, pkg)) {
            // 不在目标 App：清空当前待发句子；悬浮窗自身/输入法短暂成为活动窗口时不清
            if (!getPackageName().equals(pkg)) {
                pendingPhrase = null;
                pendingPkg = null;
                lastSentPhrase = null;
                lastSetTextAt = 0L;
                pendingSendSince = 0L;
                stuckSendRetries = 0;
            }
            return 350;
        }

        // “锁定开始时的 App”：点开始时在哪个聊天 App，就只往那个 App 发；切去别的 App 不动作
        boolean lockOn = sp.getBoolean(Config.KEY_LOCK_ON, true);
        if (lockOn) {
            String lockPkg = sp.getString(Config.KEY_LOCK_PKG, "");
            if (!lockPkg.isEmpty() && !lockPkg.equals(pkg)) {
                return 350;
            }
            if (lockPkg.isEmpty()) {
                sp.edit().putString(Config.KEY_LOCK_PKG, pkg).apply();
            }
        }

        if (!pkg.equals(cachePkg)) {
            cachedInput = null;
            cachedSend = null;
            cachedInputHint = "";
            cachePkg = pkg;
        }

        // 词库只在内容变化时拆行解析，避免每 8ms 都对大词库做一次正则 split
        String wordsRaw = sp.getString(Config.KEY_WORDS, "");
        List<String> words;
        if (wordsCache != null && wordsRaw.equals(wordsRawCache)) {
            words = wordsCache;
        } else {
            words = Config.words(wordsRaw);
            wordsRawCache = wordsRaw;
            wordsCache = words;
        }
        if (words.isEmpty()) return 500;

        int max = parseInt(sp.getString(Config.KEY_MAX, "0"), 0);
        int sent = sp.getInt(Config.KEY_SENT_COUNT, 0);
        if (max > 0 && sent >= max) {
            sp.edit().putBoolean(Config.KEY_RUNNING, false).apply();
            updateNotification(false);
            return 500;
        }

        long interval = parseLong(sp.getString(Config.KEY_INTERVAL, "800"), 800);
        if (interval < 1) interval = 1;
        if (interval > 600000) interval = 600000;

        long now = SystemClock.uptimeMillis();
        AccessibilityNodeInfo input = getInput(root);
        if (input == null) {
            // QQ 聊天页正常一定有输入框；页面切换/输入法动画的瞬间可能暂时拿不到，稍后重试
            return 180;
        }

        String cur = actualText(input);
        if (cur.isEmpty()) {
            pendingSendSince = 0L;
            stuckSendRetries = 0;
        }

        // 上一次点击发送后输入框还没清空（此时 pendingPhrase 必定为空；已预填下一句的不算残留）
        if (!cur.isEmpty() && pendingPhrase == null && lastSentPhrase != null && sameText(cur, lastSentPhrase)) {
            if (now - lastSendClickAt < 260) return 3;
            cachedSend = null; // 重新定位发送按钮，防止缓存的旧按钮点了没反应
            stuckSendRetries++;
            boolean ok;
            // 连续点了几次发送按钮输入框都没清空，改用坐标点击兜底（兼容 QQ 自定义控件忽略无障碍点击）
            if (stuckSendRetries >= 2) {
                ok = gestureClickSend(root, input);
            } else {
                ok = clickSendButton(root, input);
            }
            if (ok) {
                lastSendClickAt = now;
                lastSentAt = now;
                return 10;
            }
            return 18;
        }

        if (now - lastSentAt < interval) {
            long wait = interval - (now - lastSentAt);
            return Math.min(Math.max(8, wait + 2), 60);
        }

        boolean seq = "seq".equals(sp.getString(Config.KEY_MODE, "seq"));
        if (pendingPhrase == null || !pkg.equals(pendingPkg)) {
            if (seq) {
                int idx = sp.getInt(Config.KEY_SEQ_INDEX, 0);
                if (idx < 0 || idx >= words.size()) idx = 0;
                pendingPhrase = words.get(idx);
            } else {
                pendingPhrase = words.get(ThreadLocalRandom.current().nextInt(words.size()));
            }
            pendingPkg = pkg;
        }

        if (cur.isEmpty()) {
            // QQ 直接写文字；ACTION_SET_TEXT 失败时 setInputText 内部会用剪贴板粘贴兜底
            if (!setInputText(input, pendingPhrase)) return 24;
            lastSetTextAt = now;
            // 先让 QQ 完成一次文本变更处理，下一轮确认文字已写入再点发送，避免写了字但点击被忽略
            return 8;
        }

        if (sameText(cur, pendingPhrase)) {
            if (clickSendButton(root, input)) {
                pendingSendSince = 0L;
                markSent(words.size(), seq);
                if (afterSendFast(input, words, pkg, seq, max, interval)) return 8;
                return 3;
            }
            if (pendingSendSince == 0L) pendingSendSince = now;
            if (now - pendingSendSince > 350 && gestureClickSend(root, input)) {
                pendingSendSince = 0L;
                markSent(words.size(), seq);
                return 3;
            }
            return 12; // 发送按钮可能还没渲染出来，稍后重试
        }

        // 输入框里是我们刚填进去的文本，即使 App 对文本做了轻微改写（加空格、零宽字符等）也不要卡死，继续尝试发送
        if (now - lastSetTextAt < 2000 && (pendingPhrase != null || lastSentPhrase != null)) {
            cachedSend = null;
            if (clickSendButton(root, input)) {
                if (pendingPhrase != null) {
                    markSent(words.size(), seq);
                    if (afterSendFast(input, words, pkg, seq, max, interval)) return 8;
                } else {
                    lastSendClickAt = now;
                    lastSentAt = now;
                }
                return 8;
            }
            return 12;
        }

        // 输入框里有用户自己打的草稿或占位文案：不覆盖、不发送
        return 150;
    }

    /**
     * 发送成功后的加速路径：原地等输入框被 App 清空，然后把下一句直接预填进去。
     * 这样每条消息只需要一个轮询回合，省掉一次整树/根窗口查询；只在小间隔时启用。
     * 返回 true 表示下一句已放进输入框，下一轮确认后直接点发送。
     */
    private boolean afterSendFast(AccessibilityNodeInfo input, List<String> words, String pkg,
                                  boolean seq, int max, long interval) {
        if (input == null || interval > 25) return false;
        long deadline = SystemClock.uptimeMillis() + 70;
        boolean cleared = false;
        while (SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(10);
            try {
                if (!input.refresh()) return false;
            } catch (Throwable t) {
                return false;
            }
            if (actualText(input).isEmpty()) {
                cleared = true;
                break;
            }
        }
        if (!cleared) return false;
        if (!sp.getBoolean(Config.KEY_RUNNING, false)) return false;
        if (max > 0 && sp.getInt(Config.KEY_SENT_COUNT, 0) >= max) return false;
        long now = SystemClock.uptimeMillis();
        long wait = interval - (now - lastSentAt);
        if (wait > 0) {
            SystemClock.sleep(wait);
            if (!sp.getBoolean(Config.KEY_RUNNING, false)) return false;
        }
        String next;
        if (seq) {
            int idx = sp.getInt(Config.KEY_SEQ_INDEX, 0);
            if (idx < 0 || idx >= words.size()) idx = 0;
            next = words.get(idx);
        } else {
            next = words.get(ThreadLocalRandom.current().nextInt(words.size()));
        }
        pendingPhrase = next;
        pendingPkg = pkg;
        if (setInputText(input, next)) {
            lastSetTextAt = SystemClock.uptimeMillis();
            return true;
        }
        return false;
    }

    private void markSent(int wordCount, boolean seq) {
        String phrase = pendingPhrase;
        lastSentPhrase = phrase;
        pendingPhrase = null;
        pendingPkg = null;
        lastSentAt = SystemClock.uptimeMillis();
        lastSendClickAt = lastSentAt;
        SharedPreferences.Editor e = sp.edit();
        if (seq) {
            int idx = sp.getInt(Config.KEY_SEQ_INDEX, 0);
            if (idx < 0 || idx >= wordCount) idx = 0;
            e.putInt(Config.KEY_SEQ_INDEX, (idx + 1) % wordCount);
        }
        e.putInt(Config.KEY_SENT_COUNT, sp.getInt(Config.KEY_SENT_COUNT, 0) + 1);
        e.apply();
    }

    private int parseInt(String s, int def) {
        try { return Integer.parseInt(s.trim()); } catch (Throwable t) { return def; }
    }

    private long parseLong(String s, long def) {
        try { return Long.parseLong(s.trim()); } catch (Throwable t) { return def; }
    }

    private String textOf(AccessibilityNodeInfo n) {
        if (n == null) return "";
        CharSequence cs = n.getText();
        return cs == null ? "" : cs.toString();
    }

    /** 部分 App / 系统会把输入框空状态下的 hint 当成 text 返回，这里把它视为空。 */
    private String normText(String s) {
        if (s == null) return "";
        return s.replace("\u200b", "").replace("\uFEFF", "").trim();
    }

    private boolean sameText(String a, String b) {
        return normText(a).equals(normText(b));
    }

    private String hintOf(AccessibilityNodeInfo n) {
        if (n == null || Build.VERSION.SDK_INT < 26) return "";
        try {
            CharSequence h = n.getHintText();
            return h == null ? "" : h.toString().trim();
        } catch (Throwable t) {
            return "";
        }
    }

    private String actualText(AccessibilityNodeInfo n) {
        String t = textOf(n).trim();
        if (t.isEmpty()) return "";
        // 有些 App 空输入框会把提示词当成 text 返回
        if (t.equals("输入消息")) return "";
        if (n == cachedInput) {
            if (!cachedInputHint.isEmpty() && t.equals(cachedInputHint)) return "";
            return t;
        }
        String h = hintOf(n);
        if (!h.isEmpty() && t.equals(h)) return "";
        return t;
    }

    private String descOf(AccessibilityNodeInfo n) {
        if (n == null) return "";
        CharSequence cs = n.getContentDescription();
        return cs == null ? "" : cs.toString();
    }

    private String idOf(AccessibilityNodeInfo n) {
        if (n == null) return "";
        try {
            String id = n.getViewIdResourceName();
            return id == null ? "" : id;
        } catch (Throwable t) {
            return "";
        }
    }

    private void collectEditables(AccessibilityNodeInfo n, List<AccessibilityNodeInfo> out, DisplayMetrics dm, boolean requireVisible) {
        if (n == null) return;
        if ((!requireVisible || n.isVisibleToUser()) && n.isEnabled()) {
            CharSequence clsCs = n.getClassName();
            String cls = clsCs == null ? "" : clsCs.toString();
            boolean isEdit = n.isEditable() || cls.contains("EditText");
            if (isEdit && !n.isPassword()) {
                Rect r = new Rect();
                n.getBoundsInScreen(r);
                boolean bigEnough = r.width() >= dm.widthPixels * 0.25f && r.height() > 0;
                boolean lowerPart = r.bottom >= dm.heightPixels * 0.42f;
                if (bigEnough && lowerPart) {
                    CharSequence hint = null;
                    if (Build.VERSION.SDK_INT >= 26) hint = n.getHintText();
                    String meta = (hint == null ? "" : hint.toString()) + " " + textOf(n) + " " + idOf(n);
                    String low = meta.toLowerCase();
                    if (!low.contains("search") && !meta.contains("搜索")) {
                        out.add(n);
                    }
                }
            }
        }
        int cnt = n.getChildCount();
        for (int i = 0; i < cnt; i++) {
            AccessibilityNodeInfo ch = null;
            try { ch = n.getChild(i); } catch (Throwable ignored) {}
            if (ch != null) collectEditables(ch, out, dm, requireVisible);
        }
    }

    private AccessibilityNodeInfo getInput(AccessibilityNodeInfo root) {
        if (cachedInput != null) {
            try {
                if (cachedInput.refresh() && cachedInput.isVisibleToUser() && cachedInput.isEnabled()) {
                    return cachedInput;
                }
            } catch (Throwable ignored) {}
            cachedInput = null;
            cachedSend = null;
            cachedInputHint = "";
        }
        AccessibilityNodeInfo in = findInput(root);
        if (in != null) {
            cachedInput = in;
            cachedInputHint = hintOf(in);
            cachedSend = null;
        }
        return in;
    }

    private AccessibilityNodeInfo findInput(AccessibilityNodeInfo root) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        List<AccessibilityNodeInfo> list = new ArrayList<>();
        collectEditables(root, list, dm, true);
        AccessibilityNodeInfo best = pickBestInput(list, dm);
        if (best == null) {
            // 兜底：个别 App/版本对 visibleToUser 上报不准，放宽可见性再找一次
            list.clear();
            collectEditables(root, list, dm, false);
            best = pickBestInput(list, dm);
        }
        return best;
    }

    private AccessibilityNodeInfo pickBestInput(List<AccessibilityNodeInfo> list, DisplayMetrics dm) {
        AccessibilityNodeInfo best = null;
        int bestBottom = -1;
        int bestArea = -1;
        for (AccessibilityNodeInfo n : list) {
            Rect r = new Rect();
            n.getBoundsInScreen(r);
            int area = r.width() * r.height();
            if (r.bottom > bestBottom || (r.bottom == bestBottom && area > bestArea)) {
                best = n;
                bestBottom = r.bottom;
                bestArea = area;
            }
        }
        return best;
    }

    private void collectAll(AccessibilityNodeInfo n, List<AccessibilityNodeInfo> out) {
        if (n == null) return;
        out.add(n);
        int cnt = n.getChildCount();
        for (int i = 0; i < cnt; i++) {
            AccessibilityNodeInfo ch = null;
            try { ch = n.getChild(i); } catch (Throwable ignored) {}
            if (ch != null) collectAll(ch, out);
        }
    }

    private AccessibilityNodeInfo findSendButton(AccessibilityNodeInfo root, AccessibilityNodeInfo input) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        List<AccessibilityNodeInfo> all = new ArrayList<>();
        collectAll(root, all);

        Rect ir = new Rect();
        input.getBoundsInScreen(ir);
        int inputCx = ir.centerX();
        int inputCy = ir.centerY();

        AccessibilityNodeInfo best = null;
        int bestScore = 0;
        long bestDist = Long.MAX_VALUE;

        for (AccessibilityNodeInfo n : all) {
            if (n == null || !n.isVisibleToUser()) continue;
            Rect r = new Rect();
            n.getBoundsInScreen(r);
            if (r.width() < 12 || r.height() < 12) continue;
            // 跳过输入框本身
            if (r.equals(ir)) continue;
            if (r.width() >= ir.width() && r.height() >= ir.height()
                    && r.left <= ir.left && r.right >= ir.right
                    && r.top <= ir.top && r.bottom >= ir.bottom) {
                continue;
            }
            String t = textOf(n).trim();
            String d = descOf(n).trim();
            String id = idOf(n).toLowerCase();
            String tl = t.toLowerCase();
            String dl = d.toLowerCase();

            int score = 0;
            // QQ 的发送按钮文字/描述是“发送”，也有英文版 Send
            if (t.equals("发送") || d.equals("发送")) score += 120;
            else if (t.contains("发送") || d.contains("发送")) score += 85;
            if (t.equalsIgnoreCase("send") || d.equalsIgnoreCase("send")) score += 110;
            else if (tl.contains("send") || dl.contains("send")) score += 70;
            if (id.contains("send") || id.contains("btn_send") || id.contains("send_btn")) score += 50;

            if (t.contains("发送给") || t.contains("发给")) score -= 90;
            if (t.length() > 8 && !d.contains("发送")) score -= 40;
            if (n.isClickable()) score += 15;
            if (r.top > dm.heightPixels * 0.5f) score += 20;
            if (r.left > dm.widthPixels * 0.5f) score += 15;

            if (score < 55) continue;

            long dx = r.centerX() - inputCx;
            long dy = r.centerY() - inputCy;
            long dist = dx * dx + dy * dy;

            if (score > bestScore || (score == bestScore && dist < bestDist)) {
                bestScore = score;
                bestDist = dist;
                best = n;
            }
        }
        return best;
    }

    private AccessibilityNodeInfo resolveClickTarget(AccessibilityNodeInfo node) {
        AccessibilityNodeInfo cur = node;
        for (int depth = 0; depth < 4 && cur != null; depth++) {
            try {
                if (cur.isEnabled() && cur.isClickable()) return cur;
                cur = cur.getParent();
            } catch (Throwable t) {
                return null;
            }
        }
        try {
            return (node != null && node.isEnabled()) ? node : null;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 无障碍 ACTION_CLICK 没效果时，按发送按钮中心坐标派发一次真实点按。 */
    private boolean gestureClickSend(AccessibilityNodeInfo root, AccessibilityNodeInfo input) {
        try {
            AccessibilityNodeInfo raw = findSendButton(root, input);
            if (raw == null) return false;
            Rect r = new Rect();
            raw.getBoundsInScreen(r);
            if (r.width() <= 0 || r.height() <= 0) return false;
            Path p = new Path();
            p.moveTo(r.centerX(), r.centerY());
            GestureDescription.StrokeDescription stroke =
                    new GestureDescription.StrokeDescription(p, 0, 45);
            GestureDescription gd = new GestureDescription.Builder().addStroke(stroke).build();
            return dispatchGesture(gd, null, null);
        } catch (Throwable t) {
            return false;
        }
    }

    /** 优先点缓存的发送按钮；直接点失败才重新遍历查找，减少每条消息的 IPC。 */
    private boolean clickSendButton(AccessibilityNodeInfo root, AccessibilityNodeInfo input) {
        if (cachedSend != null) {
            try {
                if (cachedSend.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true;
            } catch (Throwable ignored) {}
            cachedSend = null;
        }
        try {
            AccessibilityNodeInfo raw = findSendButton(root, input);
            if (raw != null) {
                AccessibilityNodeInfo target = resolveClickTarget(raw);
                if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                    cachedSend = target;
                    return true;
                }
            }
        } catch (Throwable ignored) {}
        cachedSend = null;
        return false;
    }

    private boolean clearInputText(AccessibilityNodeInfo input) {
        if (input == null) return false;
        try {
            Bundle b = new Bundle();
            b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "");
            return input.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
        } catch (Throwable t) {
            return false;
        }
    }

    private void tryCleanupUnsent(String pkg, AccessibilityNodeInfo root) {
        if (sp == null || root == null) return;
        String up = sp.getString(Config.KEY_UNSENT_PHRASE, "");
        if (up == null || up.isEmpty()) return;
        String upkg = sp.getString(Config.KEY_UNSENT_PKG, "");
        if (!pkg.equals(upkg)) return;
        AccessibilityNodeInfo in = findInput(root);
        if (in == null) return;
        String cur = actualText(in);
        if (sameText(cur, up)) {
            if (clearInputText(in)) {
                sp.edit().remove(Config.KEY_UNSENT_PHRASE).remove(Config.KEY_UNSENT_PKG).apply();
            }
        } else {
            sp.edit().remove(Config.KEY_UNSENT_PHRASE).remove(Config.KEY_UNSENT_PKG).apply();
        }
    }

    private boolean setInputText(AccessibilityNodeInfo input, String text) {
        if (input == null || text == null) return false;
        try {
            // 只在输入框没有焦点时补一次焦点，避免每条都触发输入法动画，同时保证 QQ 等 App 的发送状态正常
            if (!input.isFocused()) input.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
            Bundle b = new Bundle();
            b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
            boolean ok = input.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
            if (!ok) {
                input.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("autosend", text));
                    ok = input.performAction(AccessibilityNodeInfo.ACTION_PASTE);
                }
            }
            return ok;
        } catch (Throwable t) {
            return false;
        }
    }

    private void updateNotification(boolean running) {
        int state = running ? 1 : 0;
        if (state == lastNotifState) return;
        lastNotifState = state;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "自动连发状态",
                        NotificationManager.IMPORTANCE_LOW);
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
            Intent open = new Intent(this, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent contentPi = PendingIntent.getActivity(this, 0, open, piFlags);

            Intent toggle = new Intent();
            toggle.setClass(this, ToggleReceiver.class);
            toggle.setAction("com.xiyear.autosend.TOGGLE");
            PendingIntent togglePi = PendingIntent.getBroadcast(this, 1, toggle, piFlags);

            Notification.Builder b;
            if (Build.VERSION.SDK_INT >= 26) b = new Notification.Builder(this, CHANNEL_ID);
            else b = new Notification.Builder(this);

            b.setSmallIcon(android.R.drawable.ic_menu_send)
                    .setContentTitle("自动连发")
                    .setContentText(running ? "运行中" : "已停止")
                    .setOngoing(running)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(contentPi)
                    .addAction(0, running ? "停止" : "开始", togglePi);
            nm.notify(NOTIF_ID, b.build());
        } catch (Throwable ignored) {
        }
    }
}