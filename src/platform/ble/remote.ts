/** BLE session with the Unitree remote control. Port of RemoteSession in server/ble_server.py. */

import { BleLink } from './link';
import { text } from './frames';

const WRITE = '0000ffe2-0000-1000-8000-00805f9b34fb';
const NOTIFY = '0000ffe1-0000-1000-8000-00805f9b34fb';
/** The remote sends about 20 packets a second; silence means it is off or out of range. */
const STALE_MS = 2000;

const BUTTONS = [
  'R1', 'L1', 'Start', 'Select', 'R2', 'L2', 'F1', 'F2',
  'A', 'B', 'X', 'Y', 'Up', 'Right', 'Down', 'Left',
];

export interface RemoteState {
  lx: number; ly: number; rx: number; ry: number;
  buttons: Record<string, boolean>;
  battery: number;
  rssi: number;
}

export function parseRemoteState(raw: Uint8Array): RemoteState | null {
  if (raw.length < 20) return null;
  const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const axis = (at: number): number => Math.round(v.getFloat32(at, true) * 100) / 100;
  const pressed = v.getUint16(16, true);
  return {
    lx: axis(0), rx: axis(4), ry: axis(8), ly: axis(12),
    buttons: Object.fromEntries(BUTTONS.map((name, bit) => [name, ((pressed >> bit) & 1) === 1])),
    battery: raw[18],
    rssi: v.getInt8(19),
  };
}

export class RemoteSession {
  state: RemoteState | null = null;
  private lastPacket = Date.now();
  private open = true;

  private constructor(private link: BleLink, readonly name: string) {}

  static async open(address: string, name: string, onState: (s: RemoteState) => void, onChange: () => void): Promise<RemoteSession> {
    const link = await BleLink.open(address, { attempts: 3 });
    const session = new RemoteSession(link, name);
    link.onDisconnect = () => { session.open = false; onChange(); };
    link.onNotify = (raw) => {
      const state = parseRemoteState(raw);
      if (!state) return;
      session.lastPacket = Date.now();
      session.state = state;
      onState(state);
    };
    try {
      // "YS+2" as hex digits
      await link.write(WRITE, text.encode('59532b32'), false);
      await link.subscribe(NOTIFY);
    } catch (e) {
      await link.close();
      throw e;
    }
    session.lastPacket = Date.now();
    return session;
  }

  get address(): string { return this.link.address; }
  get connected(): boolean { return this.open && Date.now() - this.lastPacket < STALE_MS; }

  async close(): Promise<void> {
    this.open = false;
    await this.link.close();
  }
}
