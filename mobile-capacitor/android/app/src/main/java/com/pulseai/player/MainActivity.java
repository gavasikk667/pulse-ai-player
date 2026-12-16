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
import androidx.activity.result.ActivityResultLauncher;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String PREFS_NAME = "pulse_tls_prefs";
    private static final String KEY_PIN_SHA256 = "pc_tls_pin_sha256";
    private static final String YT_VISIONOS_UA =
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
    private static final int MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB safety cap
    private static final int MAX_COVER_BYTES = 2 * 1024 * 1024;  // 2 MB safety cap
    private static final int MAX_JSON_BYTES = 5 * 1024 * 1024;   // 5 MB safety cap
    private static final int CHUNK_BYTES = 1024 * 1024;          // 1 MB per range chunk
    private ActivityResultLauncher<ScanOptions> qrLauncher;

    private String getPinnedSha256() {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        return prefs.getString(KEY_PIN_SHA256, "");
    }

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

    private class PulseQrBridge {
        @JavascriptInterface
        public void scanQr() {
            runOnUiThread(() -> {
                if (qrLauncher == null) return;
                ScanOptions opts = new ScanOptions();
                opts.setDesiredBarcodeFormats(ScanOptions.QR_CODE);
                opts.setPrompt("Наведите камеру на QR-код в Pulse на ПК");
                opts.setBeepEnabled(false);
                opts.setOrientationLocked(false);
                qrLauncher.launch(opts);
            });
        }
    }

    private class PulseLanBridge {
        private HttpsURLConnection openPinnedHttps(String urlStr, String method, String bearerToken, int readTimeoutMs) throws Exception {
            URL url = new URL(urlStr);
            if (!"https".equalsIgnoreCase(url.getProtocol())) {
                throw new SecurityException("HTTPS required for LAN sync");
            }
            String expectedHex = getPinnedSha256();
            if (expectedHex == null || expectedHex.length() != 64) {
                throw new SecurityException("Укажите 64-символьный TLS SHA-256 Pin сертификата ПК (или вставьте всю ссылку сопряжения).");
            }
            final byte[] expectedPin = hexToBytes(expectedHex);

            X509TrustManager pinnedTm = new X509TrustManager() {
                @Override
                public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                @Override
                public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                    if (chain == null || chain.length == 0 || chain[0] == null) {
                        throw new CertificateException("Empty server certificate chain");
                    }
                    try {
                        byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                        if (!MessageDigest.isEqual(actual, expectedPin)) {
                            throw new CertificateException("TLS SHA-256 Pin не совпадает с сертификатом ПК");
                        }
                    } catch (CertificateException ce) {
                        throw ce;
                    } catch (Exception e) {
                        throw new CertificateException("Certificate pin check failed", e);
                    }
                }

                @Override
                public X509Certificate[] getAcceptedIssuers() {
                    return new X509Certificate[0];
                }
            };

            SSLContext sslCtx = SSLContext.getInstance("TLS");
            sslCtx.init(null, new TrustManager[]{pinnedTm}, new SecureRandom());

            HttpsURLConnection conn = (HttpsURLConnection) url.openConnection();
            conn.setSSLSocketFactory(sslCtx.getSocketFactory());
            // Hostname is a LAN IP; certificate authenticity is strictly enforced by the SHA-256 pin above.
            conn.setHostnameVerifier((hostname, session) -> true);
            conn.setRequestMethod(method);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(readTimeoutMs);
            if (bearerToken != null && !bearerToken.trim().isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + bearerToken.trim());
            }
            return conn;
        }

        @JavascriptInterface
        public String requestJson(String method, String urlStr, String bearerToken, String bodyJson) {
            try {
                String m = (method == null || method.trim().isEmpty()) ? "GET" : method.trim().toUpperCase(Locale.ROOT);
                HttpsURLConnection conn = openPinnedHttps(urlStr, m, bearerToken, 20000);
                if ("POST".equals(m) || "PUT".equals(m)) {
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json");
                    byte[] reqBytes = (bodyJson != null ? bodyJson : "{}").getBytes(StandardCharsets.UTF_8);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(reqBytes);
                    }
                }
                int code = conn.getResponseCode();
                InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
                String respText = is != null ? readStreamText(is, MAX_JSON_BYTES) : "";
                JSONObject out = new JSONObject();
                out.put("ok", code >= 200 && code < 300);
                out.put("status", code);
                out.put("body", respText);
                return out.toString();
            } catch (Exception e) {
                return buildErrorJson(e.getMessage() != null ? e.getMessage() : "LAN request failed");
            }
        }

        @JavascriptInterface
        public String downloadBase64(String urlStr, String bearerToken) {
            try {
                HttpsURLConnection conn = openPinnedHttps(urlStr, "GET", bearerToken, 45000);
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    return buildErrorJson("HTTP " + code);
                }
                String ct = conn.getContentType();
                String mime = (ct != null && !ct.isEmpty()) ? ct.split(";")[0].trim() : "application/octet-stream";
                byte[] data = readStreamBytes(conn.getInputStream(), MAX_AUDIO_BYTES);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("mime", mime);
                out.put("b64", Base64.encodeToString(data, Base64.NO_WRAP));
                return out.toString();
            } catch (Exception e) {
                return buildErrorJson(e.getMessage() != null ? e.getMessage() : "LAN download failed");
            }
        }
    }

    private class PulseMediaBridge {
        private volatile String cachedVisitorData = "";
        private volatile String cachedScClientId = "";

        private String fetchSoundCloudClientId(boolean forceRefresh) throws Exception {
            if (!forceRefresh && cachedScClientId != null && !cachedScClientId.isEmpty()) {
                return cachedScClientId;
            }
            String html = new String(fetchBytesFollowRedirects("https://soundcloud.com/", 2 * 1024 * 1024), StandardCharsets.UTF_8);
            Matcher m = Pattern.compile("https://a-v2\\.sndcdn\\.com/assets/[^\"]+\\.js").matcher(html);
            List<String> scripts = new ArrayList<>();
            while (m.find()) {
                scripts.add(m.group());
            }
            Pattern cidPat = Pattern.compile("client_id:\"([A-Za-z0-9]{20,40})\"");
            int startIdx = Math.max(0, scripts.size() - 8);
            for (int i = scripts.size() - 1; i >= startIdx; i--) {
                try {
                    String js = new String(fetchBytesFollowRedirects(scripts.get(i), 4 * 1024 * 1024), StandardCharsets.UTF_8);
                    Matcher cm = cidPat.matcher(js);
                    if (cm.find()) {
                        cachedScClientId = cm.group(1);
                        return cachedScClientId;
                    }
                } catch (Exception ignored) {}
            }
            throw new RuntimeException("SoundCloud client_id not found");
        }

        private JSONObject pickSoundCloudTranscoding(JSONArray transcodings) {
            if (transcodings == null) return null;
            JSONObject progressive = null;
            JSONObject mp4Hls = null;
            JSONObject mp3Hls = null;
            for (int i = 0; i < transcodings.length(); i++) {
                JSONObject tc = transcodings.optJSONObject(i);
                if (tc == null) continue;
                JSONObject fmt = tc.optJSONObject("format");
                if (fmt == null) continue;
                String proto = fmt.optString("protocol", "");
                String mime = fmt.optString("mime_type", "");
                if ("progressive".equals(proto) && progressive == null) {
                    progressive = tc;
                } else if ("hls".equals(proto) && mime.contains("mp4") && mp4Hls == null) {
                    mp4Hls = tc;
                } else if ("hls".equals(proto) && mime.contains("mpeg") && !mime.contains("mpegurl") && mp3Hls == null) {
                    mp3Hls = tc;
                }
            }
            if (progressive != null) return progressive;
            if (mp4Hls != null) return mp4Hls;
            return mp3Hls;
        }

        @JavascriptInterface
        public String searchSoundCloud(String query, int limit) {
            try {
                if (query == null || query.trim().isEmpty()) {
                    return "{\"ok\":true,\"tracks\":[]}";
                }
                int maxRes = Math.max(1, Math.min(limit <= 0 ? 15 : limit, 25));
                String cid = fetchSoundCloudClientId(false);
                String qEnc = URLEncoder.encode(query.trim(), "UTF-8");
                String apiUrl = "https://api-v2.soundcloud.com/search/tracks?q=" + qEnc + "&client_id=" + cid + "&limit=" + maxRes;
                byte[] rawBytes;
                try {
                    rawBytes = fetchBytesFollowRedirects(apiUrl, MAX_JSON_BYTES);
                } catch (Exception e) {
                    cid = fetchSoundCloudClientId(true);
                    apiUrl = "https://api-v2.soundcloud.com/search/tracks?q=" + qEnc + "&client_id=" + cid + "&limit=" + maxRes;
                    rawBytes = fetchBytesFollowRedirects(apiUrl, MAX_JSON_BYTES);
                }
                JSONObject root = new JSONObject(new String(rawBytes, StandardCharsets.UTF_8));
                JSONArray col = root.optJSONArray("collection");
                JSONArray tracks = new JSONArray();
                if (col != null) {
                    for (int i = 0; i < col.length() && tracks.length() < maxRes; i++) {
                        JSONObject item = col.optJSONObject(i);
                        if (item == null) continue;
                        long scId = item.optLong("id", 0);
                        if (scId <= 0) continue;
                        int durSec = (int) (item.optLong("duration", 0) / 1000L);
                        if (durSec < 20) continue;
                        String title = item.optString("title", "").trim();
                        JSONObject user = item.optJSONObject("user");
                        String artist = user != null ? user.optString("username", "").trim() : "";
                        String art = item.optString("artwork_url", "");
                        if (art.isEmpty() && user != null) {
                            art = user.optString("avatar_url", "");
                        }
                        if (!art.isEmpty()) {
                            art = art.replace("-large.", "-t500x500.");
                        }
                        JSONObject media = item.optJSONObject("media");
                        JSONObject tc = pickSoundCloudTranscoding(media != null ? media.optJSONArray("transcodings") : null);
                        if (tc == null) continue;

                        JSONObject tr = new JSONObject();
                        tr.put("id", "soundcloud:" + scId);
                        tr.put("source", "soundcloud");
                        tr.put("sc_id", String.valueOf(scId));
                        tr.put("title", title);
                        tr.put("artist", artist);
                        tr.put("duration", durSec);
                        tr.put("cover_url", art);
                        tr.put("sc_transcoding_url", tc.optString("url", ""));
                        tr.put("sc_auth", item.optString("track_authorization", ""));
                        tracks.put(tr);
                    }
                }
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("tracks", tracks);
                return out.toString();
            } catch (Exception e) {
                return buildErrorJson(e.getMessage() != null ? e.getMessage() : "SoundCloud search failed");
            }
        }

        @JavascriptInterface
        public String downloadSoundCloudAudioBase64(String scIdRaw, String transcodingUrl, String trackAuth) {
            try {
                String scId = scIdRaw != null ? scIdRaw.replace("soundcloud:", "").trim() : "";
                if (!scId.matches("^[0-9]{4,20}$")) {
                    throw new IllegalArgumentException("Invalid SoundCloud track ID");
                }
                String cid = fetchSoundCloudClientId(false);
                String tcUrl = transcodingUrl != null ? transcodingUrl.trim() : "";
                String ta = trackAuth != null ? trackAuth.trim() : "";
                String mimeOut = "audio/mp4";
                boolean isHls = true;

                if (tcUrl.isEmpty()) {
                    String metaUrl = "https://api-v2.soundcloud.com/tracks/" + scId + "?client_id=" + cid;
                    JSONObject item = new JSONObject(new String(fetchBytesFollowRedirects(metaUrl, MAX_JSON_BYTES), StandardCharsets.UTF_8));
                    ta = item.optString("track_authorization", "");
                    JSONObject media = item.optJSONObject("media");
                    JSONObject tc = pickSoundCloudTranscoding(media != null ? media.optJSONArray("transcodings") : null);
                    if (tc == null) throw new RuntimeException("No SoundCloud stream available");
                    tcUrl = tc.optString("url", "");
                    JSONObject fmt = tc.optJSONObject("format");
                    if (fmt != null) {
                        isHls = "hls".equals(fmt.optString("protocol", "hls"));
                        String m = fmt.optString("mime_type", "");
                        mimeOut = m.contains("mpeg") ? "audio/mpeg" : "audio/mp4";
                    }
                } else {
                    isHls = tcUrl.contains("/hls");
                    mimeOut = tcUrl.contains("mpeg") ? "audio/mpeg" : "audio/mp4";
                }

                String sep = tcUrl.contains("?") ? "&" : "?";
                String resolveUrl = tcUrl + sep + "client_id=" + cid + (ta.isEmpty() ? "" : "&track_authorization=" + URLEncoder.encode(ta, "UTF-8"));
                JSONObject resJson = new JSONObject(new String(fetchBytesFollowRedirects(resolveUrl, 512 * 1024), StandardCharsets.UTF_8));
                String streamUrl = resJson.optString("url", "");
                if (streamUrl.isEmpty()) throw new RuntimeException("SoundCloud stream URL empty");

                byte[] audioBytes;
                if (!isHls) {
                    audioBytes = fetchBytesFollowRedirects(streamUrl, MAX_AUDIO_BYTES);
                } else {
                    String m3u8 = new String(fetchBytesFollowRedirects(streamUrl, 2 * 1024 * 1024), StandardCharsets.UTF_8);
                    List<String> segUrls = new ArrayList<>();
                    Matcher initM = Pattern.compile("#EXT-X-MAP:URI=\"([^\"]+)\"").matcher(m3u8);
                    if (initM.find()) {
                        segUrls.add(initM.group(1));
                    }
                    for (String line : m3u8.split("\\r?\\n")) {
                        String trimmed = line.trim();
                        if (trimmed.startsWith("https://")) {
                            segUrls.add(trimmed);
                        }
                    }
                    if (segUrls.isEmpty()) throw new RuntimeException("Empty SoundCloud HLS playlist");
                    ByteArrayOutputStream bos = new ByteArrayOutputStream(2 * 1024 * 1024);
                    for (String seg : segUrls) {
                        byte[] part = fetchBytesFollowRedirects(seg, 4 * 1024 * 1024);
                        bos.write(part);
                        if (bos.size() > MAX_AUDIO_BYTES) {
                            throw new RuntimeException("File exceeds safety size limit");
                        }
                    }
                    audioBytes = bos.toByteArray();
                }

                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("mime", mimeOut);
                out.put("b64", Base64.encodeToString(audioBytes, Base64.NO_WRAP));
                return out.toString();
            } catch (Exception e) {
                return buildErrorJson(e.getMessage() != null ? e.getMessage() : "SoundCloud download failed");
            }
        }

        @JavascriptInterface
        public String downloadImageBase64(String urlStr) {
            try {
                if (urlStr == null || !urlStr.startsWith("https://")) return "{\"ok\":false}";
                byte[] img = fetchBytesFollowRedirects(urlStr, MAX_COVER_BYTES);
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("mime", "image/jpeg");
                out.put("b64", Base64.encodeToString(img, Base64.NO_WRAP));
                return out.toString();
            } catch (Exception e) {
                return "{\"ok\":false}";
            }
        }

        private JSONObject buildVisionOsClient(String visitorData) throws Exception {
            JSONObject client = new JSONObject();
            client.put("clientName", "VISIONOS");
            client.put("clientVersion", "1.02");
            client.put("deviceMake", "Apple");
            client.put("deviceModel", "RealityDevice17,1");
            client.put("osName", "visionOS");
            client.put("osVersion", "26.5.23O471");
            client.put("hl", "en");
            if (visitorData != null && !visitorData.isEmpty()) {
                client.put("visitorData", visitorData);
            }
            return client;
        }

        private String fetchVisitorData(boolean forceRefresh) throws Exception {
            if (!forceRefresh && cachedVisitorData != null && !cachedVisitorData.isEmpty()) {
                return cachedVisitorData;
            }
            JSONObject ctx = new JSONObject();
            ctx.put("client", buildVisionOsClient(""));
            JSONObject body = new JSONObject();
            body.put("context", ctx);

            URL url = new URL("https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", YT_VISIONOS_UA);
            conn.setRequestProperty("X-YouTube-Client-Name", "101");
            conn.setRequestProperty("X-YouTube-Client-Version", "1.02");

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            int code = conn.getResponseCode();
            if (code == 200) {
                String txt = readStreamText(conn.getInputStream(), 512 * 1024);
                JSONObject j = new JSONObject(txt);
                JSONObject rc = j.optJSONObject("responseContext");
                if (rc != null) {
                    String vd = rc.optString("visitorData", "");
                    if (!vd.isEmpty()) {
                        cachedVisitorData = vd;
                        return vd;
                    }
                }
            }
            return cachedVisitorData;
        }

        private JSONObject resolveBestAudioOnce(String videoId, String visitorData) throws Exception {
            JSONObject ctx = new JSONObject();
            ctx.put("client", buildVisionOsClient(visitorData));
            JSONObject body = new JSONObject();
            body.put("videoId", videoId);
            body.put("context", ctx);
            body.put("contentCheckOk", true);
            body.put("racyCheckOk", true);

            URL url = new URL("https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("User-Agent", YT_VISIONOS_UA);
            conn.setRequestProperty("X-YouTube-Client-Name", "101");
            conn.setRequestProperty("X-YouTube-Client-Version", "1.02");
            conn.setRequestProperty("Origin", "https://www.youtube.com");
            if (visitorData != null && !visitorData.isEmpty()) {
                conn.setRequestProperty("X-Goog-Visitor-Id", visitorData);
            }

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.toString().getBytes(StandardCharsets.UTF_8));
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

        private JSONObject resolveBestAudio(String videoId) throws Exception {
            if (videoId == null || !videoId.matches("^[A-Za-z0-9_-]{11}$")) {
                throw new IllegalArgumentException("Invalid YouTube video ID");
            }
            String vd = fetchVisitorData(false);
            try {
                return resolveBestAudioOnce(videoId, vd);
            } catch (Exception firstErr) {
                String freshVd = fetchVisitorData(true);
                return resolveBestAudioOnce(videoId, freshVd);
            }
        }

        private byte[] fetchBytesFollowRedirects(String urlStr, int maxBytes) throws Exception {
            String currentUrl = urlStr;
            for (int hop = 0; hop < 5; hop++) {
                URL url = new URL(currentUrl);
                if (!"https".equalsIgnoreCase(url.getProtocol())) {
                    throw new SecurityException("HTTPS required");
                }
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(30000);
                conn.setRequestProperty("User-Agent", YT_VISIONOS_UA);
                int code = conn.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || loc.isEmpty()) {
                        throw new RuntimeException("Empty redirect");
                    }
                    currentUrl = new URL(url, loc).toString();
                    continue;
                }
                if (code != 200 && code != 206) {
                    conn.disconnect();
                    throw new RuntimeException("HTTP " + code);
                }
                return readStreamBytes(conn.getInputStream(), maxBytes);
            }
            throw new RuntimeException("Too many redirects");
        }

        private byte[] fetchAudioChunked(String baseUrl, long contentLength) throws Exception {
            if (contentLength <= 0 || contentLength > MAX_AUDIO_BYTES) {
                return fetchBytesFollowRedirects(baseUrl, MAX_AUDIO_BYTES);
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream((int) contentLength);
            long start = 0;
            String sep = baseUrl.contains("?") ? "&" : "?";
            while (start < contentLength) {
                long end = Math.min(contentLength - 1, start + CHUNK_BYTES - 1);
                String chunkUrl = baseUrl + sep + "range=" + start + "-" + end;
                byte[] part = fetchBytesFollowRedirects(chunkUrl, CHUNK_BYTES + 65536);
                if (part.length == 0) break;
                bos.write(part);
                if (bos.size() > MAX_AUDIO_BYTES) {
                    throw new RuntimeException("File exceeds safety size limit");
                }
                start = end + 1;
            }
            return bos.toByteArray();
        }

        private int parseDurationSec(String text) {
            if (text == null || text.trim().isEmpty()) return 0;
            String[] parts = text.trim().split(":");
            try {
                if (parts.length == 2) {
                    return Integer.parseInt(parts[0]) * 60 + Integer.parseInt(parts[1]);
                } else if (parts.length == 3) {
                    return Integer.parseInt(parts[0]) * 3600 + Integer.parseInt(parts[1]) * 60 + Integer.parseInt(parts[2]);
                }
            } catch (Exception ignored) {}
            return 0;
        }

        private String extractRunsText(JSONObject obj) {
            if (obj == null) return "";
            String simple = obj.optString("simpleText", "");
            if (!simple.isEmpty()) return simple;
            JSONArray runs = obj.optJSONArray("runs");
            if (runs == null) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < runs.length(); i++) {
                JSONObject r = runs.optJSONObject(i);
                if (r != null) sb.append(r.optString("text", ""));
            }
            return sb.toString().trim();
        }

        private boolean isNonMusicOrReuploader(String titleLower, String channelLower, String queryLower) {
            String[] bad = {
                "реакция", "reaction", "реакт", "подкаст", "podcast", "интервью", "interview",
                "обзор", "review", "влог", "vlog", "подписчики", "челлендж", "challenge",
                "пранк", "prank", "разбор", "стрим", "livestream", "полный альбом", "full album",
                "compilation", "сборник", "1 hour", "10 hours", "1 час", "как сделать", "tutorial",
                "behind the scenes", "making of", "backstage", "реакции"
            };
            for (String b : bad) {
                if (titleLower.contains(b) || channelLower.contains(b)) return true;
            }
            if (channelLower.endsWith("- topic") || channelLower.contains("vevo")) {
                return false;
            }
            String[] reupChannels = {
                "hypertunes", "7clouds", "unique vibes", "syrebralvibes", "shadow music",
                "vibe music", "superb lyrics", "lyrics", "nightcore", "slowed", "sped up", "tiktok"
            };
            for (String rc : reupChannels) {
                if (channelLower.contains(rc) && !queryLower.contains(rc)) return true;
            }
            if ((titleLower.contains("(lyrics)") || titleLower.contains("[lyrics]")) && !queryLower.contains("lyrics")) {
                String cNorm = channelLower.replaceAll("[^a-zа-яё0-9]+", "");
                String tNorm = titleLower.replaceAll("[^a-zа-яё0-9]+", "");
                if (!cNorm.isEmpty() && !tNorm.contains(cNorm)) return true;
            }
            String[] bootlegs = {"slowed", "sped up", "speed up", "nightcore", "8d audio", "mashup", "cover by", "кавер"};
            for (String bl : bootlegs) {
                if (titleLower.contains(bl) && !queryLower.contains(bl)) return true;
            }
            return false;
        }

        @JavascriptInterface
        public String searchYouTube(String query, int limit) {
            try {
                if (query == null || query.trim().isEmpty()) {
                    return "{\"ok\":true,\"tracks\":[]}";
                }
                int maxRes = Math.max(1, Math.min(limit <= 0 ? 15 : limit, 25));
                JSONObject client = new JSONObject();
                client.put("clientName", "WEB");
                client.put("clientVersion", "2.20250219.01.00");
                client.put("hl", "en");
                client.put("gl", "US");
                JSONObject ctx = new JSONObject();
                ctx.put("client", client);
                JSONObject body = new JSONObject();
                body.put("query", query.trim());
                body.put("context", ctx);

                URL url = new URL("https://www.youtube.com/youtubei/v1/search?prettyPrint=false");
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(15000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("User-Agent", YT_VISIONOS_UA);

                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                }
                int code = conn.getResponseCode();
                if (code != 200) {
                    return buildErrorJson("YouTube search HTTP " + code);
                }
                String respText = readStreamText(conn.getInputStream(), MAX_JSON_BYTES);
                JSONObject root = new JSONObject(respText);
                JSONArray sections = root
                        .optJSONObject("contents")
                        .optJSONObject("twoColumnSearchResultsRenderer")
                        .optJSONObject("primaryContents")
                        .optJSONObject("sectionListRenderer")
                        .optJSONArray("contents");

                JSONArray tracks = new JSONArray();
                if (sections != null) {
                    for (int s = 0; s < sections.length() && tracks.length() < maxRes; s++) {
                        JSONObject sec = sections.optJSONObject(s);
                        if (sec == null) continue;
                        JSONObject isr = sec.optJSONObject("itemSectionRenderer");
                        if (isr == null) continue;
                        JSONArray items = isr.optJSONArray("contents");
                        if (items == null) continue;
                        for (int i = 0; i < items.length() && tracks.length() < maxRes; i++) {
                            JSONObject it = items.optJSONObject(i);
                            if (it == null) continue;
                            JSONObject vr = it.optJSONObject("videoRenderer");
                            if (vr == null) continue;
                            String vid = vr.optString("videoId", "");
                            if (!vid.matches("^[A-Za-z0-9_-]{11}$")) continue;
                            String title = extractRunsText(vr.optJSONObject("title"));
                            String artist = extractRunsText(vr.optJSONObject("ownerText"));
                            String durStr = extractRunsText(vr.optJSONObject("lengthText"));
                            int durSec = parseDurationSec(durStr);
                            if (durSec < 45 || durSec > 540) continue;
                            if (isNonMusicOrReuploader(title.toLowerCase(Locale.ROOT), artist.toLowerCase(Locale.ROOT), query.toLowerCase(Locale.ROOT))) continue;

                            JSONObject tr = new JSONObject();
                            tr.put("id", "youtube:" + vid);
                            tr.put("video_id", vid);
                            tr.put("title", title);
                            tr.put("artist", artist.replace(" - Topic", "").trim());
                            tr.put("duration", durSec);
                            tr.put("cover_url", "https://i.ytimg.com/vi/" + vid + "/hqdefault.jpg");
                            tracks.put(tr);
                        }
                    }
                }
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("tracks", tracks);
                return out.toString();
            } catch (Exception e) {
                return buildErrorJson(e.getMessage() != null ? e.getMessage() : "Search failed");
            }
        }

        @JavascriptInterface
        public String downloadYouTubeAudioBase64(String videoId) {
            try {
                JSONObject meta = resolveBestAudio(videoId);
                byte[] audioBytes = fetchAudioChunked(meta.getString("url"), meta.optLong("contentLength", 0));
                JSONObject out = new JSONObject();
                out.put("ok", true);
                out.put("mime", meta.getString("mime"));
                out.put("b64", Base64.encodeToString(audioBytes, Base64.NO_WRAP));
                return out.toString();
            } catch (Exception e) {
                return buildErrorJson(e.getMessage() != null ? e.getMessage() : "Download failed");
            }
        }

        @JavascriptInterface
        public String downloadYouTubeCoverBase64(String videoId) {
            try {
                if (videoId == null || !videoId.matches("^[A-Za-z0-9_-]{11}$")) {
                    return "{\"ok\":false}";
                }
                byte[] img = fetchBytesFollowRedirects("https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg", MAX_COVER_BYTES);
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

    private static byte[] readStreamBytes(InputStream is, int maxBytes) throws Exception {
        try (InputStream in = is; ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int n;
            int total = 0;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    throw new RuntimeException("File exceeds safety size limit");
                }
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }

    private static String readStreamText(InputStream is, int maxBytes) throws Exception {
        byte[] bytes = readStreamBytes(is, maxBytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static String buildErrorJson(String msg) {
        try {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", msg != null ? msg : "Error");
            return err.toString();
        } catch (Exception ignored) {
            return "{\"ok\":false,\"error\":\"Error\"}";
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
        qrLauncher = registerForActivityResult(new ScanContract(), result -> {
            if (result != null && result.getContents() != null && this.bridge != null && this.bridge.getWebView() != null) {
                String jsArg = JSONObject.quote(result.getContents());
                WebView wv = this.bridge.getWebView();
                wv.post(() -> wv.evaluateJavascript(
                        "window.__onPulseQrScanned && window.__onPulseQrScanned(" + jsArg + ");", null));
            }
        });
        super.onCreate(savedInstanceState);
        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView webView = this.bridge.getWebView();
            WebSettings settings = webView.getSettings();
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setAllowFileAccessFromFileURLs(false);
            settings.setAllowUniversalAccessFromFileURLs(false);

            webView.addJavascriptInterface(new PulseTlsBridge(), "PulseTlsBridge");
            webView.addJavascriptInterface(new PulseQrBridge(), "PulseQrBridge");
            webView.addJavascriptInterface(new PulseLanBridge(), "PulseLanBridge");
            webView.addJavascriptInterface(new PulseMediaBridge(), "PulseMediaBridge");
            webView.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                    try {
                        String expectedHex = getPinnedSha256();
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
