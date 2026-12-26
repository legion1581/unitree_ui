package com.robolegion.unitreeui;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Networking a WebView can't do. TypeScript side: src/platform/native.ts */
@CapacitorPlugin(name = "NativeNet")
public class NativeNetPlugin extends Plugin {

    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 60_000;

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Map<String, HttpURLConnection> active = new ConcurrentHashMap<>();

    private RobotNetwork robotNetwork;

    @Override
    public void load() {
        robotNetwork = new RobotNetwork(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        robotNetwork.close();
    }

    /** HTTP request; request and response bodies are base64. */
    @PluginMethod
    public void request(PluginCall call) {
        executor.execute(() -> {
            String id = call.getString("id", "");
            HttpURLConnection conn = null;
            try {
                URL url = new URL(call.getString("url"));
                conn = call.getBoolean("robot", false) ? robotNetwork.openRobot(url) : robotNetwork.openInternet(url);
                active.put(id, conn);
                call.resolve(exchange(conn, call));
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : e.toString(), e);
            } finally {
                active.remove(id);
                if (conn != null) conn.disconnect();
            }
        });
    }

    /** Undoes the switch to a robot's own Wi-Fi made by a robot request. */
    @PluginMethod
    public void useInternet(PluginCall call) {
        robotNetwork.release();
        call.resolve();
    }

    /** Drops a request the page has given up on. */
    @PluginMethod
    public void cancel(PluginCall call) {
        HttpURLConnection conn = active.remove(call.getString("id", ""));
        // Off the main thread: closing a socket counts as network access.
        if (conn != null) executor.execute(conn::disconnect);
        call.resolve();
    }

    @PluginMethod
    public void multicast(PluginCall call) {
        executor.execute(() -> {
            WifiManager wifi = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            // Android's Wi-Fi driver drops incoming multicast without this lock.
            WifiManager.MulticastLock lock = wifi.createMulticastLock("robot-scan");
            lock.acquire();
            try {
                List<String> replies = MulticastQuery.run(
                    call.getArray("groups").toList(),
                    call.getInt("queryPort"),
                    call.getInt("replyPort"),
                    call.getString("query"),
                    call.getInt("timeoutMs")
                );
                call.resolve(new JSObject().put("replies", new JSArray(replies)));
            } catch (Exception e) {
                call.reject(e.getMessage() != null ? e.getMessage() : e.toString(), e);
            } finally {
                lock.release();
            }
        });
    }

    private static JSObject exchange(HttpURLConnection conn, PluginCall call) throws IOException {
        String method = call.getString("method", "GET");
        conn.setRequestMethod(method);
        conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
        conn.setReadTimeout(READ_TIMEOUT_MS);
        conn.setUseCaches(false);
        JSObject headers = call.getObject("headers", new JSObject());
        for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
            String name = it.next();
            conn.setRequestProperty(name, headers.getString(name));
        }

        if (!method.equals("GET") && !method.equals("HEAD")) {
            byte[] body = Base64.decode(call.getString("body", ""), Base64.DEFAULT);
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(body.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body);
            }
        }

        int status = conn.getResponseCode();
        JSObject responseHeaders = new JSObject();
        for (Map.Entry<String, List<String>> h : conn.getHeaderFields().entrySet()) {
            // The status line comes back under a null name.
            if (h.getKey() != null) responseHeaders.put(h.getKey(), String.join(", ", h.getValue()));
        }
        InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        return new JSObject()
            .put("status", status)
            .put("headers", responseHeaders)
            .put("body", Base64.encodeToString(readAll(in), Base64.NO_WRAP));
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (in != null) {
            byte[] buffer = new byte[16384];
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            in.close();
        }
        return out.toByteArray();
    }
}
