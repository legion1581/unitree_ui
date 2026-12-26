package com.robolegion.unitreeui;

import java.io.IOException;
import java.net.DatagramPacket;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Sends a query to multicast groups on every network interface and collects the
 * replies, which arrive on the same groups at another port. The protocol itself
 * is in src/platform/discovery.ts. No Android dependencies, so it runs on a PC.
 */
final class MulticastQuery {

    private static final int SENDS = 3;
    private static final int SEND_INTERVAL_MS = 200;

    private MulticastQuery() {}

    static List<String> run(List<String> groups, int queryPort, int replyPort, String query, int timeoutMs) throws IOException {
        List<InetAddress> addresses = new ArrayList<>();
        for (String g : groups) addresses.add(InetAddress.getByName(g));
        byte[] payload = query.getBytes(StandardCharsets.UTF_8);
        Set<String> replies = new LinkedHashSet<>();

        try (MulticastSocket receiver = new MulticastSocket(null); MulticastSocket sender = new MulticastSocket(0)) {
            receiver.setReuseAddress(true);
            receiver.bind(new InetSocketAddress(replyPort));

            // The OS default interface is often not the one the robot is on.
            List<NetworkInterface> interfaces = multicastInterfaces();
            for (NetworkInterface nif : interfaces) {
                for (InetAddress group : addresses) {
                    try {
                        receiver.joinGroup(new InetSocketAddress(group, replyPort), nif);
                    } catch (IOException ignored) {
                        // This interface can't join; the others still can.
                    }
                }
            }

            long start = System.nanoTime();
            byte[] buffer = new byte[65535];
            int sent = 0;
            while (true) {
                long elapsed = (System.nanoTime() - start) / 1_000_000;
                if (elapsed >= timeoutMs) break;
                if (sent < SENDS && elapsed >= (long) sent * SEND_INTERVAL_MS) {
                    for (NetworkInterface nif : interfaces) sendAll(sender, nif, addresses, queryPort, payload);
                    sent++;
                }
                long next = sent < SENDS ? (long) sent * SEND_INTERVAL_MS : timeoutMs;
                receiver.setSoTimeout((int) Math.max(1, Math.min(next, timeoutMs) - elapsed));
                try {
                    DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                    receiver.receive(packet);
                    replies.add(new String(packet.getData(), 0, packet.getLength(), StandardCharsets.UTF_8));
                } catch (SocketTimeoutException ignored) {
                    // Time for the next send, or the end.
                }
            }
        }
        return new ArrayList<>(replies);
    }

    private static void sendAll(MulticastSocket sender, NetworkInterface nif, List<InetAddress> groups, int port, byte[] payload) {
        try {
            sender.setNetworkInterface(nif);
            for (InetAddress group : groups) sender.send(new DatagramPacket(payload, payload.length, group, port));
        } catch (IOException ignored) {
            // Interface went away or has no route.
        }
    }

    private static List<NetworkInterface> multicastInterfaces() throws IOException {
        List<NetworkInterface> out = new ArrayList<>();
        for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            if (!nif.isUp() || nif.isLoopback() || !nif.supportsMulticast()) continue;
            for (InetAddress a : Collections.list(nif.getInetAddresses())) {
                if (a.getAddress().length == 4) {
                    out.add(nif);
                    break;
                }
            }
        }
        return out;
    }
}
