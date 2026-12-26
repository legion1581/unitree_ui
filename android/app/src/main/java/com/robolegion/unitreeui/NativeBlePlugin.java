package com.robolegion.unitreeui;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.ParcelUuid;
import android.os.SystemClock;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Bluetooth LE transport: scan, connect, write, notifications. The protocol is
 * in src/platform/ble/. The page queues operations, so each connection has at
 * most one pending call.
 */
@SuppressLint("MissingPermission") // every path starts with ready()
@CapacitorPlugin(
    name = "NativeBle",
    permissions = {
        @Permission(alias = "ble", strings = { Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT }),
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION })
    }
)
public class NativeBlePlugin extends Plugin {

    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private static final int OPERATION_TIMEOUT_MS = 10_000;

    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    /** Everything except the GATT callbacks runs here. */
    private Handler handler;

    @Override
    public void load() {
        HandlerThread thread = new HandlerThread("ble");
        thread.start();
        handler = new Handler(thread.getLooper());
    }

    @Override
    protected void handleOnDestroy() {
        for (Connection c : connections.values()) c.close();
        connections.clear();
        handler.getLooper().quitSafely();
    }

    private BluetoothAdapter adapter() {
        BluetoothManager manager = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        return manager == null ? null : manager.getAdapter();
    }

    @PluginMethod
    public void state(PluginCall call) {
        BluetoothAdapter a = adapter();
        call.resolve(new JSObject().put("supported", a != null).put("enabled", a != null && a.isEnabled()));
    }

    // ── Permission and Bluetooth switch ──

    /** Before Android 12, scanning counts as location access. */
    private static String permission() {
        return Build.VERSION.SDK_INT >= 31 ? "ble" : "location";
    }

