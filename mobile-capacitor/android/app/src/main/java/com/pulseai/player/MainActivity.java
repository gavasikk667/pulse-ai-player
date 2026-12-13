package com.pulseai.player;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.Locale;

public class MainActivity extends BridgeActivity {
    private static final String PREFS_NAME = "pulse_tls_prefs";
    private static final String KEY_PIN_SHA256 = "pc_tls_pin_sha256";

    private class PulseTlsBridge {
        @JavascriptInterface
        public void setPinnedSha256(String hexPin) {
            if (hexPin == null) return;
            String clean = hexPin.trim().toUpperCase(Locale.ROOT);
            if (!clean.matches("^[0-9A-F]{64}$")) return;
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit().putString(KEY_PIN_SHA256, clean).apply();
        }
    }

    private static byte[] hexToBytes(String hex) {
        int len = hex.length();
        byte[] out = new byte[len / 2];
        for (int i = 0; i < len; i += 2) {
            out[i / 2] = (byte) ((Character.digit(hex.charAt(i), 16) << 4)
                    + Character.digit(hex.charAt(i + 1), 16));
        }
        return out;
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            WebSettings settings = webView.getSettings();
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);

            webView.addJavascriptInterface(new PulseTlsBridge(), "PulseTlsBridge");
            webView.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                    try {
                        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                        String expectedHex = prefs.getString(KEY_PIN_SHA256, "");
                        SslCertificate cert = error != null ? error.getCertificate() : null;
                        X509Certificate x509 = cert != null ? cert.getX509Certificate() : null;
                        if (expectedHex != null && expectedHex.length() == 64 && x509 != null) {
                            byte[] actual = MessageDigest.getInstance("SHA-256").digest(x509.getEncoded());
                            byte[] expected = hexToBytes(expectedHex);
                            if (MessageDigest.isEqual(actual, expected)) {
                                handler.proceed();
                                return;
                            }
                        }
                    } catch (Exception ignored) {
                    }
                    handler.cancel();
                }
            });
        }
    }
}
