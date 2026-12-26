/**
 * G1 SLAM — map building, relocalization and point navigation over the G1's
 * own unitree_slam service (Livox Mid-360 in the head). A port of the
 * Explorer app's /newSlam web page (G1 EDU, firmware >= 1.4.2):
 *
 *  - entry: robot_state 1001 switches lidar_driver and unitree_slam on (the
 *    app's openSlamServer); exit switches them off (closeSlamServer).
 *  - requests: rt/api/slam_operate/request, parameter = JSON {"data": …}
 *    (or "" when there is no data). Replies carry a JSON string
 *    {succeed, info?, data?}.
 *  - topics: rt/unitree/slam_mapping/{points,odom}, rt/unitree/slam_relocation/
 *    {points,odom}, rt/slam_info, rt/slam_key_info. Point topics are binary:
 *    {xmin,ymin,zmin,…} + N × 3 × uint16 (coord = min + u16 × 1 mm).
 *  - maps live in /unitree/data/unitree_slam/<base64url(name)>_<YYYYMMDD>.pcd,
 *    currMapInfo.txt holds the selected base name.
 *
 *  - patrol: a route (numbered points at the robot's pose + edges, per-point
 *    tasks) saved as <base>.json next to the map, run with 1932
 *    multiPointCircularNavigationPlus; progress on rt/slam_key_info
 *    cycle_result. Tasks (stand / photo / video) run on this side, between
 *    1201 pause and 1202 resume, as in the app.
 *
 * Not ported: the phone ⇄ robot map sync.
 */
import { SlamScene, type ClickMode } from '../scene/slam-scene';
import { Joystick } from './joystick';
import { platform } from '../../platform';

export const G1_SLAM_TOPIC = {
  request: 'rt/api/slam_operate/request',
  mappingPoints: 'rt/unitree/slam_mapping/points',
  mappingOdom: 'rt/unitree/slam_mapping/odom',
  relocPoints: 'rt/unitree/slam_relocation/points',
  relocOdom: 'rt/unitree/slam_relocation/odom',
  info: 'rt/slam_info',
  keyInfo: 'rt/slam_key_info',
} as const;

export const G1_SLAM_SUB_TOPICS = [
  G1_SLAM_TOPIC.mappingPoints, G1_SLAM_TOPIC.mappingOdom, G1_SLAM_TOPIC.relocPoints,
  G1_SLAM_TOPIC.relocOdom, G1_SLAM_TOPIC.info, G1_SLAM_TOPIC.keyInfo,
];

export const G1_SLAM_API = {
  startMapping: 1801, endMapping: 1802, cancelMapping: 1803, initRelocation: 1804, closeRelocation: 1805,
  navigateTo: 1102, pauseNav: 1201, resumeNav: 1202, stopNav: 1203, closeAll: 1901,
  writeFile: 1910, listFiles: 1911, readFile: 1912, deleteFile: 1913, getPcd: 1931, startPatrol: 1932, isRelocated: 1936,
} as const;

const DIR = '/unitree/data/unitree_slam';
const CURR = 'currMapInfo.txt';

/** The robot's reply to a slam_operate request, after JSON.parse of data. */
export interface SlamReply { succeed: boolean; info?: string; data?: Record<string, unknown> }

export interface G1SlamCallbacks {
  /** api_id + data object (undefined → empty parameter). Resolves the parsed reply, or null on timeout/error. */
  request: (apiId: number, data: unknown, timeoutMs?: number) => Promise<SlamReply | null>;
  switchService: (name: string, on: boolean) => Promise<boolean>;
  subscribe: (topic: string) => void;
  unsubscribe: (topic: string) => void;
  /** rt/wirelesscontroller, as the app's joystick sends it during mapping. */
  joystick: (lx: number, ly: number, rx: number, ry: number) => void;
  onBack: () => void;
}

