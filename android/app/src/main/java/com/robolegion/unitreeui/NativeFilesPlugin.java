package com.robolegion.unitreeui;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.widget.Toast;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Saves files where the gallery and file manager show them; a WebView ignores
 * download links. Files arrive in pieces: open, write..., close.
 */
@CapacitorPlugin(
    name = "NativeFiles",
    permissions = @Permission(alias = "storage", strings = { Manifest.permission.WRITE_EXTERNAL_STORAGE })
)
public class NativeFilesPlugin extends Plugin {

    private static final String FOLDER = "Unitree UI";

    private static final class Target {
        OutputStream out;
        String directory;
        Uri uri;   // Android 10 and newer
        File file; // older
    }

    private final Map<String, Target> open = new ConcurrentHashMap<>();
    private final AtomicInteger nextId = new AtomicInteger();

    @PluginMethod
    public void open(PluginCall call) {
        if (Build.VERSION.SDK_INT < 29 && getPermissionState("storage") != PermissionState.GRANTED) {
            requestPermissionForAlias("storage", call, "onPermission");
            return;
        }
        try {
            String id = String.valueOf(nextId.incrementAndGet());
            open.put(id, create(call.getString("name", "file"), call.getString("mime", "application/octet-stream")));
            call.resolve(new JSObject().put("id", id));
        } catch (Exception e) {
            fail(call, e);
        }
    }

    @PermissionCallback
    private void onPermission(PluginCall call) {
        if (getPermissionState("storage") == PermissionState.GRANTED) open(call);
        else fail(call, new IOException("storage permission denied"));
    }

    @PluginMethod
    public void write(PluginCall call) {
        String id = call.getString("id", "");
        Target t = open.get(id);
        try {
            if (t == null) throw new IOException("file is not open");
            t.out.write(Base64.decode(call.getString("data", ""), Base64.DEFAULT));
            call.resolve();
        } catch (IOException e) {
            open.remove(id);
            if (t != null) discard(t);
            fail(call, e);
        }
    }

    @PluginMethod
    public void close(PluginCall call) {
        Target t = open.remove(call.getString("id", ""));
        try {
            if (t == null) throw new IOException("file is not open");
            t.out.close();
            publish(t);
            toast("Saved to " + t.directory + "/" + FOLDER);
            call.resolve();
        } catch (IOException e) {
            if (t != null) discard(t);
            fail(call, e);
        }
    }

    private Target create(String name, String mime) throws IOException {
        Target t = new Target();
        Uri collection = null;
        if (mime.startsWith("image/")) {
            t.directory = Environment.DIRECTORY_PICTURES;
            collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
        } else if (mime.startsWith("video/")) {
            t.directory = Environment.DIRECTORY_MOVIES;
            collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
        } else {
            t.directory = Environment.DIRECTORY_DOWNLOADS;
            if (Build.VERSION.SDK_INT >= 29) collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI;
        }

        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, t.directory + "/" + FOLDER);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1); // hidden until complete
            ContentResolver resolver = getContext().getContentResolver();
            t.uri = resolver.insert(collection, values);
            if (t.uri == null) throw new IOException("no storage available");
            t.out = resolver.openOutputStream(t.uri);
        } else {
            File dir = new File(Environment.getExternalStoragePublicDirectory(t.directory), FOLDER);
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
            t.file = new File(dir, new File(name).getName());
            t.out = new FileOutputStream(t.file);
        }
        return t;
    }

    private void publish(Target t) {
        if (t.uri == null) {
            MediaScannerConnection.scanFile(getContext(), new String[] { t.file.getPath() }, null, null);
            return;
        }
        ContentValues done = new ContentValues();
        done.put(MediaStore.MediaColumns.IS_PENDING, 0);
        getContext().getContentResolver().update(t.uri, done, null, null);
    }

    private void discard(Target t) {
        try {
            t.out.close();
        } catch (IOException ignored) {
            // Removed below either way.
        }
        if (t.uri != null) getContext().getContentResolver().delete(t.uri, null, null);
        else t.file.delete();
    }

    private void fail(PluginCall call, Exception e) {
        toast("Could not save the file: " + e.getMessage());
        call.reject(e.getMessage(), e);
    }

    private void toast(String text) {
        getActivity().runOnUiThread(() -> Toast.makeText(getContext(), text, Toast.LENGTH_LONG).show());
    }
}
