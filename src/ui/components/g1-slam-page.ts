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
 * Not ported: the patrol graph editor (19xx topology + 1932) and the phone ⇄
 * robot map sync. Single-point navigation (1102) covers driving to a goal.
 */
import { SlamScene, type ClickMode } from '../scene/slam-scene';
import { Joystick } from './joystick';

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
  writeFile: 1910, listFiles: 1911, readFile: 1912, deleteFile: 1913, getPcd: 1931, isRelocated: 1936,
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

type Mode = 'idle' | 'mapping' | 'localized' | 'navigating';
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
    if (this.mode === 'navigating') { await this.cb.request(G1_SLAM_API.stopNav, undefined, 5000); }
    this.cb.onBack();
  }

  /** rt/lf/lowstate motor_state → the G1 model's joints. */
  updateMotorState(motors: Array<{ q: number }>): void { this.scene.updateMotorState(motors); }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    window.clearInterval(this.joyTimer);
    this.cb.joystick(0, 0, 0, 0);
    G1_SLAM_SUB_TOPICS.forEach((t) => this.cb.unsubscribe(t));
    void this.cb.switchService('unitree_slam', false).then(() => this.cb.switchService('lidar_driver', false));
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
    await this.cb.request(G1_SLAM_API.stopNav, undefined);
    this.scene.clearGoalMarker();
    if (this.relocated) this.setMode('localized');
    this.log('Navigation stopped.');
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
        this.relocated = false; this.scene.showRobot(false); this.setMode('idle');
      }
    } else if (j.type === 'robot_data' && j.errorCode === 1) {
      this.log('Lidar disconnected.', 'error');
    }
    if (j.type === 'pos_info' || j.type === 'mapping_info') this.lastInfo = j.info ?? '';
    this.renderStatus();
  }

  private lastInfo = '';
  private onKeyInfo(raw: unknown): void {
    let j: { type?: string; errorCode?: number; data?: { targetNodeName?: number; is_arrived?: boolean } };
    try { j = typeof raw === 'string' ? JSON.parse(raw) : (raw as typeof j); } catch { return; }
    if (j?.type !== 'task_result') return;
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
    const label = { idle: this.loadedMap ? 'Map loaded' : 'Idle', mapping: 'Mapping', localized: 'Localized', navigating: 'Navigating' }[this.mode];
    this.statusEl.textContent = label + (this.lastInfo && this.mode !== 'idle' ? ` · ${this.lastInfo}` : '');
    this.statusEl.dataset.mode = this.mode;
  }

  private updateButtons(): void {
    const mapping = this.mode === 'mapping';
    const b = this.btn;
    b.start.disabled = mapping; b.save.disabled = !mapping; b.cancel.disabled = !mapping;
    b.reloc.disabled = mapping || !this.loadedMap;
    b.goal.disabled = mapping || !this.relocated;
    b.pause.disabled = b.resume.disabled = b.stop.disabled = this.mode !== 'navigating';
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
.g1slam-status[data-mode="localized"], .g1slam-status[data-mode="navigating"] { color: #7ddc8b; }
html[data-theme="light"] .g1slam-side { border-left-color: #dde2ea; }
html[data-theme="light"] .g1slam-side h3 { color: #3a4150; }
html[data-theme="light"] .g1slam-btn, html[data-theme="light"] .g1slam-mini { background: #fff; color: #1f2430; border-color: #c4cbd6; }
html[data-theme="light"] .g1slam-btn.primary { background: #6879e4; color: #fff; }
html[data-theme="light"] .g1slam-name { background: #fff; color: #1f2430; border-color: #c4cbd6; }
html[data-theme="light"] .g1slam-map-name { color: #1f2430; }
html[data-theme="light"] .g1slam-log { color: #3a4150; }
html[data-theme="light"] .g1slam-pose { background: rgba(255,255,255,.75); color: #3a4150; }
@media (max-width: 760px) {
  .g1slam-body { flex-direction: column; }
  .g1slam-view { min-height: 55vh; }
  .g1slam-side { width: auto; border-left: none; border-top: 1px solid #1a1d23; }
}`;
  document.head.appendChild(s);
}
