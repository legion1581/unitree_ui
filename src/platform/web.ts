/**
 * Browser implementation: every call goes to a same-origin route of the Vite
 * dev server (`src/proxy-plugin.ts`), which does the part a page can't.
 */

import type { DiscoveredRobot, Platform } from './types';

export const webPlatform: Platform = {
  hasBle: true,

  robotHttp(host, path, init = {}) {
    return fetch(`/robot-api${path}`, {
      ...init,
      headers: { 'X-Robot-Host': host, ...init.headers },
    });
  },

  cloudHttp(path, { region, service, headers, ...init } = {}) {
    // The proxy consumes both X-Unitree-* headers and strips them before
    // forwarding upstream.
    return fetch(`/unitree-api/${path}`, {
      ...init,
      headers: {
        ...headers,
        ...(region ? { 'X-Unitree-Region': region } : {}),
        ...(service ? { 'X-Unitree-Host': service } : {}),
      },
    });
  },

  async scanRobots(family, timeoutMs, sn) {
    const params = new URLSearchParams({ family, timeout: String(timeoutMs) });
    if (sn) params.set('sn', sn);
    const resp = await fetch(`/scan?${params.toString()}`, {
      signal: AbortSignal.timeout(timeoutMs + 2000),
    });
    if (!resp.ok) throw new Error(`Scanner returned ${resp.status}`);
    return ((await resp.json()) as { robots: DiscoveredRobot[] }).robots;
  },

  async saveFile(name, content) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(content);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoking at once can cancel a large download.
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  },

  async prepareRemote() { /* the browser needs nothing */ },

  bleHttp(path, init) {
    return fetch(`/ble-api${path}`, init);
  },

  openBleEvents({ onOpen, onMessage, onClose }) {
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${location.host}/ble-api/ws`);
    ws.onopen = onOpen;
    ws.onmessage = (ev) => onMessage(ev.data as string);
    ws.onclose = onClose;   // also fires after an error
    return { send: (raw) => ws.send(raw) };
  },
};
