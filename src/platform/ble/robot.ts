/**
 * BLE session with a robot: serial number, AP MAC, keys and Wi-Fi setup.
 * Port of BLESession in server/ble_server.py.
 */

import { BleLink } from './link';
import { Op, V3_MAGIC, frameData, gcm, isV3, legacy, text, v3Request } from './frames';

const FFE0 = { write: '0000ffe2-0000-1000-8000-00805f9b34fb', notify: '0000ffe1-0000-1000-8000-00805f9b34fb' };
const NUS = { write: '6e400002-b5a3-f393-e0a9-e50e24dcca9e', notify: '6e400003-b5a3-f393-e0a9-e50e24dcca9e' };
/** Same as the Unitree app; V3 frames don't fit the default of 23. */
const MTU = 104;
const CHUNK = 14;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface WifiConfig {
  ssid: string;
  password: string;
  ap_mode?: boolean;
  country?: string;
}

export interface WifiResult {
  success: boolean;
  details: Record<string, boolean>;
  error: string | null;
  /** Shown instead of a plain success. */
  note?: string;
}

/** Station mode result codes. Also in server/ble_server.py. */
const JOIN_ERRORS: Record<number, string> = {
  0x03: 'The network refused the robot. Check the password and try again',
  0x04: "The robot can't find this network. Check the name and the distance to the router",
};

export class RobotSession {
  readonly protocol: 'nus' | 'ffe0';
  connected = true;

  private uuids: typeof NUS;
  private waiters = new Set<() => void>();
  /** Last reply other than a serial number. */
  private reply: Uint8Array | null = null;
  private aesKey: Uint8Array | null = null;
  /** The robot forgets the unlock after a plain F1/F2 query. */
  private unlocked = false;
  private v3Version: number | null = null;
  private v3Chunks = new Map<number, Map<number, Uint8Array>>();
  private v3Results = new Map<number, string>();
  private snChunks = new Map<number, Uint8Array>();
  /** Serial number per source, so the page can compare them. */
  private sn = { f1: '', gcm: null as string | null, legacy: null as string | null };

  private constructor(private link: BleLink, onChange: () => void) {
    this.protocol = link.characteristics.includes(NUS.write) ? 'nus' : 'ffe0';
    this.uuids = this.protocol === 'nus' ? NUS : FFE0;
    link.onNotify = (raw) => this.onNotify(raw);
    link.onDisconnect = () => { this.connected = false; onChange(); };
  }

  static async open(address: string, onChange: () => void): Promise<RobotSession> {
    const link = await BleLink.open(address, { mtu: MTU, attempts: 3 });
    try {
      const session = new RobotSession(link, onChange);
      await link.subscribe(session.uuids.notify);
      if (!await session.handshake()) throw new Error('Handshake failed');
      return session;
    } catch (e) {
      await link.close();
      throw e;
    }
  }

  get address(): string { return this.link.address; }

  async close(): Promise<void> {
    this.connected = false;
    await this.link.close();
  }

  // ── Receiving ──

  private onNotify(raw: Uint8Array): void {
    if (isV3(raw)) {
      this.onV3(raw);
    } else {
      const sealed = this.aesKey && this.v3Version !== null ? gcm.open(raw, this.aesKey) : null;
      this.onFrame(sealed ?? legacy.open(raw), sealed !== null);
    }
    for (const wake of this.waiters) wake();
  }

  private onFrame(frame: Uint8Array, sealed: boolean): void {
    if (frame.length < 4 || (frame[0] !== 0x51 && frame[0] !== 0x52)) return;
    const op = frame[2];

    // The robot sends its time and answers nothing else until it gets time + 1 back.
    if (op === Op.GET_TIME_3 && this.aesKey) {
      const data = frameData(frame);
      if (data.length < 8) return;
      const time = new DataView(new ArrayBuffer(8));
      data.subarray(0, 8).forEach((b, i) => time.setUint8(i, b));
      time.setBigUint64(0, time.getBigUint64(0) + 1n);
      void this.send(gcm.command(this.aesKey, Op.CHECK_3, new Uint8Array(time.buffer))).catch(() => { /* handshake times out */ });
      return;
    }

    if (op === Op.GET_SN && frame.length >= 6) {
      if (sealed) {
        this.sn.gcm = text.decode(frameData(frame)).trim();
        return;
      }
      this.snChunks.set(frame[3], frame.slice(5, frame[1] - 1));
      if (this.snChunks.size >= frame[4]) {
        this.sn.legacy = text.decode(joinChunks(this.snChunks));
        this.snChunks.clear();
      }
      return;
    }

    this.reply = frame;
  }