    /** True when the call can go on. Otherwise it continues from the callbacks below, or is rejected. */
    private boolean ready(PluginCall call) {
        BluetoothAdapter a = adapter();
        if (a == null) {
            call.reject("This device has no Bluetooth");
        } else if (getPermissionState(permission()) != PermissionState.GRANTED) {
            requestPermissionForAlias(permission(), call, "onPermission");
        } else if (!a.isEnabled()) {
            startActivityForResult(call, new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE), "onEnabled");
        } else {
            return true;
        }
        return false;
    }

    @PermissionCallback
    private void onPermission(PluginCall call) {
        if (getPermissionState(permission()) == PermissionState.GRANTED) resume(call);
        else call.reject("Bluetooth permission denied. Allow it in the Android settings of this app.");
    }

    @ActivityCallback
    private void onEnabled(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_OK) resume(call);
        else call.reject("Bluetooth is switched off");
    }

    private void resume(PluginCall call) {
        if (call.getMethodName().equals("connect")) connect(call);
        else scan(call);
    }

    // ── Scan ──

    @PluginMethod
    public void scan(PluginCall call) {
        if (!ready(call)) return;
        BluetoothLeScanner scanner = adapter().getBluetoothLeScanner();
        if (scanner == null) {
            call.reject("Bluetooth is switched off");
            return;
        }
        Map<String, JSObject> found = new LinkedHashMap<>();
        ScanCallback callback = new ScanCallback() {
            @Override
            public void onScanResult(int type, ScanResult result) {
                handler.post(() -> remember(found, result));
            }

            @Override
            public void onScanFailed(int code) {
                handler.post(() -> {
                    handler.removeCallbacksAndMessages(call); // the result below
                    call.reject("Bluetooth scan failed (code " + code + ")");
                });
            }
        };
        scanner.startScan(null, new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), callback);
        handler.postAtTime(() -> {
            if (adapter().isEnabled()) scanner.stopScan(callback);
            JSArray devices = new JSArray();
            for (JSObject d : found.values()) devices.put(d);
            call.resolve(new JSObject().put("devices", devices));
        }, call, SystemClock.uptimeMillis() + call.getInt("timeoutMs", 8000));
    }

    /** The name and the services can come in different packets. */
    private static void remember(Map<String, JSObject> found, ScanResult result) {
        String address = result.getDevice().getAddress();
        ScanRecord record = result.getScanRecord();
        String name = record == null ? null : record.getDeviceName();
        if (name == null) name = result.getDevice().getName();
        JSObject d = found.get(address);
        if (d == null) {
            d = new JSObject().put("address", address).put("name", "").put("services", new JSArray());
            found.put(address, d);
        }
        if (name != null) d.put("name", name);
        d.put("rssi", result.getRssi());
        if (record != null && record.getServiceUuids() != null) {
            JSArray services = new JSArray();
            for (ParcelUuid u : record.getServiceUuids()) services.put(u.toString());
            d.put("services", services);
        }
    }

    // ── Connections ──

    @PluginMethod
    public void connect(PluginCall call) {
        if (!ready(call)) return;
        String address = call.getString("address", "");
        if (!BluetoothAdapter.checkBluetoothAddress(address)) {
            call.reject("Invalid Bluetooth address");
            return;
        }
        String id = call.getString("id", "");
        Connection c = new Connection(id, call.getInt("mtu", 0));
        connections.put(id, c);
        c.begin(call, call.getInt("timeoutMs", 12000));
        BluetoothDevice device = adapter().getRemoteDevice(address);
        c.gatt = device.connectGatt(getContext(), false, c, BluetoothDevice.TRANSPORT_LE);
    }

    @PluginMethod
    public void subscribe(PluginCall call) {
        Connection c = connection(call);
        if (c != null) c.subscribe(call);
    }

    @PluginMethod
    public void write(PluginCall call) {
        Connection c = connection(call);
        if (c != null) c.write(call);
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        Connection c = connections.remove(call.getString("id", ""));
        if (c != null) c.close();
        call.resolve();
    }

    private Connection connection(PluginCall call) {
        Connection c = connections.get(call.getString("id", ""));
        if (c == null) call.reject("Bluetooth disconnected");
        return c;
    }

    private final class Connection extends BluetoothGattCallback {

        private final String id;
        private final int mtu;
        private volatile BluetoothGatt gatt;
        private boolean established;
        private PluginCall pending;
        private final Runnable timeout = () -> drop("Bluetooth operation timed out");

        Connection(String id, int mtu) {
            this.id = id;
            this.mtu = mtu;
        }

        synchronized void begin(PluginCall call, int timeoutMs) {
            pending = call;
            handler.postDelayed(timeout, timeoutMs);
        }

        private synchronized PluginCall take() {
            handler.removeCallbacks(timeout);
            PluginCall call = pending;
            pending = null;
            return call;
        }

        private void finish(int status) {
            PluginCall call = take();
            if (call == null) return;
            if (status == BluetoothGatt.GATT_SUCCESS) call.resolve();
            else call.reject("Bluetooth operation failed (status " + status + ")");
        }

        /** The link is gone or unusable. */
        private void drop(String reason) {
            boolean known = connections.remove(id, this);
            PluginCall call = take();
            close();
            if (call != null) call.reject(reason);
            if (known && established) notifyListeners("disconnected", new JSObject().put("id", id));
        }

        void close() {
            handler.removeCallbacks(timeout);
            BluetoothGatt g = gatt;
            if (g == null) return;
            g.disconnect();
            g.close();
        }

        private BluetoothGattCharacteristic find(String uuid) {
            for (BluetoothGattService s : gatt.getServices()) {
                BluetoothGattCharacteristic c = s.getCharacteristic(UUID.fromString(uuid));
                if (c != null) return c;
            }
            return null;
        }

        @SuppressWarnings("deprecation") // the replacements need Android 13
        void subscribe(PluginCall call) {
            BluetoothGattCharacteristic c = find(call.getString("characteristic", ""));
            BluetoothGattDescriptor cccd = c == null ? null : c.getDescriptor(CCCD);
            if (cccd == null) {
                call.reject("Not a Unitree Bluetooth device");
                return;
            }
            begin(call, OPERATION_TIMEOUT_MS);
            gatt.setCharacteristicNotification(c, true);
            cccd.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
            if (!gatt.writeDescriptor(cccd)) finish(BluetoothGatt.GATT_FAILURE);
        }

        @SuppressWarnings("deprecation")
        void write(PluginCall call) {
            BluetoothGattCharacteristic c = find(call.getString("characteristic", ""));
            if (c == null) {
                call.reject("Not a Unitree Bluetooth device");
                return;
            }
            begin(call, OPERATION_TIMEOUT_MS);
            c.setWriteType(call.getBoolean("withResponse", true)
                ? BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                : BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE);
            c.setValue(Base64.decode(call.getString("data", ""), Base64.DEFAULT));
            if (!gatt.writeCharacteristic(c)) finish(BluetoothGatt.GATT_FAILURE);
        }

        @Override
        public void onConnectionStateChange(BluetoothGatt g, int status, int state) {
            gatt = g;
            if (state != BluetoothProfile.STATE_CONNECTED || status != BluetoothGatt.GATT_SUCCESS) {
                drop("Bluetooth connection failed (status " + status + ")");
            } else if (mtu == 0 || !g.requestMtu(mtu)) {
                g.discoverServices();
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt g, int size, int status) {
            // The robot may also change it later.
            if (!established) g.discoverServices();
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt g, int status) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                drop("Bluetooth service discovery failed (status " + status + ")");
                return;
            }
            JSArray uuids = new JSArray();
            for (BluetoothGattService s : g.getServices()) {
                for (BluetoothGattCharacteristic c : s.getCharacteristics()) uuids.put(c.getUuid().toString());
            }
            established = true;
            PluginCall call = take();
            if (call != null) call.resolve(new JSObject().put("characteristics", uuids));
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int status) {
            finish(status);
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) {
            finish(status);
        }

        /** Up to Android 12. */
        @Override
        @SuppressWarnings("deprecation")
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c) {
            onCharacteristicChanged(g, c, c.getValue());
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] value) {
            notifyListeners("notify", new JSObject().put("id", id).put("data", Base64.encodeToString(value, Base64.NO_WRAP)));
        }
    }
}
