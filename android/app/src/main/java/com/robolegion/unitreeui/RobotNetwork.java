package com.robolegion.unitreeui;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.util.Log;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;

/**
 * A robot's own Wi-Fi has no internet, so Android keeps mobile data as the
 * default network and robot traffic never reaches the Wi-Fi. This finds the
 * network the robot is on and, if it isn't the default, moves the whole app
 * there: WebRTC in the WebView can't be routed any other way. Cloud requests
 * keep using the default network.
 */
final class RobotNetwork {

    private final ConnectivityManager cm;
    private Network bound;

    RobotNetwork(Context context) {
        cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
        NetworkRequest any = new NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build();
        cm.registerNetworkCallback(any, callback);
    }

    private final ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onLost(Network network) {
            synchronized (RobotNetwork.this) {
                if (network.equals(bound)) bind(null);
            }
        }
    };

    void close() {
        cm.unregisterNetworkCallback(callback);
        release();
    }

    /** For a robot address on the local network. */
    synchronized HttpURLConnection openRobot(URL url) throws IOException {
        Network network = networkOf(InetAddress.getByName(url.getHost()));
        bind(network == null || network.equals(cm.getActiveNetwork()) ? null : network);
        return (HttpURLConnection) (network == null ? url.openConnection() : network.openConnection(url));
    }

    HttpURLConnection openInternet(URL url) throws IOException {
        Network network = cm.getActiveNetwork();
        return (HttpURLConnection) (network == null ? url.openConnection() : network.openConnection(url));
    }

    /** Back to the default network, for a connection through the cloud. */
    synchronized void release() {
        bind(null);
    }

    private void bind(Network network) {
        if (network == null ? bound == null : network.equals(bound)) return;
        Log.i("RobotNetwork", network == null ? "using the default network" : "using the robot's network " + network);
        cm.bindProcessToNetwork(network);
        bound = network;
    }

    @SuppressWarnings("deprecation") // getAllNetworks: the callback API can't answer at once
    private Network networkOf(InetAddress robot) {
        for (Network n : cm.getAllNetworks()) {
            LinkProperties link = cm.getLinkProperties(n);
            NetworkCapabilities caps = cm.getNetworkCapabilities(n);
            if (link == null || caps == null || caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) continue;
            for (LinkAddress a : link.getLinkAddresses()) {
                if (sameSubnet(a.getAddress().getAddress(), robot.getAddress(), a.getPrefixLength())) return n;
            }
        }
        return null;
    }

    static boolean sameSubnet(byte[] a, byte[] b, int prefix) {
        if (a.length != b.length) return false;
        for (int bit = 0; bit < prefix; bit++) {
            int mask = 0x80 >> (bit % 8);
            if ((a[bit / 8] & mask) != (b[bit / 8] & mask)) return false;
        }
        return true;
    }
}
