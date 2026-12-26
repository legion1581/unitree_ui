/** In-app version of server/ble_server.py: same routes and the same push events. */

import type { BleEventChannel, BleEventHandlers } from '../types';
import { nativeBle } from './link';
import { RemoteSession } from './remote';
import { RobotSession, type WifiConfig } from './robot';

const ROBOT_NAMES = ['Go2_', 'G1_', 'B2_', 'H1_', 'X1_'];
const REMOTE_NAME = 'Unitree';
const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const FFE0_SERVICE = '0000ffe0-0000-1000-8000-00805f9b34fb';

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

let robot: RobotSession | null = null;
let remote: RemoteSession | null = null;
const remoteNames = new Map<string, string>();

// ── Events ──

const channels = new Map<BleEventHandlers, Set<string>>();

function push(topic: string, data: unknown): void {
  for (const [handlers, topics] of channels) {
    if (topics.has(topic)) handlers.onMessage(JSON.stringify({ type: topic, data }));
  }
}

function status(): { robot: object; remote: object } {
  return {
    robot: { connected: !!robot?.connected, address: robot?.address ?? '', protocol: robot?.protocol ?? 'unknown' },
    remote: { connected: !!remote?.connected, address: remote?.address ?? '', name: remote?.name ?? '' },
  };
}

// A remote that is switched off sends no disconnect for a while.
let remoteWatch: ReturnType<typeof setInterval> | undefined;

function changed(): void {
  if (robot && !robot.connected) { void robot.close(); robot = null; }
  if (remote && !remote.connected) { void remote.close(); remote = null; }
  clearInterval(remoteWatch);
  if (remote) remoteWatch = setInterval(() => { if (!remote?.connected) changed(); }, 500);
  push('status', status());
}

/** Android has a single adapter and hides its address. */
async function adapters(): Promise<object> {
  const { supported, enabled } = await nativeBle.state();
  return { adapters: supported ? [{ name: 'Built-in', address: '', up: enabled, type: '' }] : [], current: 'Built-in' };
}

export function openEvents(handlers: BleEventHandlers): BleEventChannel {
  const topics = new Set<string>();
  channels.set(handlers, topics);
  setTimeout(() => handlers.onOpen());
  return {
    send(raw) {
      const { type, topic } = JSON.parse(raw) as { type: string; topic: string };
      if (type === 'unsubscribe') { topics.delete(topic); return; }
      topics.add(topic);
      const first = (data: unknown): void => handlers.onMessage(JSON.stringify({ type: topic, data }));
      if (topic === 'status') first(status());
      else if (topic === 'adapters') void adapters().then(first);
      else if (remote?.state) first(remote.state);
    },
  };
}

// ── Routes ──

/** The robot's replies carry no request id, so only one exchange runs at a time. */
let exchange: Promise<unknown> = Promise.resolve();

function withRobot<T>(use: (r: RobotSession) => Promise<T>): Promise<T> {
  const run = exchange.then(() => {
    if (!robot?.connected) throw new HttpError(400, 'Not connected');
    return use(robot);
  });
  exchange = run.catch(() => { /* the caller sees it */ });
  return run;
}

function parseKey(hex: string): Uint8Array {
  const h = hex.trim();
  if (!/^([0-9a-f]{32}|[0-9a-f]{48}|[0-9a-f]{64})$/i.test(h)) throw new HttpError(400, 'Invalid AES key (expected 32/48/64 hex chars)');
  return Uint8Array.from(h.match(/../g)!, (b) => parseInt(b, 16));
}

type Route = (query: URLSearchParams, body: unknown) => Promise<unknown>;

const routes: Record<string, Route> = {
  'GET /adapters': adapters,
  'POST /adapter': async () => ({ current: 'Built-in' }),
  'GET /status': async () => status().robot,
  'GET /remote/status': async () => status().remote,

  'GET /scan': async (q) => {
    const { devices } = await nativeBle.scan({ timeoutMs: Number(q.get('timeout') ?? 10) * 1000 });
    void adapters().then((a) => push('adapters', a)); // the scan may have switched Bluetooth on
    const robots = devices.filter((d) => ROBOT_NAMES.some((p) => d.name.startsWith(p)));
    const remotes = devices.filter((d) => d.name.startsWith(REMOTE_NAME));
    for (const r of remotes) remoteNames.set(r.address, r.name);
    return {
      robots: robots.map(({ name, address, rssi, services }) => ({
        name, address, rssi,
        protocol: services.includes(NUS_SERVICE) ? 'nus' : services.includes(FFE0_SERVICE) ? 'ffe0' : 'unknown',
      })),
      remotes: remotes.map(({ name, address, rssi }) => ({ name, address, rssi })),
    };
  },

  'POST /connect': async (q) => {
    await robot?.close();
    robot = null;
    robot = await RobotSession.open(q.get('address') ?? '', changed);
    changed();
    return { connected: true, protocol: robot?.protocol, address: robot?.address };
  },
  'POST /disconnect': async () => {
    await robot?.close();
    changed();
    return { connected: false };
  },
  'GET /info': () => withRobot((r) => r.info()),
  'POST /v3/aes-key': (q) => withRobot(async (r) => {
    const key = parseKey(q.get('key') ?? '');
    return { ok: true, armed: await r.setAesKey(key), key_bytes: key.length };
  }),
  'GET /v3/gcm-key': () => withRobot(async (r) => {
    const key = await r.gcmKey();
    return { key, supported: key !== null };
  }),
  'GET /v3/version': () => withRobot(async (r) => {
    const version = await r.version();
    return { version, supported: version !== null };
  }),
  'POST /wifi': (_q, body) => withRobot((r) => r.setWifi(body as WifiConfig)),

  'POST /remote/connect': async (q) => {
    const address = q.get('address') ?? '';
    await remote?.close();
    remote = null;
    remote = await RemoteSession.open(address, remoteNames.get(address) ?? '', (s) => push('remote_state', s), changed);
    changed();
    return { connected: true, address, name: remote?.name };
  },
  'POST /remote/disconnect': async () => {
    await remote?.close();
    changed();
    return { connected: false };
  },
};

export async function handle(path: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(path, 'http://ble');
  const route = routes[`${init.method ?? 'GET'} ${url.pathname}`];
  const answer = (async (): Promise<Response> => {
    if (!route) return Response.json({ detail: 'Not Found' }, { status: 404 });
    try {
      return Response.json(await route(url.searchParams, typeof init.body === 'string' ? JSON.parse(init.body) : undefined));
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      return Response.json({ detail }, { status: e instanceof HttpError ? e.status : 500 });
    }
  })();
  const signal = init.signal;
  if (!signal) return answer;
  return Promise.race([answer, new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  })]);
}
