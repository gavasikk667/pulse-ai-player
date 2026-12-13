package com.pulseai.player;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Bundle;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String PREFS_NAME = "pulse_tls_prefs";
    private static final String KEY_PIN_SHA256 = "pc_tls_pin_sha256";
    private static final String YT_IOS_UA = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
    private static final int MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB safety cap
    private static final int MAX_COVER_BYTES = 2 * 1024 * 1024;  // 2 MB safety cap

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

    private class PulseMediaBridge {
        private JSONObject resolveBestAudio(String videoId) throws Exception {
            if (videoId == null || !videoId.matches("^[A-Za-z0-9_-]{11}$")) {
                throw new IllegalArgumentException("Invalid YouTube video ID");
            }
            JSONObject client = new JSONObject();
            client.put("clientName", "IOS");
            client.put("clientVersion", "20.10.4");
            client.put("deviceModel", "iPhone16,2");
            client.put("hl", "en");
            client.put("gl", "US");

            JSONObject ctx = new JSONObject();
            ctx.put("client", client);
            JSONObject body = new JSONObject();
            body.put("videoId", videoId);
            body.put("context", ctx);

            URL url = new URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", YT_IOS_UA);

            byte[] reqBytes = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(reqBytes);
            }

            int code = conn.getResponseCode();
            if (code != 200) {
                throw new RuntimeException("YouTube player HTTP " + code);
            }
            String respText = readStreamText(conn.getInputStream(), 2 * 1024 * 1024);
            JSONObject json = new JSONObject(respText);
            JSONObject streaming = json.optJSONObject("streamingData");
            if (streaming == null) {
                String status = json.optJSONObject("playabilityStatus") != null
                        ? json.optJSONObject("playabilityStatus").optString("status", "UNPLAYABLE")
                        : "UNPLAYABLE";
                throw new RuntimeException("Stream unavailable: " + status);
            }
            JSONArray formats = streaming.optJSONArray("adaptiveFormats");
            if (formats == null || formats.length() == 0) {
                throw new RuntimeException("No adaptive formats");
            }
            JSONObject bestMp4 = null;
            JSONObject bestAny = null;
            int bestMp4Bitrate = -1;
            int bestAnyBitrate = -1;
            for (int i = 0; i < formats.length(); i++) {
                JSONObject f = formats.optJSONObject(i);
                if (f == null) continue;
                String mime = f.optString("mimeType", "");
                String streamUrl = f.optString("url", "");
                if (!mime.startsWith("audio/") || streamUrl.isEmpty()) continue;
                int br = f.optInt("bitrate", 0);
                if (mime.startsWith("audio/mp4") && br > bestMp4Bitrate) {
                    bestMp4 = f;
                    bestMp4Bitrate = br;
                }
                if (br > bestAnyBitrate) {
                    bestAny = f;
                    bestAnyBitrate = br;
                }
            }
            JSONObject chosen = bestMp4 != null ? bestMp4 : bestAny;
            if (chosen == null) {
                throw new RuntimeException("No audio stream found");
            }
            String mimeClean = chosen.optString("mimeType", "audio/mp4").split(";")[0].trim();
            JSONObject res = new JSONObject();
            res.put("url", chosen.getString("url"));
            res.put("mime", mimeClean);
            res.put("contentLength", chosen.optLong("contentLength", 0));
            return res;
        }

        private byte[] fetchBytes(String urlStr, int maxBytes) throws Exception {
            URL url = new URL(urlStr);
            if (!"https".equalsIgnoreCase(url.getProtocol())) {
                throw new SecurityException("HTTPS required");
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("User-Agent", YT_IOS_UA);
            int code = conn.getResponseCode();
            if (code != 200 && code != 206) {
                throw new RuntimeException("HTTP " + code);
            }
            try (InputStream is = conn.getInputStream();
                 ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[16384];
                int n;
                int total = 0;
                while ((n = is.read(buf)) != -1) {
                    total += n;
                    if (total > maxBytes) {
                        throw new RuntimeException("File exceeds safety size limit");
                    }
                    bos.write(buf, 0, n);
                }
                return bos.toByteArray();
            }
        }

        private String readStreamText(InputStream is, int maxBytes) throws Exception {
            try (InputStream in = is; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                int total = 0;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > maxBytes) break;
                    bos.write(buf, 0, n);
                }
                return new String(bos.toByteArray(), StandardCharsets.UTF_8);
            }
        }

        @JavascriptInterface
        public String downloadYouTubeAudioBase64(String videoId) {
            try {
                JSONObject meta = resolveBestAudio(videoId);
                byte[] audioBytes = fetchBytes(meta.getString("url"), MAX_AUDIO_BYTES);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("mime", meta.getString("mime"));
                out.put("b64", Base64.encodeToString(audioBytes, Base64.NO_WRAP));
                return out.toString();
            } catch (Exception e) {
                try {
                    JSONObject err = new JSONObject();
                    err.put("ok", false);
                    err.put("error", e.getMessage() != null ? e.getMessage() : "Download failed");
                    return err.toString();
                } catch (Exception ignored) {
                    return "{\"ok\":false,\"error\":\"Download failed\"}";
                }
            }
        }

        @JavascriptInterface
        public String downloadYouTubeCoverBase64(String videoId) {
            try {
                if (videoId == null || !videoId.matches("^[A-Za-z0-9_-]{11}$")) {
                    return "{\"ok\":false}";
                }
                byte[] img = fetchBytes("https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg", MAX_COVER_BYTES);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("mime", "image/jpeg");
                out.put("b64", Base64.encodeToString(img, Base64.NO_WRAP));
                return out.toString();
            } catch (Exception e) {
                return "{\"ok\":false}";
            }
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
            webView.addJavascriptInterface(new PulseMediaBridge(), "PulseMediaBridge");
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