/** base64url (no padding) of UTF-8, as js-base64 encodeURL. */
export function encodeMapName(name: string): string {
  const bytes = new TextEncoder().encode(name);
  let bin = ''; bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function decodeMapName(b64: string): string {
  try {
    const s = b64.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch { return b64; }
}

/** Map file base (no extension) → display name and date. Names are <b64url>_<YYYYMMDD>;
 *  base64url can itself contain '_', so the date is the last segment. */
export function parseMapBase(base: string): { name: string; date: string } {
  const i = base.lastIndexOf('_');
  if (i <= 0) return { name: base, date: '' };
  return { name: decodeMapName(base.slice(0, i)), date: base.slice(i + 1) };
}

/** Binary point frame → Float32 xyz (metres): min + u16 × 0.001 per axis. */
export function decodeSlamPoints(d: { xmin?: number; ymin?: number; zmin?: number; data?: unknown }): Float32Array | null {
  if (!(d?.data instanceof ArrayBuffer)) return null;
  const n = Math.floor(d.data.byteLength / 6);
  const u = new Uint16Array(d.data, 0, n * 3);
  const out = new Float32Array(n * 3);
  const x0 = d.xmin ?? 0, y0 = d.ymin ?? 0, z0 = d.zmin ?? 0;
  for (let i = 0; i < n; i++) {
    out[i * 3] = x0 + u[i * 3] * 0.001;
    out[i * 3 + 1] = y0 + u[i * 3 + 1] * 0.001;
    out[i * 3 + 2] = z0 + u[i * 3 + 2] * 0.001;
  }
  return out;
}

function yawOf(q: { x: number; y: number; z: number; w: number }): number {
  return Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
}

type Mode = 'idle' | 'mapping' | 'localized' | 'navigating' | 'patrolling';

/** Patrol point task, as the app's ts enum: 1 stand N s, 2 photo, 3 video N s (0 = none). */
type TaskType = 0 | 1 | 2 | 3;
const TASK_NAMES: Record<TaskType, string> = { 0: 'No task', 1: 'Stand', 2: 'Photo', 3: 'Video' };
interface RoutePoint { name: string; x: number; y: number; yaw: number; task: TaskType; secs: number; selected: boolean }
interface PatrolRun { phase: 'approach' | 'running'; nodes: number[]; laps: number; target?: string; done: number; total: number; busy: boolean }
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out`)), ms))]);
}

/** Minimum spacing between patrol points (the app's judgePatrolDistance). */
const POINT_SPACING = 0.8;
/** Farther than this from the first point → drive there with 1102 before 1932 (as the app). */
const APPROACH_DIST = 0.3;
const EDGE_META = { gait: 0, v: 1, w: 0, h: 0, ob: [0, 0, 0, 0], obs: 0, dir: 0 };

/** Route checks before saving, as the app: ≥2 points, every point on an edge, one connected graph. */
export function validateRoute(points: Array<{ name: string }>, edges: Array<[string, string]>): string {
  if (points.length < 2) return 'Add at least two patrol points.';
  for (const p of points) if (!edges.some(([a, b]) => a === p.name || b === p.name)) return `Point ${p.name} is not connected to the route.`;
  const seen = new Set<string>([points[0].name]); const todo = [points[0].name];
  while (todo.length) {
    const n = todo.pop()!;
    for (const [a, b] of edges) {
      const o = a === n ? b : b === n ? a : null;
      if (o && !seen.has(o)) { seen.add(o); todo.push(o); }
    }
  }
  return seen.size === points.length ? '' : 'The route is split into separate parts; connect them.';
}
interface MapEntry { base: string; name: string; date: string; hasTopo: boolean }

const VOXEL = 0.05;

/** Right stick → (rx, ry) as the app's K4: yaw only outside a ±11.25° cone around
 *  vertical, ry (up/down) only inside ±45° of vertical. x right, y up, both −1…1. */
function rightStick(x: number, y: number): { rx: number; ry: number } {
  const p = Math.min(1, Math.hypot(x, y));
  if (p < 0.02) return { rx: 0, ry: 0 };
  const e = Math.atan2(x, y);              // 0 = up, +π/2 = right, ±π = down
  const t = Math.PI / 4;
  const ae = Math.abs(e);
  const rx = ae >= t / 4 && ae <= Math.PI - t / 4 ? Math.sin(e) * p : 0;
  const ry = ae <= t || ae >= Math.PI - t ? Math.cos(e) * p : 0;
  return { rx, ry };
}

export class G1SlamPage {
  readonly element: HTMLElement;
  private cb: G1SlamCallbacks;
  private scene: SlamScene;
  private joyL: Joystick | null = null;
  private joyR: Joystick | null = null;
  private joyTimer = 0;
  private joyL_ = { x: 0, y: 0 };
  private joyR_ = { x: 0, y: 0 };

  private mode: Mode = 'idle';
  private maps: MapEntry[] = [];
  private current = '';             // base name of the loaded/selected map
  private loadedMap = '';           // base name whose PCD is on screen
  private relocated = false;
  private pick: ClickMode = 'none';
  private destroyed = false;

  // accumulated mapping cloud (voxel-deduplicated)
  private voxels = new Set<string>();
  private mapPts: number[] = [];
  private lastMapDraw = 0;
  private lastLaser = 0;
  private lastTrace = 0;

  // patrol
  private route: RoutePoint[] = [];
  private edges: Array<[string, string]> = [];
  private routeDirty = false;
  private patrol: PatrolRun | null = null;
  private robotPose: { x: number; y: number; yaw: number } | null = null;
  private stream: MediaStream | null = null;
  private captureUrls: string[] = [];
  private clearArmed = 0;

  private statusEl!: HTMLElement;
  private poseEl!: HTMLElement;
  private logEl!: HTMLElement;
  private mapListEl!: HTMLElement;
  private nameInput!: HTMLInputElement;
  private btn: Record<string, HTMLButtonElement> = {};

  constructor(parent: HTMLElement, cb: G1SlamCallbacks) {
    this.cb = cb;
    injectStyles();
    this.element = document.createElement('div');
    this.element.className = 'g1slam-page';
    this.element.innerHTML = `
      <div class="page-header">
        <button class="page-back-btn g1slam-back"><img src="/sprites/nav-bar-left-icon.png" alt="Back" /></button>
        <h2>SLAM</h2>
        <span class="page-header-badge g1slam-status">starting…</span>
      </div>
      <div class="g1slam-body">
        <div class="g1slam-view">
          <canvas class="g1slam-canvas"></canvas>
          <div class="g1slam-pose"></div>
          <div class="g1slam-joy g1slam-joy-l"></div>
          <div class="g1slam-joy g1slam-joy-r"></div>
        </div>
        <div class="g1slam-side">
          <section>
            <h3>Maps</h3>
            <div class="g1slam-maps"><div class="g1slam-empty">loading…</div></div>
            <button class="g1slam-btn" data-k="refresh">Refresh</button>
          </section>
          <section>
            <h3>Build a map</h3>
            <input class="g1slam-name" maxlength="10" placeholder="Map name (≤10, a-z 0-9 _ -)" />
            <div class="g1slam-row">
              <button class="g1slam-btn primary" data-k="start">Start mapping</button>
              <button class="g1slam-btn" data-k="save">Save</button>
              <button class="g1slam-btn danger" data-k="cancel">Cancel</button>
            </div>
            <p class="g1slam-hint">Drive the robot around with the joystick while mapping.</p>
          </section>
          <section>
            <h3>Localize &amp; navigate</h3>
            <div class="g1slam-row">
              <button class="g1slam-btn" data-k="reloc">Set position</button>
              <button class="g1slam-btn primary" data-k="goal">Go to point</button>
            </div>
            <div class="g1slam-row">
              <button class="g1slam-btn" data-k="pause">Pause</button>
              <button class="g1slam-btn" data-k="resume">Resume</button>
              <button class="g1slam-btn danger" data-k="stop">Stop</button>
            </div>
            <p class="g1slam-hint g1slam-pickhint"></p>
          </section>
          <section>
            <h3>Patrol</h3>
            <div class="g1slam-route"><div class="g1slam-empty">No route for this map.</div></div>
            <div class="g1slam-row">
              <button class="g1slam-btn" data-k="addpt">Add point here</button>
              <button class="g1slam-btn" data-k="loop">Close loop</button>
            </div>
            <div class="g1slam-row">
              <button class="g1slam-btn primary" data-k="saveroute">Save route</button>
              <button class="g1slam-btn danger" data-k="clearroute">Clear route</button>
            </div>
            <div class="g1slam-row g1slam-lapsrow">
              <label class="g1slam-laps">Laps <input class="g1slam-lapsin" type="number" min="1" max="99" value="1" /></label>
              <button class="g1slam-btn primary" data-k="patrol">Start patrol</button>
            </div>
            <p class="g1slam-hint g1slam-progress"></p>
            <div class="g1slam-captures"></div>
          </section>
          <section class="g1slam-logsec">
            <h3>Activity</h3>
            <div class="g1slam-log"></div>
          </section>
        </div>
      </div>`;
    parent.appendChild(this.element);
    this.statusEl = this.element.querySelector('.g1slam-status')!;
    this.poseEl = this.element.querySelector('.g1slam-pose')!;
    this.logEl = this.element.querySelector('.g1slam-log')!;
    this.mapListEl = this.element.querySelector('.g1slam-maps')!;
    this.nameInput = this.element.querySelector('.g1slam-name')!;
    this.element.querySelectorAll<HTMLButtonElement>('.g1slam-btn').forEach((b) => { this.btn[b.dataset.k!] = b; });
    this.element.querySelector('.g1slam-back')!.addEventListener('click', () => void this.exit());

    this.scene = new SlamScene(this.element.querySelector('.g1slam-canvas') as HTMLCanvasElement,
      { robot: 'g1', chargeStation: false, cloudZ: 1.2 });
    this.scene.onPoseSet = (mode, x, y, yaw) => void this.onPose(mode, x, y, yaw);

    // Two sticks, as the Explorer SLAM page: left = move (lx sideways, ly forward),
    // right = turn (rx yaw rate, ry up/down). Streamed together every 50 ms (the app's cadence).
    const released = () => { if (!this.joyActive()) this.stopBurst(); };
    this.joyL = new Joystick(this.element.querySelector('.g1slam-joy-l') as HTMLElement,
      (o) => { this.joyL_ = o; }, () => { this.joyL_ = { x: 0, y: 0 }; released(); });
    this.joyR = new Joystick(this.element.querySelector('.g1slam-joy-r') as HTMLElement,
      (o) => { this.joyR_ = o; }, () => { this.joyR_ = { x: 0, y: 0 }; released(); });
    this.joyTimer = window.setInterval(() => {
      if (!this.joyActive()) return;
      const { rx, ry } = rightStick(this.joyR_.x, this.joyR_.y);
      this.cb.joystick(this.joyL_.x, this.joyL_.y, rx, ry);
    }, 50);

    this.btn.refresh.onclick = () => void this.refreshMaps();
    this.btn.start.onclick = () => void this.startMapping();
    this.btn.save.onclick = () => void this.saveMapping();
    this.btn.cancel.onclick = () => void this.cancelMapping();
    this.btn.reloc.onclick = () => this.setPick('initial_pose');
    this.btn.goal.onclick = () => this.setPick('goal');
    this.btn.pause.onclick = () => void this.simple(G1_SLAM_API.pauseNav, 'Pause navigation');
    this.btn.resume.onclick = () => void this.simple(G1_SLAM_API.resumeNav, 'Resume navigation');
    this.btn.stop.onclick = () => void this.stopNav();
    this.btn.addpt.onclick = () => this.addPoint();
    this.btn.loop.onclick = () => this.toggleLoop();
    this.btn.saveroute.onclick = () => void this.saveRoute();
    this.btn.clearroute.onclick = () => void this.clearRoute();
    this.btn.patrol.onclick = () => void this.startPatrol();
    this.updateButtons();
    // dev builds: expose the scene so the browser e2e can press on map points
    if (import.meta.env.DEV) (window as unknown as { __g1slam?: unknown }).__g1slam = { scene: this.scene, page: this };
    void this.start();
  }

  private joyActive(): boolean {
    const off = (v: { x: number; y: number }) => Math.abs(v.x) > 0.02 || Math.abs(v.y) > 0.02;
    return off(this.joyL_) || off(this.joyR_);
  }

  /** Stick released: a remote keeps streaming zeros, so send ten (0.5 s) rather than one. */
  private stopBurst(): void {
    for (let i = 0; i < 10; i++) window.setTimeout(() => this.cb.joystick(0, 0, 0, 0), i * 50);
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  private async start(): Promise<void> {
    this.log('Starting lidar_driver and unitree_slam…');
    const a = await this.cb.switchService('lidar_driver', true);
    const b = await this.cb.switchService('unitree_slam', true);
    if (!a || !b) this.log(`Service switch: lidar_driver ${a ? 'ok' : 'failed'}, unitree_slam ${b ? 'ok' : 'failed'}`, 'warn');
    G1_SLAM_SUB_TOPICS.forEach((t) => this.cb.subscribe(t));
    // unitree_slam takes a few seconds to come up after the switch.
    for (let i = 0; i < 10 && !this.destroyed; i++) {
      const r = await this.cb.request(G1_SLAM_API.isRelocated, {}, 4000);
      if (r) {
        this.relocated = !!r.data?.isRelocation;
        break;
      }
      await new Promise((res) => setTimeout(res, 1500));
    }
    await this.refreshMaps();
    if (this.current) await this.loadMap(this.current);
    if (this.relocated && this.maps.length) {
      this.setMode('localized'); this.scene.showRobot(true);
      await this.cb.request(G1_SLAM_API.stopNav, undefined);
    } else {
      await this.cb.request(G1_SLAM_API.closeAll, undefined);
      this.setMode('idle');
    }
  }

  private async exit(): Promise<void> {
    if (this.mode === 'mapping') { await this.cb.request(G1_SLAM_API.cancelMapping, undefined, 5000); }
    if (this.mode === 'navigating' || this.mode === 'patrolling') { this.patrol = null; await this.cb.request(G1_SLAM_API.stopNav, undefined, 5000); }
    this.cb.onBack();
  }

  /** The robot's front camera (WebRTC video) — used by the photo / video patrol tasks. */
  setStream(stream: MediaStream | null): void { this.stream = stream; }

  /** rt/lf/lowstate motor_state → the G1 model's joints. */
  updateMotorState(motors: Array<{ q: number }>): void { this.scene.updateMotorState(motors); }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    window.clearInterval(this.joyTimer);
    this.cb.joystick(0, 0, 0, 0);
    G1_SLAM_SUB_TOPICS.forEach((t) => this.cb.unsubscribe(t));
    void this.cb.switchService('unitree_slam', false).then(() => this.cb.switchService('lidar_driver', false));
    this.patrol = null;
    this.captureUrls.forEach((u) => URL.revokeObjectURL(u));
    this.scene.destroy();
    this.element.remove();
  }

  // ── maps ─────────────────────────────────────────────────────────────────

  private async refreshMaps(): Promise<void> {
    const pcd = await this.cb.request(G1_SLAM_API.listFiles, { address: DIR, extension: '.pcd' });
    const json = await this.cb.request(G1_SLAM_API.listFiles, { address: DIR, extension: '.json' });
    const names = (r: SlamReply | null) => ((r?.data?.paths as string[] | undefined) ?? [])
      .map((p) => p.slice(p.lastIndexOf('/') + 1).replace(/\.[^.]+$/, ''));
    const topo = new Set(names(json));
    this.maps = names(pcd).map((base) => ({ base, ...parseMapBase(base), hasTopo: topo.has(base) }));
    const cur = await this.cb.request(G1_SLAM_API.readFile, { address: `${DIR}/${CURR}` });
    const c = typeof cur?.data?.content === 'string' ? cur.data.content.trim() : '';
    this.current = this.maps.some((m) => m.base === c) ? c : (this.maps[0]?.base ?? '');
    this.renderMaps();
  }

  private renderMaps(): void {
    if (!this.maps.length) {
      this.mapListEl.innerHTML = '<div class="g1slam-empty">No maps yet. Build one below.</div>';
      return;
    }
    this.mapListEl.innerHTML = '';
    for (const m of this.maps) {
      const row = document.createElement('div');
      row.className = 'g1slam-map' + (m.base === this.current ? ' current' : '');
      row.innerHTML = `<div class="g1slam-map-name"></div><div class="g1slam-map-date"></div>
        <button class="g1slam-mini" data-a="load">Load</button><button class="g1slam-mini danger" data-a="del">Delete</button>`;
      (row.querySelector('.g1slam-map-name') as HTMLElement).textContent = m.name;
      (row.querySelector('.g1slam-map-date') as HTMLElement).textContent = m.date;
      row.querySelector<HTMLButtonElement>('[data-a=load]')!.onclick = () => void this.selectMap(m.base);
      row.querySelector<HTMLButtonElement>('[data-a=del]')!.onclick = () => void this.deleteMap(m.base);
      this.mapListEl.appendChild(row);
    }
  }

  private async selectMap(base: string): Promise<void> {
    if (this.mode === 'mapping') { this.log('Finish or cancel mapping first.', 'warn'); return; }
    await this.cb.request(G1_SLAM_API.closeAll, undefined);
    this.relocated = false; this.scene.showRobot(false); this.setMode('idle');
    await this.loadMap(base);
    await this.cb.request(G1_SLAM_API.writeFile, { address: `${DIR}/${CURR}`, params: base });
    this.current = base; this.renderMaps();
  }

  /** 1931 block download: concatenate the base64 blocks, then decode. */
  private async loadMap(base: string): Promise<void> {
    let all = ''; let block = 1; let sum = 1;
    this.log(`Loading map “${parseMapBase(base).name}”…`);
    while (block <= sum && !this.destroyed) {
      const r = await this.cb.request(G1_SLAM_API.getPcd, { address: `${DIR}/${base}.pcd`, blockNum: block }, 15000);
      if (!r?.succeed) { this.log(`Map download failed: ${r?.info ?? 'no reply'}`, 'error'); return; }
      sum = Number(r.data?.blockSum) || 1;
      all += String(r.data?.data ?? '');
      if (Number(r.data?.blockCur) >= sum) break;
      block++;
    }
    const bin = atob(all);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    try {
      this.scene.clearPointCloud();
      this.scene.loadPCD(buf.buffer);
      this.loadedMap = base;
      this.log(`Map loaded (${(buf.length / 1024).toFixed(0)} KiB, ${sum} block${sum > 1 ? 's' : ''}).`);
      await this.loadRoute(base);
    } catch (e) {
      this.log(`Map parse failed: ${(e as Error).message}`, 'error');
    }
  }

  private async deleteMap(base: string): Promise<void> {
    const r = await this.cb.request(G1_SLAM_API.deleteFile, { address: `${DIR}/${base}.pcd` });
    if (!r?.succeed) { this.log(`Delete failed: ${r?.info ?? 'no reply'}`, 'error'); return; }
    for (const ext of ['.json', '.png']) await this.cb.request(G1_SLAM_API.deleteFile, { address: `${DIR}/${base}${ext}` });
    const wasCurrent = base === this.current || base === this.loadedMap;
    if (wasCurrent) {
      if (this.relocated) await this.cb.request(G1_SLAM_API.closeRelocation, undefined);
      this.relocated = false; this.scene.showRobot(false); this.scene.clearLoadedPcd(); this.loadedMap = '';
      this.route = []; this.edges = []; this.routeDirty = false; this.renderRoute();
      this.setMode('idle');
    }
    this.log(`Deleted “${parseMapBase(base).name}”.`);
    await this.refreshMaps();
    if (wasCurrent && this.current) {           // fall back to the next map, as the app does
      await this.cb.request(G1_SLAM_API.writeFile, { address: `${DIR}/${CURR}`, params: this.current });
      await this.loadMap(this.current);
      this.updateButtons();
    }
  }

  // ── mapping ──────────────────────────────────────────────────────────────

  private async startMapping(): Promise<void> {
    const name = this.nameInput.value.trim();
    if (!/^[\u4e00-\u9fa5a-zA-Z0-9_-]{1,10}$/.test(name)) {
      this.log('Map name: 1–10 characters, letters, digits, _ or -.', 'warn'); return;
    }
    if (this.maps.some((m) => m.name === name)) { this.log(`A map named “${name}” already exists.`, 'warn'); return; }
    await this.cb.request(G1_SLAM_API.closeAll, undefined);
    const r = await this.cb.request(G1_SLAM_API.startMapping, { slam_type: 'indoor' });
    if (r && r.succeed === false) { this.log(`Start mapping failed: ${r.info ?? ''}`, 'error'); return; }
    this.voxels.clear(); this.mapPts = []; this.scene.clearAll(); this.loadedMap = '';
    this.route = []; this.edges = []; this.routeDirty = false; this.renderRoute();
    this.relocated = false; this.scene.showRobot(true);
    this.setMode('mapping');
    this.log(`Mapping “${name}” started.`);
  }

  private async saveMapping(): Promise<void> {
    const name = this.nameInput.value.trim();
    const d = new Date();
    const base = `${encodeMapName(name)}_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    this.log('Saving map…');
    this.btn.save.disabled = true;
    const r = await this.cb.request(G1_SLAM_API.endMapping, { address: `${DIR}/${base}.pcd` }, 120000);
    if (!r?.succeed) { this.log(`Save failed: ${r?.info ?? 'no reply'}`, 'error'); this.updateButtons(); return; }
    this.log(`Map “${name}” saved.`);
    await this.cb.request(G1_SLAM_API.writeFile, { address: `${DIR}/${CURR}`, params: base });
    this.setMode('idle'); this.scene.showRobot(false);
    this.voxels.clear(); this.mapPts = [];
    await this.refreshMaps();
    this.current = base; this.renderMaps();
    await this.loadMap(base);
    this.log('Use “Set position” to localize the robot on it.');
  }

  private async cancelMapping(): Promise<void> {
    await this.cb.request(G1_SLAM_API.cancelMapping, undefined);
    await this.cb.request(G1_SLAM_API.closeAll, undefined);
    this.voxels.clear(); this.mapPts = []; this.scene.clearAll(); this.scene.showRobot(false);
    this.setMode('idle');
    this.log('Mapping cancelled.');
    if (this.current) await this.loadMap(this.current);
  }

  // ── localization + navigation ────────────────────────────────────────────

  private setPick(mode: ClickMode): void {
    if (mode === 'initial_pose' && (!this.current || !this.loadedMap)) { this.log('Load a map first.', 'warn'); return; }
    if (mode === 'goal' && !this.relocated) { this.log('Set the robot position on the map first.', 'warn'); return; }
    this.pick = this.pick === mode ? 'none' : mode;
    this.scene.setClickMode(this.pick);
    const hint = this.element.querySelector('.g1slam-pickhint') as HTMLElement;
    hint.textContent = this.pick === 'initial_pose'
      ? 'Press and hold where the robot stands, then drag toward its heading.'
      : this.pick === 'goal' ? 'Press and hold on the target, then release.' : '';
    this.updateButtons();
  }

  private async onPose(mode: ClickMode, x: number, y: number, yaw: number): Promise<void> {
    this.pick = 'none'; this.scene.setClickMode('none');
    (this.element.querySelector('.g1slam-pickhint') as HTMLElement).textContent = '';
    if (mode === 'initial_pose') {
      const q = { x: 0, y: 0, z: Math.sin(yaw / 2), w: Math.cos(yaw / 2) };
      this.log(`Localizing at (${x.toFixed(2)}, ${y.toFixed(2)}), heading ${(yaw * 180 / Math.PI).toFixed(0)}°…`);
      const r = await this.cb.request(G1_SLAM_API.initRelocation,
        { x, y, z: 0, q_x: q.x, q_y: q.y, q_z: q.z, q_w: q.w, address: `${DIR}/${this.current}.pcd` }, 30000);
      if (!r?.succeed) { this.log(`Localization failed: ${r?.info ?? 'no reply'}`, 'error'); this.updateButtons(); return; }
      this.relocated = true; this.scene.showRobot(true); this.setMode('localized');
      this.log('Robot localized.');
    } else if (mode === 'goal') {
      this.scene.setGoalMarker(x, y, yaw);
      // The app sends an all-zero orientation for single-point goals (heading unspecified).
      const r = await this.cb.request(G1_SLAM_API.navigateTo,
        { targetPose: { x, y, z: 0, q_x: 0, q_y: 0, q_z: 0, q_w: 0 }, mode: 1 });
      if (r && r.succeed === false) { this.log(`Navigation refused: ${r.info ?? ''}`, 'error'); return; }
      this.setMode('navigating');
      this.log(`Navigating to (${x.toFixed(2)}, ${y.toFixed(2)})…`);
    }
    this.updateButtons();
  }

  private async stopNav(): Promise<void> {
    const wasPatrol = !!this.patrol;
    this.patrol = null;
    await this.cb.request(G1_SLAM_API.stopNav, undefined);
    this.scene.clearGoalMarker();
    if (this.relocated) this.setMode('localized');
    this.renderRoute();
    this.log(wasPatrol ? 'Patrol stopped.' : 'Navigation stopped.');
  }

  // ── patrol route ─────────────────────────────────────────────────────────

  /** Read <base>.json (the app's topology) into points + edges. */
  private async loadRoute(base: string): Promise<void> {
    this.route = []; this.edges = []; this.routeDirty = false;
    if (this.maps.find((m) => m.base === base)?.hasTopo) {
      const r = await this.cb.request(G1_SLAM_API.readFile, { address: `${DIR}/${base}.json` });
      try {
        const t = JSON.parse(String(r?.data?.content ?? '')) as {
          vertices?: Record<string, { pos: number[]; rpy: number[]; task?: Array<{ type: number; data?: string }> }>;
          edges?: Record<string, { v: number[] }>;
        };
        const names = Object.keys(t.vertices ?? {}).sort((a, b) => Number(a) - Number(b));
        for (const n of names) {
          const v = t.vertices![n]; const task = v.task?.[0];
          this.route.push({ name: n, x: v.pos[0], y: v.pos[1], yaw: v.rpy?.[2] ?? 0,
            task: ([1, 2, 3].includes(task?.type ?? 0) ? task!.type : 0) as TaskType,
            secs: Math.max(1, Number(task?.data) || 5), selected: true });
        }
        for (const e of Object.values(t.edges ?? {})) this.edges.push([String(e.v[0]), String(e.v[1])]);
        if (this.route.length) this.log(`Patrol route: ${this.route.length} points, ${this.edges.length} edges.`);
      } catch { this.log('Patrol route file could not be read.', 'warn'); }
    }
    this.renderRoute();
  }

  private hasEdge(a: string, b: string): boolean { return this.edges.some(([x, y]) => (x === a && y === b) || (x === b && y === a)); }

  private addPoint(): void {
    const p = this.robotPose;
    if (!this.relocated || !p) { this.log('Localize the robot first; points are marked where it stands.', 'warn'); return; }
    const near = this.route.find((r) => Math.hypot(r.x - p.x, r.y - p.y) < POINT_SPACING);
    if (near) { this.log(`Too close to point ${near.name}: move the robot at least ${POINT_SPACING} m away.`, 'warn'); return; }
    const name = String(this.route.reduce((m, r) => Math.max(m, Number(r.name)), 0) + 1);
    const first = this.route[0], last = this.route[this.route.length - 1];
    const looped = !!(first && last && this.route.length >= 3 && this.hasEdge(last.name, first.name));
    if (looped) this.edges = this.edges.filter(([a, b]) => !((a === last.name && b === first.name) || (a === first.name && b === last.name)));
    this.route.push({ name, x: p.x, y: p.y, yaw: p.yaw, task: 0, secs: 5, selected: true });
    if (last) this.edges.push([last.name, name]);
    if (looped) this.edges.push([name, first.name]);
    this.routeDirty = true;
    this.log(`Point ${name} added at (${p.x.toFixed(2)}, ${p.y.toFixed(2)}).`);
    this.renderRoute();
  }

  private toggleLoop(): void {
    if (this.route.length < 3) { this.log('A loop needs at least three points.', 'warn'); return; }
    const a = this.route[this.route.length - 1].name, b = this.route[0].name;
    if (this.hasEdge(a, b)) this.edges = this.edges.filter(([x, y]) => !((x === a && y === b) || (x === b && y === a)));
    else this.edges.push([a, b]);
    this.routeDirty = true; this.renderRoute();
  }

  private deletePoint(name: string): void {
    const nb = this.edges.filter(([a, b]) => a === name || b === name).map(([a, b]) => (a === name ? b : a));
    this.edges = this.edges.filter(([a, b]) => a !== name && b !== name);
    if (nb.length === 2 && !this.hasEdge(nb[0], nb[1])) this.edges.push([nb[0], nb[1]]);   // keep the chain joined
    this.route = this.route.filter((r) => r.name !== name);
    this.routeDirty = true; this.renderRoute();
  }

  private async saveRoute(): Promise<void> {
    const err = validateRoute(this.route, this.edges);
    if (err) { this.log(err, 'warn'); return; }
    const pcd = `${DIR}/${this.loadedMap}.pcd`;
    const vertices: Record<string, unknown> = {};
    for (const r of this.route) {
      vertices[r.name] = { pos: [r.x, r.y, 0], rpy: [0, 0, r.yaw], pcd, acc: 0.5, turnable: true, meta: { type: 0, typeId: 0 },
        task: r.task ? [{ type: r.task, data: r.task === 2 ? '' : String(r.secs) }] : [], guided: { title: '', content: '' } };
    }
    const byName = new Map(this.route.map((r) => [r.name, r]));
    const edges: Record<string, unknown> = {};
    this.edges.forEach(([a, b], i) => {
      const pa = byName.get(a)!, pb = byName.get(b)!;
      edges[String(i + 1)] = { v: [Number(a), Number(b)], weight: Math.hypot(pa.x - pb.x, pa.y - pb.y), meta: EDGE_META };
    });
    const topo = { version: 1, type: 0, isTunnel: false, vertices, edges };
    const r = await this.cb.request(G1_SLAM_API.writeFile, { address: `${DIR}/${this.loadedMap}.json`, params: JSON.stringify(topo) });
    if (!r?.succeed) { this.log(`Saving the route failed: ${r?.info ?? 'no reply'}`, 'error'); return; }
    const m = this.maps.find((x) => x.base === this.loadedMap); if (m) m.hasTopo = true;
    this.routeDirty = false;
    this.log(`Route saved (${this.route.length} points, ${this.edges.length} edges).`);
    this.updateButtons();
  }

  private async clearRoute(): Promise<void> {
    if (Date.now() - this.clearArmed > 3000) {             // two-step instead of a confirm() popup
      this.clearArmed = Date.now(); this.btn.clearroute.textContent = 'Press again to clear';
      window.setTimeout(() => { this.btn.clearroute.textContent = 'Clear route'; }, 3000);
      return;
    }
    this.clearArmed = 0; this.btn.clearroute.textContent = 'Clear route';
    const m = this.maps.find((x) => x.base === this.loadedMap);
    if (m?.hasTopo) { await this.cb.request(G1_SLAM_API.deleteFile, { address: `${DIR}/${this.loadedMap}.json` }); m.hasTopo = false; }
    this.route = []; this.edges = []; this.routeDirty = false;
    this.log('Patrol route cleared.');
    this.renderRoute();
  }

  private renderRoute(): void {
    const el = this.element.querySelector('.g1slam-route') as HTMLElement;
    if (!this.route.length) {
      el.innerHTML = `<div class="g1slam-empty">${this.loadedMap ? 'No route for this map. Localize, then add points where the robot stands.' : 'Load a map first.'}</div>`;
    } else {
      el.innerHTML = '';
      for (const r of this.route) {
        const row = document.createElement('div');
        row.className = 'g1slam-pt' + (this.patrol?.target === r.name ? ' active' : '');
        row.dataset.name = r.name;
        row.innerHTML = `<input type="checkbox" class="g1slam-ptsel" title="Include in the patrol" />
          <span class="g1slam-ptname"></span>
          <select class="g1slam-pttask">${([0, 1, 2, 3] as TaskType[]).map((t) => `<option value="${t}">${TASK_NAMES[t]}</option>`).join('')}</select>
          <input type="number" class="g1slam-ptsecs" min="1" max="600" title="Seconds" />
          <button class="g1slam-mini danger g1slam-ptdel" title="Delete point">×</button>`;
        (row.querySelector('.g1slam-ptname') as HTMLElement).textContent = `${r.name}  (${r.x.toFixed(1)}, ${r.y.toFixed(1)})`;
        const sel = row.querySelector('.g1slam-ptsel') as HTMLInputElement;
        const task = row.querySelector('.g1slam-pttask') as HTMLSelectElement;
        const secs = row.querySelector('.g1slam-ptsecs') as HTMLInputElement;
        sel.checked = r.selected; task.value = String(r.task); secs.value = String(r.secs);
        secs.style.visibility = r.task === 1 || r.task === 3 ? 'visible' : 'hidden';
        sel.onchange = () => { r.selected = sel.checked; this.drawRoute(); this.updateButtons(); };
        task.onchange = () => { r.task = Number(task.value) as TaskType; this.routeDirty = true; this.renderRoute(); };
        secs.onchange = () => { r.secs = Math.min(600, Math.max(1, Math.round(Number(secs.value) || 5))); secs.value = String(r.secs); this.routeDirty = true; this.updateButtons(); };
        (row.querySelector('.g1slam-ptdel') as HTMLButtonElement).onclick = () => this.deletePoint(r.name);
        el.appendChild(row);
      }
      if (this.routeDirty) {
        const n = document.createElement('div'); n.className = 'g1slam-empty'; n.textContent = 'Unsaved changes.';
        el.appendChild(n);
      }
    }
    this.drawRoute();
    this.updateButtons();
  }

  private drawRoute(): void {
    this.scene.setPatrolRoute(this.route.map((r) => ({ name: r.name, x: r.x, y: r.y, yaw: r.yaw,
      state: this.patrol?.target === r.name ? 'active' as const : r.selected ? 'on' as const : 'off' as const })), this.edges);
  }

  // ── patrol run ───────────────────────────────────────────────────────────

  private async startPatrol(): Promise<void> {
    const sel = this.route.filter((r) => r.selected);
    if (sel.length < 2) { this.log('Select at least two points for the patrol.', 'warn'); return; }
    if (this.routeDirty) { this.log('Save the route first.', 'warn'); return; }
    const laps = Math.min(99, Math.max(1, Math.round(Number((this.element.querySelector('.g1slam-lapsin') as HTMLInputElement).value) || 1)));
    this.patrol = { phase: 'approach', nodes: sel.map((r) => Number(r.name)), laps, done: 0, total: 0, busy: false };
    this.setMode('patrolling');
    // As the app: if the robot is not at a patrol point, first drive to the nearest one (1102), with
    // that point's heading. (The app passes the radian yaw to a degree helper; this sends it right.)
    const p = this.robotPose;
    const nearest = p ? sel.reduce((a, b) => (Math.hypot(a.x - p.x, a.y - p.y) <= Math.hypot(b.x - p.x, b.y - p.y) ? a : b)) : sel[0];
    const dist = p ? Math.hypot(nearest.x - p.x, nearest.y - p.y) : Infinity;
    if (dist >= APPROACH_DIST) {
      this.patrol.target = nearest.name; this.drawRoute(); this.renderRoute();
      this.setProgress(`Driving to point ${nearest.name} to start…`);
      this.log(`Walking to point ${nearest.name} first (${dist === Infinity ? 'position unknown' : `${dist.toFixed(1)} m away`}).`);
      const r = await this.cb.request(G1_SLAM_API.navigateTo, { targetPose: { x: nearest.x, y: nearest.y, z: 0,
        q_x: 0, q_y: 0, q_z: Math.sin(nearest.yaw / 2), q_w: Math.cos(nearest.yaw / 2) }, mode: 1 });
      if (r && r.succeed === false) { this.log(`Could not drive to point ${nearest.name}: ${r.info ?? ''}`, 'error'); this.endPatrol(''); }
      return;                                               // continues in onKeyInfo (task_result 9999 arrived)
    }
    await this.runPatrol();
  }

  private async runPatrol(): Promise<void> {
    const pr = this.patrol; if (!pr) return;
    pr.phase = 'running';
    const r = await this.cb.request(G1_SLAM_API.startPatrol,
      { version: 1, topoAddress: `${DIR}/${this.loadedMap}.json`, nodeList: pr.nodes, cyclesNum: pr.laps }, 10000);
    if (!r?.succeed) { this.log(`Patrol refused: ${r?.info ?? 'no reply'}`, 'error'); this.endPatrol(''); return; }
    this.log(`Patrol started: points ${pr.nodes.join(' → ')}, ${pr.laps} lap${pr.laps > 1 ? 's' : ''}.`);
    this.setProgress('Patrolling…');
  }

  private endPatrol(msg: string, level: 'info' | 'warn' = 'info'): void {
    this.patrol = null;
    if (msg) this.log(msg, level);
    this.setProgress(msg);
    if (this.relocated) this.setMode('localized');
    this.renderRoute();
  }

  private setProgress(t: string): void { (this.element.querySelector('.g1slam-progress') as HTMLElement).textContent = t; }

  /** cycle_result: curState 0 = arrived at curNode, 1 = aborted, other = finished. */
  private onCycle(j: { errorCode?: number; data?: { curState?: number; curNode?: string | number; finishNodeNum?: number; nodeTotal?: number } }): void {
    const pr = this.patrol; if (!pr) return;
    if (j.errorCode === 14) { this.endPatrol('Patrol interrupted by the remote control.', 'warn'); return; }
    if (j.errorCode === 15) { this.endPatrol('Patrol interrupted.', 'warn'); return; }
    const d = j.data ?? {};
    if (d.curState === 0) {
      pr.done = Number(d.finishNodeNum) || pr.done; pr.total = Number(d.nodeTotal) || pr.total;
      const node = String(d.curNode ?? '');
      const pct = pr.total ? Math.floor((pr.done / pr.total) * 100) : 0;
      this.log(`Reached point ${node} (${pr.done}/${pr.total}).`);
      this.setProgress(`Patrolling: ${pr.done}/${pr.total} points (${pct}%)`);
      const next = pr.nodes[(pr.nodes.indexOf(Number(node)) + 1) % pr.nodes.length];
      pr.target = next !== undefined ? String(next) : undefined; this.renderRoute();
      const pt = this.route.find((r) => r.name === node);
      if (pt?.task && !pr.busy) void this.runTask(pt);
    } else if (d.curState === 1) {
      this.endPatrol('Patrol aborted by the robot.', 'warn');
    } else {
      this.endPatrol(`Patrol finished (${pr.total || pr.done} points).`);
    }
  }

  /** At a point with a task: 1201 pause → stand / photo / video → 1202 resume (the app's flow).
   *  Every task is time-boxed and the resume always goes out, so a camera problem can't stall the patrol. */
  private async runTask(pt: RoutePoint): Promise<void> {
    const pr = this.patrol; if (!pr) return;
    pr.busy = true;
    await this.cb.request(G1_SLAM_API.pauseNav, undefined);
    const label = `point ${pt.name}`;
    try {
      if (pt.task === 1) {
        this.log(`Point ${pt.name}: standing ${pt.secs} s.`);
        await sleep((pt.secs + 1) * 1000);
      } else if (pt.task === 2) {
        this.log(`Point ${pt.name}: taking a photo.`);
        await withTimeout(this.capturePhoto(label), 8000, 'photo');
      } else if (pt.task === 3) {
        this.log(`Point ${pt.name}: recording ${pt.secs} s of video.`);
        await withTimeout(this.recordVideo(pt.secs + 0.5, label), (pt.secs + 8) * 1000, 'video');
      }
    } catch (e) {
      this.log(`Point ${pt.name}: ${(e as Error).message}; continuing.`, 'warn');
    } finally {
      if (this.patrol === pr) {                           // not stopped meanwhile
        pr.busy = false;
        await this.cb.request(G1_SLAM_API.resumeNav, undefined);
      }
    }
  }

  private async capturePhoto(label: string): Promise<void> {
    if (!this.stream) { this.log('No camera stream: photo skipped.', 'warn'); return; }
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.srcObject = this.stream;
    void v.play().catch(() => undefined);                 // don't await: it can stay pending without frames
    for (let i = 0; i < 40 && !v.videoWidth; i++) await sleep(100);
    if (!v.videoWidth) { v.srcObject = null; this.log('Camera stream has no frames: photo skipped.', 'warn'); return; }
    const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d')!.drawImage(v, 0, 0);
    v.srcObject = null;
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.9));
    if (blob) this.addCapture('photo', blob, label, 'jpg');
  }

  private async recordVideo(secs: number, label: string): Promise<void> {
    if (!this.stream || typeof MediaRecorder === 'undefined') { this.log('No camera stream: video skipped.', 'warn'); return; }
    const chunks: Blob[] = [];
    let rec: MediaRecorder;
    try { rec = new MediaRecorder(this.stream, { videoBitsPerSecond: 1_000_000 }); } catch (e) { this.log(`Recording failed: ${(e as Error).message}`, 'warn'); return; }
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise<void>((r) => { rec.onstop = () => r(); });
    rec.start(500);
    await sleep(secs * 1000);
    rec.stop(); await stopped;
    const blob = new Blob(chunks, { type: rec.mimeType || 'video/webm' });
    if (blob.size) this.addCapture('video', blob, label, 'webm');
    else this.log('Recording produced no data.', 'warn');
  }

  private addCapture(kind: 'photo' | 'video', blob: Blob, label: string, ext: string): void {
    const url = URL.createObjectURL(blob); this.captureUrls.push(url);
    const t = new Date();
    const stamp = `${t.getHours().toString().padStart(2, '0')}${t.getMinutes().toString().padStart(2, '0')}${t.getSeconds().toString().padStart(2, '0')}`;
    const a = document.createElement('a');
    a.className = `g1slam-capture ${kind}`; a.href = url; a.download = `g1-patrol-${label.replace(/\s+/g, '')}-${stamp}.${ext}`;
    a.title = `${kind} at ${label} (${(blob.size / 1024).toFixed(0)} KiB) — click to save`;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      platform.saveFile(a.download, blob).catch((err: Error) => this.log(`Saving failed: ${err.message}`, 'error'));
    });
    if (kind === 'photo') { const img = document.createElement('img'); img.src = url; a.appendChild(img); }
    else a.textContent = `▶ ${label}`;
    (this.element.querySelector('.g1slam-captures') as HTMLElement).prepend(a);
    this.log(`${kind === 'photo' ? 'Photo' : 'Video'} saved for ${label} (${(blob.size / 1024).toFixed(0)} KiB).`);
  }

  private async simple(api: number, label: string): Promise<void> {
    const r = await this.cb.request(api, undefined);
    this.log(r ? `${label}: ${r.succeed === false ? 'failed ' + (r.info ?? '') : 'ok'}` : `${label}: no reply`, r?.succeed === false ? 'error' : 'info');
  }

  // ── topics ───────────────────────────────────────────────────────────────

  handleTopic(topic: string, data: unknown): void {
    if (this.destroyed) return;
    const d = data as Record<string, unknown>;
    switch (topic) {
      case G1_SLAM_TOPIC.mappingPoints: {
        const pts = decodeSlamPoints(d);
        if (!pts) return;
        for (let i = 0; i < pts.length; i += 3) {
          const k = `${Math.round(pts[i] / VOXEL)},${Math.round(pts[i + 1] / VOXEL)},${Math.round(pts[i + 2] / VOXEL)}`;
          if (!this.voxels.has(k)) { this.voxels.add(k); this.mapPts.push(pts[i], pts[i + 1], pts[i + 2]); }
        }
        const now = performance.now();
        if (now - this.lastMapDraw > 300) { this.lastMapDraw = now; this.scene.updatePointCloud(new Float32Array(this.mapPts)); }
        this.scene.updateLaserCloud(pts);
        break;
      }
      case G1_SLAM_TOPIC.relocPoints: {
        const now = performance.now();
        if (now - this.lastLaser < 400 || !this.loadedMap) return;
        this.lastLaser = now;
        const pts = decodeSlamPoints(d);
        if (pts) this.scene.updateLaserCloud(pts);
        break;
      }
      case G1_SLAM_TOPIC.mappingOdom:
      case G1_SLAM_TOPIC.relocOdom: {
        const p = (d as { pose?: { pose?: { position?: { x: number; y: number; z: number }; orientation?: { x: number; y: number; z: number; w: number } } } })?.pose?.pose;
        if (!p?.position || !p.orientation) return;
        if (topic === G1_SLAM_TOPIC.relocOdom && !this.relocated) return;
        const yaw = yawOf(p.orientation);
        if (topic === G1_SLAM_TOPIC.relocOdom) this.robotPose = { x: p.position.x, y: p.position.y, yaw };
        this.scene.updateRobotPose({ x: p.position.x, y: p.position.y, z: 0 }, yaw);
        const now = performance.now();
        if (now - this.lastTrace > 200) { this.lastTrace = now; this.scene.addTracePoint(p.position.x, p.position.y, 0); }
        this.poseEl.textContent = `x ${p.position.x.toFixed(2)}  y ${p.position.y.toFixed(2)}  yaw ${(yaw * 180 / Math.PI).toFixed(0)}°`;
        break;
      }
      case G1_SLAM_TOPIC.info: this.onSlamInfo(data); break;
      case G1_SLAM_TOPIC.keyInfo: this.onKeyInfo(data); break;
    }
  }

  private lastCollision = 0;
  private onSlamInfo(raw: unknown): void {
    let j: { type?: string; errorCode?: number; info?: string };
    try { j = typeof raw === 'string' ? JSON.parse(raw) : (raw as typeof j); } catch { return; }
    if (!j?.type) return;
    if (j.type === 'collision' && j.errorCode) {
      if (Date.now() - this.lastCollision > 1000) { this.lastCollision = Date.now(); this.log('Obstacle nearby.', 'warn'); }
    } else if ((j.type === 'pos_info' || j.type === 'mapping_info') && Math.floor((j.errorCode ?? 0) / 100) === 5) {
      this.log(`SLAM error ${j.errorCode}: ${SLAM_ERRORS[j.errorCode!] ?? j.info ?? ''}`, 'error');
      if (j.type === 'pos_info' && this.relocated) {
        void this.cb.request(G1_SLAM_API.stopNav, undefined).then(() => this.cb.request(G1_SLAM_API.closeRelocation, undefined));
        this.relocated = false; this.patrol = null; this.scene.showRobot(false); this.setMode('idle');
      }
    } else if (j.type === 'robot_data' && j.errorCode === 1) {
      this.log('Lidar disconnected.', 'error');
    }
    if (j.type === 'pos_info' || j.type === 'mapping_info') this.lastInfo = j.info ?? '';
    this.renderStatus();
  }

  private lastInfo = '';
  private onKeyInfo(raw: unknown): void {
    let j: { type?: string; errorCode?: number; data?: { targetNodeName?: number; is_arrived?: boolean; curState?: number; curNode?: string | number; finishNodeNum?: number; nodeTotal?: number } };
    try { j = typeof raw === 'string' ? JSON.parse(raw) : (raw as typeof j); } catch { return; }
    if (j?.type === 'cycle_result') { this.onCycle(j); return; }
    if (j?.type !== 'task_result') return;
    if (this.patrol) {
      if (j.errorCode === 14 || j.errorCode === 15) { this.endPatrol(j.errorCode === 14 ? 'Patrol interrupted by the remote control.' : 'Patrol interrupted.', 'warn'); return; }
      if (this.patrol.phase === 'approach' && j.errorCode === 0 && j.data?.is_arrived) {
        // Only an arrival AT the start point counts: a late task_result from an earlier goal can land
        // right after the approach 1102 goes out.
        const t = this.route.find((r) => r.name === this.patrol!.target), p = this.robotPose;
        if (t && p && Math.hypot(t.x - p.x, t.y - p.y) > 0.6) return;
        this.log(`At point ${this.patrol.target}; starting the patrol.`);
        void this.runPatrol();
      }
      return;
    }
    if (j.errorCode === 14) this.log('Navigation interrupted by the remote control.', 'warn');
    else if (j.errorCode === 15) this.log('Navigation interrupted.', 'warn');
    else if (j.errorCode === 0 && j.data?.is_arrived) {
      this.log('Arrived at the goal.');
      this.scene.clearGoalMarker();
      if (this.mode === 'navigating') this.setMode('localized');
    }
  }

  // ── ui helpers ───────────────────────────────────────────────────────────

  private setMode(m: Mode): void { this.mode = m; this.renderStatus(); this.updateButtons(); }

  private renderStatus(): void {
    const label = { idle: this.loadedMap ? 'Map loaded' : 'Idle', mapping: 'Mapping', localized: 'Localized', navigating: 'Navigating', patrolling: 'Patrolling' }[this.mode];
    this.statusEl.textContent = label + (this.lastInfo && this.mode !== 'idle' ? ` · ${this.lastInfo}` : '');
    this.statusEl.dataset.mode = this.mode;
  }

  private updateButtons(): void {
    const mapping = this.mode === 'mapping';
    const b = this.btn;
    b.start.disabled = mapping; b.save.disabled = !mapping; b.cancel.disabled = !mapping;
    b.reloc.disabled = mapping || !this.loadedMap;
    b.goal.disabled = mapping || !this.relocated;
    const moving = this.mode === 'navigating' || this.mode === 'patrolling';
    b.pause.disabled = b.resume.disabled = b.stop.disabled = !moving;
    const patrolling = this.mode === 'patrolling';
    b.addpt.disabled = !this.relocated || this.mode !== 'localized';
    b.loop.disabled = patrolling || this.route.length < 3;
    b.saveroute.disabled = patrolling || !this.routeDirty || !this.route.length;
    b.clearroute.disabled = patrolling || !this.route.length;
    b.patrol.disabled = this.mode !== 'localized' || this.routeDirty || this.route.filter((r) => r.selected).length < 2;
    b.loop.textContent = this.route.length >= 3 && this.hasEdge(this.route[this.route.length - 1].name, this.route[0].name) ? 'Open loop' : 'Close loop';
    this.element.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.g1slam-pt input, .g1slam-pt select, .g1slam-lapsin')
      .forEach((x) => { x.disabled = patrolling; });
    this.element.querySelectorAll<HTMLButtonElement>('.g1slam-ptdel').forEach((x) => { x.disabled = patrolling; });
    b.reloc.classList.toggle('active', this.pick === 'initial_pose');
    b.goal.classList.toggle('active', this.pick === 'goal');
    this.nameInput.disabled = mapping;
  }

  private log(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    const row = document.createElement('div');
    row.className = `g1slam-logrow ${level}`;
    const t = new Date();
    row.textContent = `${t.toTimeString().slice(0, 8)}  ${text}`;
    this.logEl.prepend(row);
    while (this.logEl.childElementCount > 60) this.logEl.lastElementChild!.remove();
  }
}