  /** Checksums aren't checked: notifications can carry padding after the frame. The app doesn't either. */
  private onV3(raw: Uint8Array): void {
    const at = V3_MAGIC.length;
    const op = raw[at];
    if (op === Op.V3_VERSION) {
      // [magic][0xF1][version][flag][4 reserved][serial length][serial]
      this.v3Version = raw[at + 1];
      this.v3Results.set(op, String(raw[at + 1]));
      if (raw.length > 13 && raw[12] >= 1 && raw[12] <= 64) this.sn.f1 = text.decode(raw.subarray(13, 13 + raw[12]));
      return;
    }
    if (raw.length < at + 4) return;
    // [magic][op][index][total][data][checksum]
    const chunks = this.v3Chunks.get(op) ?? new Map<number, Uint8Array>();
    this.v3Chunks.set(op, chunks);
    chunks.set(raw[at + 1], raw.slice(at + 3, -1));
    if (chunks.size >= raw[at + 2]) {
      this.v3Results.set(op, text.decode(joinChunks(chunks)).trim());
      this.v3Chunks.delete(op);
    }
  }

  // ── Sending ──

  private send(packet: Uint8Array): Promise<void> {
    return this.link.write(this.uuids.write, packet);
  }

  private async until(done: () => boolean, timeoutMs: number): Promise<boolean> {
    if (done()) return true;
    return new Promise((resolve) => {
      const finish = (ok: boolean): void => { this.waiters.delete(check); clearTimeout(timer); resolve(ok); };
      const check = (): void => { if (done()) finish(true); };
      const timer = setTimeout(() => finish(done()), timeoutMs);
      this.waiters.add(check);
    });
  }

  /** Sends and waits for the reply to `op`. */
  private async request(packet: Uint8Array, op: number, timeoutMs = 5000, altOp = op): Promise<Uint8Array | null> {
    this.reply = null;
    await this.send(packet);
    const answered = (): boolean => this.reply?.[2] === op || this.reply?.[2] === altOp;
    return await this.until(answered, timeoutMs) ? this.reply : null;
  }

  private async accepted(packet: Uint8Array, op: number, timeoutMs?: number): Promise<boolean> {
    return (await this.request(packet, op, timeoutMs))?.[3] === 0x01;
  }

  /** Newer firmware (V3) answers the old handshake with its version frame. */
  private async handshake(): Promise<boolean> {
    const answered = (): boolean => this.v3Version !== null || this.reply?.[2] === Op.HANDSHAKE;
    await this.send(legacy.chunk(Op.HANDSHAKE, text.encode('unitree')));
    if (await this.until(answered, 5000)) return true;
    await this.send(v3Request(Op.V3_VERSION));
    return this.until(answered, 2000);
  }

  private async v3Query(op: number): Promise<string | null> {
    this.v3Results.delete(op);
    this.v3Chunks.delete(op);
    await this.send(v3Request(op));
    this.unlocked = false;
    await this.until(() => this.v3Results.has(op), 3000);
    return this.v3Results.get(op) ?? null;
  }

  gcmKey(): Promise<string | null> { return this.v3Query(Op.V3_GCM_KEY); }
  version(): Promise<string | null> { return this.v3Query(Op.V3_VERSION); }

  /** Installs the robot's key and unlocks the encrypted commands. False: the robot didn't confirm. */
  async setAesKey(key: Uint8Array): Promise<boolean> {
    this.aesKey = key;
    this.sn.gcm = null;
    return this.unlock();
  }

  /** Unlocks again if a plain query has cancelled it. */
  private async ensureUnlocked(): Promise<boolean> {
    return this.unlocked || (this.aesKey !== null && this.unlock());
  }

  private async unlock(): Promise<boolean> {
    const key = this.aesKey!;
    this.unlocked = false;
    if (!await this.until(() => this.v3Version !== null, 5000)) return false;
    // The time reply is answered in onFrame; what comes back here is the confirmation.
    this.reply = null;
    await this.send(gcm.command(key, Op.GET_TIME_3));
    await this.until(() => this.reply?.[2] === Op.CHECK_3, 5000);
    const reply = this.reply as Uint8Array | null;
    this.unlocked = reply?.[2] === Op.CHECK_3 && reply[3] === 0x01;
    return this.unlocked;
  }

  async info(): Promise<Record<string, string | null>> {
    const serial = await this.serialNumber();
    const mac = await this.apMac();
    return {
      serial_number: serial, ap_mac: mac, protocol: this.protocol, address: this.address,
      f1_sn_partial: this.sn.f1, sn_gcm: this.sn.gcm, sn_v1v2: this.sn.legacy,
    };
  }

  private async serialNumber(): Promise<string | null> {
    if (this.v3Version === null) {
      this.sn.legacy = null;
      this.snChunks.clear();
      await this.send(legacy.command(Op.GET_SN));
      await this.until(() => this.sn.legacy !== null, 5000);
      return this.sn.legacy;
    }
    if (this.aesKey && await this.ensureUnlocked()) {
      this.sn.gcm = null;
      await this.send(gcm.command(this.aesKey, Op.GET_SN));
      if (await this.until(() => this.sn.gcm !== null, 5000)) return this.sn.gcm;
    }
    return this.sn.f1 || null;
  }

