package ai.eliza.plugins.clock;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ClockAlertReceiver extends BroadcastReceiver {
    static final ExecutorService WORK = Executors.newSingleThreadExecutor();

    @Override public void onReceive(Context context, Intent intent) {
        dispatch(context, intent, goAsync());
    }

    public static void dispatch(Context context, Intent intent, PendingResult result) {
        WORK.execute(() -> {
            try { new ClockAlerts(context).receive(intent); }
            catch (Exception failure) { Log.e(ClockAlerts.LOG, "Clock alert delivery failed", failure); }
            finally { result.finish(); }
        });
    }
}
