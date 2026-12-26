/**
 * Android implementation (Capacitor shell). The NativeNet plugin
 * (android/app/src/main/java/.../NativeNetPlugin.java) does HTTP without CORS
 * and the multicast sockets.
 *
 * Capacitor's own CapacitorHttp isn't used: it decodes error and JSON-typed
 * bodies as text, which corrupts the cloud's encrypted binary responses.
 */

import { registerPlugin } from '@capacitor/core';
import { CLOUD_USER_AGENT, cloudHostname } from './cloud-host';
import { QUERY_PORT, REPLY_PORT, discoveryGroups, discoveryQuery, parseDiscoveryReply } from './discovery';
import type { DiscoveredRobot, Platform } from './types';

interface NativeNetPlugin {
  /** Bodies are base64 both ways. */
  request(opts: { id: string; url: string; method: string; headers: Record<string, string>; body?: string }):
    Promise<{ status: number; headers: Record<string, string>; body: string }>;
  cancel(opts: { id: string }): Promise<void>;
  /** Sends `query` to every group and returns the raw replies heard. */
  multicast(opts: { groups: string[]; queryPort: number; replyPort: number; query: string; timeoutMs: number }):
    Promise<{ replies: string[] }>;
}

const net = registerPlugin<NativeNetPlugin>('NativeNet');

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

let nextId = 0;

/** fetch() semantics over the plugin: same body encoding, abort and Response. */
async function nativeFetch(url: string, init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> }): Promise<Response> {
  const { signal, body } = init;
  signal?.throwIfAborted();

  const headers = new Headers(init.headers);
  let encoded: string | undefined;
  if (body != null) {
    // Let the browser serialize it (form fields, multipart boundary, ...).
    const asResponse = new Response(body);
    const type = asResponse.headers.get('content-type');
    if (type && !headers.has('content-type')) headers.set('content-type', type);
    encoded = toBase64(new Uint8Array(await asResponse.arrayBuffer()));
  }

  const id = String(++nextId);
  const request = net.request({
    id, url, method: init.method ?? 'GET', headers: Object.fromEntries(headers), body: encoded,
  }).then((r) => {
    const empty = r.status === 204 || r.status === 205 || r.status === 304;
    return new Response(empty ? null : fromBase64(r.body), { status: r.status, headers: r.headers });
  });
  if (!signal) return request;

  return new Promise<Response>((resolve, reject) => {
    const onAbort = (): void => { reject(signal.reason); void net.cancel({ id }); };
    signal.addEventListener('abort', onAbort, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export const nativePlatform: Platform = {
  hasBle: false,

  robotHttp(host, path, init = {}) {
    return nativeFetch(`http://${host}${path}`, init);
  },

  cloudHttp(path, { region, service, headers, ...init } = {}) {
    return nativeFetch(`https://${cloudHostname(region, service)}/${path}`, {
      ...init,
      // Identity: some endpoints return compressed bytes without saying so.
      headers: { ...headers, 'User-Agent': CLOUD_USER_AGENT, 'Accept-Encoding': 'identity' },
    });
  },

  async scanRobots(family, timeoutMs, sn) {
    const { replies } = await net.multicast({
      groups: discoveryGroups(family), queryPort: QUERY_PORT, replyPort: REPLY_PORT,
      query: discoveryQuery(sn), timeoutMs,
    });
    const found = new Map<string, DiscoveredRobot>();
    for (const raw of replies) {
      const robot = parseDiscoveryReply(raw, family, sn);
      if (robot && !found.has(robot.sn)) found.set(robot.sn, robot);
    }
    return [...found.values()];
  },

  // The BLE protocol still lives in server/ble_server.py; `hasBle` hides its UI.
  bleHttp() {
    return Promise.reject(new Error('Bluetooth is not available in the Android app yet'));
  },
  openBleEvents() {
    return { send: () => { /* never opens */ } };
  },
};
