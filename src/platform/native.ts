/**
 * Android implementation (Capacitor shell). The NativeNet plugin
 * (android/app/src/main/java/.../NativeNetPlugin.java) does HTTP without CORS
 * and the multicast sockets.
 *
 * Capacitor's own CapacitorHttp isn't used: it decodes error and JSON-typed
 * bodies as text, which corrupts the cloud's encrypted binary responses.
 */

import { registerPlugin } from '@capacitor/core';
import { fromBase64, toBase64 } from './base64';
import { handle, openEvents } from './ble/backend';
import { CLOUD_USER_AGENT, cloudHostname } from './cloud-host';
import { QUERY_PORT, REPLY_PORT, discoveryGroups, discoveryQuery, parseDiscoveryReply } from './discovery';
import type { DiscoveredRobot, Platform } from './types';

interface NativeNetPlugin {
  /** Bodies are base64 both ways. `robot`: go over the network the robot is on. */
  request(opts: { id: string; url: string; robot: boolean; method: string; headers: Record<string, string>; body?: string }):
    Promise<{ status: number; headers: Record<string, string>; body: string }>;
  cancel(opts: { id: string }): Promise<void>;
  useInternet(): Promise<void>;
  /** Sends `query` to every group and returns the raw replies heard. */
  multicast(opts: { groups: string[]; queryPort: number; replyPort: number; query: string; timeoutMs: number }):
    Promise<{ replies: string[] }>;
}

interface NativeFilesPlugin {
  open(opts: { name: string; mime: string }): Promise<{ id: string }>;
  write(opts: { id: string; data: string }): Promise<void>;
  /** Shows the user where the file went. */
  close(opts: { id: string }): Promise<void>;
}

const net = registerPlugin<NativeNetPlugin>('NativeNet');
const files = registerPlugin<NativeFilesPlugin>('NativeFiles');

/** Decides the folder; Android appends an extension when type and name disagree. */
const MIME: Record<string, string> = {
  jpg: 'image/jpeg', png: 'image/png', webm: 'video/webm', mp4: 'video/mp4', zip: 'application/zip',
};
const SAVE_CHUNK = 768 * 1024;

let nextId = 0;

/** fetch() semantics over the plugin: same body encoding, abort and Response. */
async function nativeFetch(
  url: string, robot: boolean, init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> },
): Promise<Response> {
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
    id, url, robot, method: init.method ?? 'GET', headers: Object.fromEntries(headers), body: encoded,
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
  hasBle: true,

  robotHttp(host, path, init = {}) {
    return nativeFetch(`http://${host}${path}`, true, init);
  },

  cloudHttp(path, { region, service, headers, ...init } = {}) {
    return nativeFetch(`https://${cloudHostname(region, service)}/${path}`, false, {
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

  async saveFile(name, content) {
    const mime = MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream';
    const { id } = await files.open({ name, mime });
    for (let at = 0; at < content.size; at += SAVE_CHUNK) {
      const chunk = new Uint8Array(await content.slice(at, at + SAVE_CHUNK).arrayBuffer());
      await files.write({ id, data: toBase64(chunk) });
    }
    await files.close({ id });
  },

  prepareRemote() {
    return net.useInternet();
  },

  bleHttp: handle,
  openBleEvents: openEvents,
};
