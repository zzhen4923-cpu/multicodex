package com.multicodex.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);
            webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
            webView.addJavascriptInterface(new ThemeBridge(), "MultiCodexNative");
        }
    }

    private class ThemeBridge {
        private static final String CHANNEL = "multicodex_tasks";

        @JavascriptInterface
        public boolean notificationsAllowed() {
            return NotificationManagerCompat.from(MainActivity.this).areNotificationsEnabled();
        }

        @JavascriptInterface
        public void requestTaskNotifications() {
            if (Build.VERSION.SDK_INT >= 33) {
                runOnUiThread(() -> requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 3141));
            }
        }

        @JavascriptInterface
        public void notifyTask(String event) {
            if (!notificationsAllowed()) return;
            String title;
            switch (event) {
                case "approval": title = "Codex 需要你的审批"; break;
                case "completed": title = "Codex 任务已完成"; break;
                case "failed": title = "Codex 任务失败"; break;
                case "interrupted": title = "Codex 任务已中断"; break;
                default: return;
            }
            if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
            NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(new NotificationChannel(
                    CHANNEL, "任务与审批", NotificationManager.IMPORTANCE_DEFAULT));
            }
            Intent open = new Intent(MainActivity.this, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent tap = PendingIntent.getActivity(MainActivity.this, 0, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            manager.notify(event.equals("approval") ? 1 : 2, new NotificationCompat.Builder(MainActivity.this, CHANNEL)
                .setSmallIcon(R.drawable.ic_task)
                .setContentTitle(title)
                .setContentText("打开 MultiCodex 查看任务")
                .setContentIntent(tap)
                .setAutoCancel(true)
                .build());
        }

        @JavascriptInterface
        public void setTheme(final String theme) {
            runOnUiThread(() -> {
                Window window = getWindow();
                if (window == null) return;
                boolean isLight = "light".equals(theme);
                int color = isLight
                    ? Color.parseColor("#FFFFFF")
                    : ("oled".equals(theme) ? Color.parseColor("#000000") : Color.parseColor("#0B0E14"));

                window.setStatusBarColor(color);
                window.setNavigationBarColor(color);

                if (bridge != null && bridge.getWebView() != null) {
                    bridge.getWebView().setBackgroundColor(color);
                }

                WindowInsetsControllerCompat controller =
                    WindowCompat.getInsetsController(window, window.getDecorView());
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(isLight);
                    controller.setAppearanceLightNavigationBars(isLight);
                }
            });
        }
    }
}
