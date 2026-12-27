package com.xiyear.autosend;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

public class ToggleReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        SharedPreferences sp = Config.sp(context);
        boolean run = sp.getBoolean(Config.KEY_RUNNING, false);
        if (run) {
            sp.edit().putBoolean(Config.KEY_RUNNING, false).apply();
        } else {
            sp.edit().putBoolean(Config.KEY_RUNNING, true)
                    .putInt(Config.KEY_SENT_COUNT, 0).apply();
        }
    }
}