  private async apMac(): Promise<string | null> {
    if (this.v3Version !== null && !(this.aesKey && await this.ensureUnlocked())) return null;
    const packet = this.v3Version !== null ? gcm.command(this.aesKey!, Op.GET_AP_MAC) : legacy.command(Op.GET_AP_MAC);
    // Older firmware answers with the second op.
    const reply = await this.request(packet, Op.GET_AP_MAC, 5000, Op.GET_AP_MAC_2);
    const mac = reply ? frameData(reply) : null;
    if (mac?.length !== 6) return null;
    return [...mac].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  }

  setWifi(config: WifiConfig): Promise<WifiResult> {
    return this.v3Version !== null ? this.setWifiV3(config) : this.setWifiLegacy(config);
  }

  private async setWifiLegacy({ ssid, password, ap_mode, country = 'US' }: WifiConfig): Promise<WifiResult> {
    const details: Record<string, boolean> = {};
    details.mode = await this.accepted(legacy.command(Op.WIFI_TYPE, [ap_mode ? 1 : 2]), Op.WIFI_TYPE);
    details.ssid = await this.sendChunks(Op.WIFI_SSID, ssid, 50, 5000);
    details.password = await this.sendChunks(Op.WIFI_PWD, password, 100, 15000);
    details.country = await this.accepted(legacy.command(Op.COUNTRY, [1, ...text.encode(country), 0]), Op.COUNTRY);
    if (!Object.values(details).every(Boolean)) return { success: false, details, error: null };

    // The result comes when the robot's script ends, up to 35 s later if it can't join.
    const op = ap_mode ? Op.AP_READY_LEGACY : Op.READY;
    await this.until(() => this.reply?.[2] === op, 45000);
    const ready = this.reply as Uint8Array | null;
    if (ready?.[2] !== op) {
      return { success: true, details, error: null, note: "Settings sent. The robot didn't report whether it worked" };
    }
    // Unlike V3, 0 means joined; for the access point 1 means started.
    details.ready = ready[3] === (ap_mode ? 0x01 : 0x00);
    const error = details.ready ? null
      : ap_mode ? 'AP failed to start' : "The robot couldn't join the network. Check the name and password";
    return { success: details.ready, details, error };
  }

  private async sendChunks(op: number, value: string, gapMs: number, timeoutMs: number): Promise<boolean> {
    const bytes = text.encode(value);
    const total = Math.ceil(bytes.length / CHUNK);
    for (let i = 1; i <= total; i++) {
      const packet = legacy.chunk(op, bytes.subarray((i - 1) * CHUNK, i * CHUNK), i, total);
      if (i === total) return this.accepted(packet, op, timeoutMs);
      await this.send(packet);
      await sleep(gapMs);
    }
    return true; // nothing to send, e.g. an open network
  }

  private async setWifiV3({ ssid, password, ap_mode, country = 'US' }: WifiConfig): Promise<WifiResult> {
    const key = this.aesKey;
    if (!key) return { success: false, details: {}, error: 'AES-128 key not set' };
    if (!await this.ensureUnlocked()) return { success: false, details: {}, error: "The robot didn't accept the AES key" };
    const details: Record<string, boolean> = {};
    const steps: Array<[string, number, Uint8Array]> = [
      ['mode', Op.WIFI_TYPE, gcm.command(key, Op.WIFI_TYPE, [ap_mode ? 1 : 2])],
      ['ssid', Op.WIFI_SSID, gcm.chunk(key, Op.WIFI_SSID, text.encode(ssid))],
      ['password', Op.WIFI_PWD, gcm.chunk(key, Op.WIFI_PWD, text.encode(password))],
      // The last byte starts the access point; without it nothing is applied.
      ['country', Op.COUNTRY, gcm.command(key, Op.COUNTRY, [...text.encode(country), ap_mode ? 2 : 1])],
    ];
    for (const [name, op, packet] of steps) {
      details[name] = await this.accepted(packet, op, 8000);
      if (!details[name]) return { success: false, details, error: null };
    }
    // The robot reports separately once it has joined the network or opened its own.
    // The reply may already be here, so `reply` isn't reset.
    await this.until(() => this.reply?.[0] === 0x51 && this.reply[2] === Op.READY, 40000);
    const ready = this.reply as Uint8Array | null;
    details.ready = ready?.[2] === Op.READY && ready[3] === 0x01;
    let error: string | null = null;
    if (ready?.[2] !== Op.READY) error = "Timed out waiting for the robot's ready signal (40 s)";
    else if (!details.ready) {
      const reason = ap_mode ? 'AP failed to start' : JOIN_ERRORS[ready[3]] ?? 'Failed to join WiFi';
      error = `${reason} (robot returned code 0x${ready[3].toString(16).padStart(2, '0')})`;
    }
    return { success: details.ready, details, error };
  }
}

function joinChunks(chunks: Map<number, Uint8Array>): Uint8Array {
  const ordered = [...chunks.keys()].sort((a, b) => a - b).map((i) => chunks.get(i)!);
  return Uint8Array.from(ordered.flatMap((c) => [...c]));
}
