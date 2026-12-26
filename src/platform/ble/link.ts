/** One GATT connection through the NativeBle plugin (NativeBlePlugin.java). */

import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { fromBase64, toBase64 } from '../base64';

export interface ScannedDevice {
  name: string;
  address: string;
  rssi: number;
  services: string[];
}

interface NativeBlePlugin {
  state(): Promise<{ supported: boolean; enabled: boolean }>;
  /** Asks for the permission and to switch Bluetooth on if needed. */
  scan(opts: { timeoutMs: number }): Promise<{ devices: ScannedDevice[] }>;
  connect(opts: { id: string; address: string; mtu?: number; timeoutMs: number }): Promise<{ characteristics: string[] }>;
  subscribe(opts: { id: string; characteristic: string }): Promise<void>;
  write(opts: { id: string; characteristic: string; data: string; withResponse: boolean }): Promise<void>;
  disconnect(opts: { id: string }): Promise<void>;
  addListener(event: 'notify', cb: (e: { id: string; data: string }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'disconnected', cb: (e: { id: string }) => void): Promise<PluginListenerHandle>;
}

export const nativeBle = registerPlugin<NativeBlePlugin>('NativeBle');

const links = new Map<string, BleLink>();
let listening: Promise<unknown> | null = null;
let nextId = 0;

function listen(): Promise<unknown> {
  listening ??= Promise.all([
    nativeBle.addListener('notify', (e) => links.get(e.id)?.onNotify(fromBase64(e.data))),
    nativeBle.addListener('disconnected', (e) => {
      const link = links.get(e.id);
      links.delete(e.id);
      link?.onDisconnect();
    }),
  ]);
  return listening;
}

export class BleLink {
  onNotify: (data: Uint8Array) => void = () => { /* set by the session */ };
  onDisconnect: () => void = () => { /* set by the session */ };
  /** GATT allows one operation at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(private id: string, readonly address: string, readonly characteristics: string[]) {}

  static async open(address: string, opts: { mtu?: number; attempts: number }): Promise<BleLink> {
    await listen();
    for (let attempt = 1; ; attempt++) {
      const id = String(++nextId);
      try {
        const { characteristics } = await nativeBle.connect({ id, address, mtu: opts.mtu, timeoutMs: 12000 });
        const link = new BleLink(id, address, characteristics);
        links.set(id, link);
        return link;
      } catch (e) {
        // Android often fails the first attempt (status 133) and then connects.
        if (attempt >= opts.attempts) throw e;
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op);
    this.queue = run.catch(() => { /* the caller sees it */ });
    return run;
  }

  subscribe(characteristic: string): Promise<void> {
    return this.enqueue(() => nativeBle.subscribe({ id: this.id, characteristic }));
  }

  write(characteristic: string, data: Uint8Array, withResponse = true): Promise<void> {
    return this.enqueue(() => nativeBle.write({ id: this.id, characteristic, data: toBase64(data), withResponse }));
  }

  async close(): Promise<void> {
    links.delete(this.id);
    await nativeBle.disconnect({ id: this.id }).catch(() => { /* already gone */ });
  }
}
