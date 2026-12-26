/**
 * What the UI needs from its host that a web page can't do by itself: plain
 * HTTP to a robot, the Unitree cloud API (CORS + WAF), UDP multicast and BLE.
 * Everything else (WebRTC, WebGL, storage) is standard web API.
 */

import type { CloudService, Region, RobotFamily } from '../api/unitree-cloud';

export interface DiscoveredRobot {
  sn: string;
  ip: string;
}

export interface CloudRequestInit extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
  /** Cloud endpoint to use. Defaults to the global one. */
  region?: Region;
  /** API other than the main robot API. */
  service?: CloudService;
}

export interface RobotRequestInit extends Omit<RequestInit, 'headers'> {
  headers?: Record<string, string>;
}

export interface BleEventHandlers {
  onOpen(): void;
  /** One JSON-encoded `{ type, data }` event. */
  onMessage(raw: string): void;
  /** The channel closed or never opened. The caller decides when to reopen. */
  onClose(): void;
}

export interface BleEventChannel {
  send(raw: string): void;
}

export interface Platform {
  /**
   * HTTP request to a robot on the local network. `host` is `ip:port`, `path`
   * starts with `/`. An unreachable robot either rejects or gives a 502.
   */
  robotHttp(host: string, path: string, init?: RobotRequestInit): Promise<Response>;

  /**
   * Request to the Unitree cloud. `path` has no leading slash and may carry a
   * query string. The implementation picks the hostname from `region` and
   * `service` and presents itself as the Android app (user agent, no browser
   * headers).
   */
  cloudHttp(path: string, init?: CloudRequestInit): Promise<Response>;

  /** Multicast discovery on the family's groups. Listens for `timeoutMs`. */
  scanRobots(family: RobotFamily, timeoutMs: number, sn?: string): Promise<DiscoveredRobot[]>;

  /**
   * Saves a file for the user: the browser's downloads, or the phone's
   * gallery / Downloads folder.
   */
  saveFile(name: string, content: Blob): Promise<void>;

  /** Called before connecting to a robot through the cloud. */
  prepareRemote(): Promise<void>;

  /** False hides everything that needs `bleHttp` / `openBleEvents`. */
  readonly hasBle: boolean;

  /** Request to the BLE backend; same routes as `server/ble_server.py`. */
  bleHttp(path: string, init?: RequestInit): Promise<Response>;

  /** Push channel of the BLE backend (status, adapters, remote state). May throw. */
  openBleEvents(handlers: BleEventHandlers): BleEventChannel;
}
