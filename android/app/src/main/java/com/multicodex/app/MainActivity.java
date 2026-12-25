package com.multicodex.app;

import android.graphics.Color;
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