const SLAM_ERRORS: Record<number, string> = {
  501: 'Missing IMU or LiDAR data', 502: 'JSON parsing error', 503: 'Abnormal positioning',
  504: 'Failed to load parameters', 505: 'Point cloud too small', 506: 'Failed to save map',
  507: 'Failed to load map', 508: 'Timed out waiting for IMU or LiDAR data', 509: 'Low match score at the current position',
  510: 'Mapping range exceeds the limit',
};

let stylesInjected = false;
function injectStyles(): void {
  if (stylesInjected) return;
  stylesInjected = true;
  const s = document.createElement('style');
  s.textContent = `
.g1slam-page { display: flex; flex-direction: column; height: 100%; }
.g1slam-body { flex: 1; display: flex; min-height: 0; }
.g1slam-view { flex: 1; position: relative; min-width: 0; }
.g1slam-canvas { width: 100%; height: 100%; display: block; }
.g1slam-pose { position: absolute; left: 12px; top: 10px; font: 12px/1.4 ui-monospace, monospace; color: var(--text-2, #9aa3b2);
  background: rgba(15,17,20,.6); padding: 4px 8px; border-radius: 6px; pointer-events: none; }
.g1slam-pose:empty { display: none; }
.g1slam-joy { position: absolute; bottom: 20px; }
.g1slam-joy-l { left: 20px; }
.g1slam-joy-r { right: 20px; }
.g1slam-side { width: 320px; flex-shrink: 0; overflow-y: auto; padding: 12px 14px; border-left: 1px solid #1a1d23;
  display: flex; flex-direction: column; gap: 14px; }
.g1slam-side h3 { margin: 0 0 8px; font-size: 13px; font-weight: 600; color: #cfd5df; text-transform: uppercase; letter-spacing: .04em; }
.g1slam-row { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
.g1slam-btn { flex: 1; min-width: 70px; padding: 8px 10px; border-radius: 8px; border: 1px solid #3a3d45; background: #1a1d23;
  color: #e6e9ef; font-size: 13px; cursor: pointer; }
.g1slam-btn.primary { background: #6879e4; border-color: #6879e4; color: #fff; }
.g1slam-btn.danger { border-color: #7a3a3a; color: #ff8a8a; }
.g1slam-btn.active { outline: 2px solid #4fc3f7; }
.g1slam-btn:disabled { opacity: .4; cursor: default; }
.g1slam-name { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 8px; border: 1px solid #3a3d45;
  background: #0f1114; color: #e6e9ef; font-size: 13px; }
.g1slam-hint { margin: 6px 0 0; font-size: 12px; color: #8a93a3; }
.g1slam-hint:empty { display: none; }
.g1slam-maps { display: flex; flex-direction: column; gap: 6px; margin-bottom: 6px; }
.g1slam-empty { font-size: 12px; color: #8a93a3; }
.g1slam-map { display: grid; grid-template-columns: 1fr auto auto; grid-template-rows: auto auto; gap: 2px 6px; align-items: center;
  padding: 6px 8px; border: 1px solid #2a2d35; border-radius: 8px; }
.g1slam-map.current { border-color: #6879e4; }
.g1slam-map-name { font-size: 13px; color: #e6e9ef; }
.g1slam-map-date { grid-row: 2; font-size: 11px; color: #8a93a3; }
.g1slam-mini { grid-row: 1 / span 2; padding: 4px 8px; font-size: 12px; border-radius: 6px; border: 1px solid #3a3d45;
  background: #1a1d23; color: #e6e9ef; cursor: pointer; }
.g1slam-mini.danger { color: #ff8a8a; border-color: #7a3a3a; }
.g1slam-logsec { flex: 1; min-height: 120px; display: flex; flex-direction: column; }
.g1slam-log { flex: 1; overflow-y: auto; font: 12px/1.45 ui-monospace, monospace; color: #b8c0cc; }
.g1slam-logrow.warn { color: #ffcc66; }
.g1slam-logrow.error { color: #ff8a8a; }
.g1slam-status[data-mode="mapping"] { color: #4fc3f7; }
.g1slam-status[data-mode="localized"], .g1slam-status[data-mode="navigating"], .g1slam-status[data-mode="patrolling"] { color: #7ddc8b; }
.g1slam-route { display: flex; flex-direction: column; gap: 4px; }
.g1slam-pt { display: grid; grid-template-columns: auto 1fr auto 52px auto; gap: 6px; align-items: center; padding: 4px 6px;
  border: 1px solid #2a2d35; border-radius: 8px; font-size: 12px; color: #e6e9ef; }
.g1slam-pt.active { border-color: #ff9f1a; }
.g1slam-pttask, .g1slam-ptsecs, .g1slam-lapsin { background: #0f1114; color: #e6e9ef; border: 1px solid #3a3d45; border-radius: 6px;
  padding: 3px 4px; font-size: 12px; }
.g1slam-ptsecs { width: 52px; box-sizing: border-box; }
.g1slam-pt .g1slam-mini { grid-row: auto; padding: 2px 8px; }
.g1slam-laps { display: flex; align-items: center; gap: 6px; font-size: 13px; color: #cfd5df; }
.g1slam-lapsin { width: 56px; }
.g1slam-captures { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.g1slam-capture { display: block; border: 1px solid #3a3d45; border-radius: 6px; overflow: hidden; font-size: 12px; color: #9ec5ff;
  text-decoration: none; }
.g1slam-capture.photo img { width: 92px; height: 52px; object-fit: cover; display: block; }
.g1slam-capture.video { padding: 16px 10px; }
html[data-theme="light"] .g1slam-pt { color: #1f2430; border-color: #c4cbd6; }
html[data-theme="light"] .g1slam-pttask, html[data-theme="light"] .g1slam-ptsecs, html[data-theme="light"] .g1slam-lapsin { background: #fff; color: #1f2430; border-color: #c4cbd6; }
html[data-theme="light"] .g1slam-laps { color: #3a4150; }
html[data-theme="light"] .g1slam-side { border-left-color: #dde2ea; }
html[data-theme="light"] .g1slam-side h3 { color: #3a4150; }
html[data-theme="light"] .g1slam-btn, html[data-theme="light"] .g1slam-mini { background: #fff; color: #1f2430; border-color: #c4cbd6; }
html[data-theme="light"] .g1slam-btn.primary { background: #6879e4; color: #fff; }
html[data-theme="light"] .g1slam-name { background: #fff; color: #1f2430; border-color: #c4cbd6; }
html[data-theme="light"] .g1slam-map-name { color: #1f2430; }
html[data-theme="light"] .g1slam-log { color: #3a4150; }
html[data-theme="light"] .g1slam-pose { background: rgba(255,255,255,.75); color: #3a4150; }
@media (max-width: 900px) { .g1slam-side { width: 270px; } }
@media (max-height: 480px) { .g1slam-joy { bottom: 10px; } .g1slam-joy-l { left: 10px; } .g1slam-joy-r { right: 10px; } }
@media (max-width: 860px) and (orientation: portrait) {
  .g1slam-body { flex-direction: column; }
  .g1slam-view { flex: 0 0 52dvh; }
  .g1slam-side { width: auto; flex: 1; min-height: 0; border-left: none; border-top: 1px solid #1a1d23; }
}`;
  document.head.appendChild(s);
}
